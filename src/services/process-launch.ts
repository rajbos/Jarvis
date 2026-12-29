// ── Detached process launching ───────────────────────────────────────────────
// Opens a terminal (Windows Terminal, falling back to the command shell) in a
// folder, optionally running a command there. Shared by the local-repos
// "open terminal" action and the agent session actions.
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { logger } from './logger';

export function launchDetached(command: string, args: string[], cwd: string, onError: (error: unknown) => void, options: { windowsVerbatimArguments?: boolean } = {}): void {
  try {
    const child = spawn(command, args, {
      ...options,
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.once('spawn', () => {
      child.unref();
    });
    child.once('error', onError);
  } catch (err) {
    onError(err);
  }
}

export interface ProcessResult {
  /** null when the program did not start or was stopped after the timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
}

const PROCESS_TIMEOUT_MS = 90_000;

/** Runs a program without a window and waits for it to end. Never rejects. */
export function runProcess(file: string, args: string[], options: { windowsVerbatimArguments?: boolean } = {}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { ...options, timeout: PROCESS_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ code, stdout, stderr });
    });
    // The program may not wait for an answer that nobody can type.
    child.stdin?.end();
  });
}

/** Resolve `folderPath` and confirm it is an existing directory; null otherwise. */
export function resolveDirectory(folderPath: string): string | null {
  const resolved = path.resolve(folderPath);
  try {
    return fs.statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

// ── cmd.exe argument safety ───────────────────────────────────────────────────
//
// When a process has to be spawned through cmd.exe (e.g. an npm `.cmd` shim
// on Windows, which CreateProcess cannot execute directly), every argument
// crosses a real shell command line. cmd.exe expands %VAR% even inside double
// quotes and treats &, |, <, >, ^ as command operators, so a raw argument is
// a command-injection vector. The helpers below detect that risk and make a
// single argument safe — or refuse when it cannot be made safe.

/** Characters cmd.exe treats specially anywhere on a command line. */
const CMD_METACHARACTERS = /[%&|<>^"`\r\n]/;

/** Additional characters that force quoting (literal inside quotes for cmd). */
const CMD_QUOTE_TRIGGERS = /[\s()!]/;

/**
 * True when `arg` contains characters cmd.exe would interpret as shell syntax
 * (%VAR% expansion, command separators, redirection, quoting, newlines).
 */
export function hasCmdShellMetacharacters(arg: string): boolean {
  return CMD_METACHARACTERS.test(arg);
}

/** Thrown when an argument cannot be made safe for a cmd.exe command line. */
export class UnsafeCmdArgError extends Error {
  constructor(reason: string) {
    super(`Argument cannot be passed safely through cmd.exe: ${reason}`);
    this.name = 'UnsafeCmdArgError';
  }
}

/**
 * Make a single argument safe for a cmd.exe command line.
 *
 * Plain arguments (no whitespace, no cmd metacharacters) pass through
 * unchanged. Anything else is wrapped in double quotes — which makes &, |,
 * <, >, ^, backticks and parentheses literal — with embedded quotes doubled.
 * `%` and control characters cannot be escaped on a cmd.exe command line
 * (percent expansion happens even inside quotes), so those throw
 * UnsafeCmdArgError: route such content via stdin or a temp file instead.
 * Never log the argument's contents when reporting this.
 */
export function escapeCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!hasCmdShellMetacharacters(arg) && !CMD_QUOTE_TRIGGERS.test(arg)) return arg;
  if (/[%\r\n]/.test(arg)) {
    logger.warn(
      `[process-launch] Refusing to pass an argument of length ${arg.length} through cmd.exe ` +
      '(% and control characters cannot be escaped on a command line); use stdin or a file instead.',
    );
    throw new UnsafeCmdArgError('argument contains % or a control character');
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Build a full cmd.exe command line from a file and its arguments, with every
 * element escaped via escapeCmdArg(). Pair with:
 *   spawn(comspec, ['/d', '/s', '/c', `"${commandLine}"`], { windowsVerbatimArguments: true })
 */
export function buildCmdCommandLine(file: string, args: string[]): string {
  return [file, ...args].map(escapeCmdArg).join(' ');
}

// ── Executable resolution ─────────────────────────────────────────────────────

const executablePathCache = new Map<string, string | null>();

function findExecutableOnPath(name: string): string | null {
  const ext = path.extname(name).toLowerCase();
  // Only .exe/.com can be executed by CreateProcess without a shell; .bat/.cmd
  // shims (e.g. the npm-installed CLI) must go through cmd.exe.
  const candidates = ext === '.exe' || ext === '.com' ? [name] : [`${name}.exe`, `${name}.com`];
  const hasDir = path.isAbsolute(name) || name.includes('\\') || name.includes('/');
  const dirs = hasDir ? [''] : (process.env.PATH ?? '').split(';');
  for (const rawDir of dirs) {
    const dir = rawDir.replace(/^"|"$/g, '');
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        // Not present in this directory — keep looking.
      }
    }
  }
  return null;
}

/**
 * Windows only: resolve `name` to a directly executable file (.exe/.com) on
 * PATH, so it can be spawned WITHOUT a shell and arguments never cross a
 * command line. Returns null when only shell shims (.bat/.cmd) exist, or on
 * non-Windows platforms (where the caller spawns `name` directly).
 * Result is cached per name; pass force to re-probe (tests).
 */
export function resolveExecutableOnPath(name: string, force = false): string | null {
  if (process.platform !== 'win32') return null;
  if (!force && executablePathCache.has(name)) return executablePathCache.get(name) ?? null;
  const resolved = findExecutableOnPath(name);
  executablePathCache.set(name, resolved);
  return resolved;
}

/** Test-only: clear the cached PATH resolution. */
export function resetExecutablePathCache(): void {
  executablePathCache.clear();
}

// ── Terminal launching ────────────────────────────────────────────────────────
//
// Both ways to open a terminal re-parse the arguments as text, so neither is a
// plain argv hand-over (verified against Windows Terminal 1.25):
//   wt.exe   splits its command line into separate commands on every `;`, even
//            inside a quoted argument (`\;` is the literal form), expands
//            %VAR%, and re-quotes arguments without escaping embedded quotes or
//            a trailing backslash, which lets a value add arguments of its own.
//   cmd.exe  is a shell; see the argument-safety section above.

/**
 * True when `arg` reaches the launched command unchanged through openTerminal().
 * Quotes, `%`, control characters and a trailing backslash cannot be escaped
 * for both Windows Terminal and cmd.exe.
 */
export function isSafeTerminalArg(arg: string): boolean {
  return !/["%\p{Cc}]|\\$/u.test(arg);
}

/** Keep `;` literal for wt.exe, which otherwise starts a new command at it. */
function escapeWtArg(arg: string): string {
  return arg.replace(/;/g, '\\;');
}

/**
 * Open a terminal in `cwd`, running `command` (with `args`) in it when given.
 * Prefers Windows Terminal; falls back to the classic command prompt, which
 * keeps the window open (`/k`) so the command's output stays readable.
 * Throws UnsafeCmdArgError, before launching anything, when an argument fails
 * isSafeTerminalArg(). Launch failures are reported asynchronously through
 * `onError`.
 */
export function openTerminal(cwd: string, command?: { file: string; args: string[] }, onError?: (error: unknown) => void): void {
  const commandArgs = command ? [command.file, ...command.args] : [];
  if (!commandArgs.every(isSafeTerminalArg)) {
    throw new UnsafeCmdArgError('argument contains a quote, %, a control character or a trailing backslash');
  }
  launchDetached('wt.exe', ['-d', cwd, ...commandArgs].map(escapeWtArg), cwd, () => {
    const shell = process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe';
    // /v:off: a machine-wide delayed-expansion setting would expand !VAR!.
    const shellArgs = command ? ['/v:off', '/s', '/k', `"${buildCmdCommandLine(command.file, command.args)}"`] : ['/k'];
    launchDetached(shell, shellArgs, cwd, (err) => {
      logger.error('[Launch] Could not open a terminal:', err);
      onError?.(err);
    }, { windowsVerbatimArguments: true });
  });
}
