/**
 * Unit tests for the cmd.exe command-line safety helpers in process-launch.
 *
 * When a process must be spawned through cmd.exe (Windows npm .cmd shims),
 * arguments cross a real shell command line: &, |, <, >, ^, backticks and
 * quotes are operators, and %VAR% expands even inside double quotes. These
 * tests pin down which arguments pass through unchanged, which get quoted,
 * and which are rejected outright.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildCmdCommandLine,
  escapeCmdArg,
  hasCmdShellMetacharacters,
  resolveExecutableOnPath,
  resetExecutablePathCache,
  UnsafeCmdArgError,
} from '../../src/services/process-launch';

// ── hasCmdShellMetacharacters ─────────────────────────────────────────────────

describe('hasCmdShellMetacharacters', () => {
  it('flags cmd.exe operators, quotes, percent-expansion and backticks', () => {
    expect(hasCmdShellMetacharacters('& calc &')).toBe(true);
    expect(hasCmdShellMetacharacters('a | b')).toBe(true);
    expect(hasCmdShellMetacharacters('a > out.txt')).toBe(true);
    expect(hasCmdShellMetacharacters('a < in.txt')).toBe(true);
    expect(hasCmdShellMetacharacters('a ^ b')).toBe(true);
    expect(hasCmdShellMetacharacters('say "hi"')).toBe(true);
    expect(hasCmdShellMetacharacters('%PATH%')).toBe(true);
    expect(hasCmdShellMetacharacters('`whoami`')).toBe(true);
    expect(hasCmdShellMetacharacters('line\nbreak')).toBe(true);
    expect(hasCmdShellMetacharacters('line\rbreak')).toBe(true);
  });

  it('passes plain arguments', () => {
    expect(hasCmdShellMetacharacters('--system-prompt')).toBe(false);
    expect(hasCmdShellMetacharacters('claude-opus-5')).toBe(false);
    expect(hasCmdShellMetacharacters('Read,Grep,Glob,Bash')).toBe(false);
    expect(hasCmdShellMetacharacters('C:\\tools\\claude.exe')).toBe(false);
    expect(hasCmdShellMetacharacters('')).toBe(false);
  });
});

// ── escapeCmdArg ──────────────────────────────────────────────────────────────

describe('escapeCmdArg', () => {
  it('returns normal arguments unchanged', () => {
    expect(escapeCmdArg('--version')).toBe('--version');
    expect(escapeCmdArg('stream-json')).toBe('stream-json');
    expect(escapeCmdArg('claude-opus-5')).toBe('claude-opus-5');
    expect(escapeCmdArg('C:\\tools\\claude.exe')).toBe('C:\\tools\\claude.exe');
  });

  it('quotes arguments with spaces so they stay a single argument', () => {
    expect(escapeCmdArg('Read Grep Bash(git log:*)')).toBe('"Read Grep Bash(git log:*)"');
  });

  it('neutralizes command separators, redirection and backticks by quoting', () => {
    expect(escapeCmdArg('& calc &')).toBe('"& calc &"');
    expect(escapeCmdArg('a | b')).toBe('"a | b"');
    expect(escapeCmdArg('a > b')).toBe('"a > b"');
    expect(escapeCmdArg('a ^ b')).toBe('"a ^ b"');
    expect(escapeCmdArg('`whoami`')).toBe('"`whoami`"');
  });

  it('doubles embedded quotes so they survive both cmd.exe and the target argv parser', () => {
    expect(escapeCmdArg('say "hi" & calc')).toBe('"say ""hi"" & calc"');
  });

  it('quotes an empty argument', () => {
    expect(escapeCmdArg('')).toBe('""');
  });

  it('throws on % and control characters, which cannot be escaped on a cmd.exe command line', () => {
    expect(() => escapeCmdArg('%PATH%')).toThrow(UnsafeCmdArgError);
    expect(() => escapeCmdArg('50% coverage & more')).toThrow(UnsafeCmdArgError);
    expect(() => escapeCmdArg('a\nb')).toThrow(UnsafeCmdArgError);
    expect(() => escapeCmdArg('a\rb')).toThrow(UnsafeCmdArgError);
  });

  it('never includes the argument contents in the error message', () => {
    let message = '';
    try {
      escapeCmdArg('%SECRET_TOKEN%');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).not.toContain('SECRET_TOKEN');
  });
});

// ── buildCmdCommandLine ───────────────────────────────────────────────────────

describe('buildCmdCommandLine', () => {
  it('leaves a plain command line unchanged', () => {
    expect(buildCmdCommandLine('claude', ['--version'])).toBe('claude --version');
  });

  it('escapes each argument individually', () => {
    expect(buildCmdCommandLine('claude', ['-p', 'hello & calc'])).toBe('claude -p "hello & calc"');
    expect(buildCmdCommandLine('claude', ['--model', 'a|b', 'x'])).toBe('claude --model "a|b" x');
  });

  it('rejects a command line containing an unescapable argument', () => {
    expect(() => buildCmdCommandLine('claude', ['--system-prompt', 'evil %PATH%'])).toThrow(UnsafeCmdArgError);
  });
});

// ── resolveExecutableOnPath ───────────────────────────────────────────────────

const itOnWindows = process.platform === 'win32' ? it : it.skip;

describe('resolveExecutableOnPath', () => {
  const realPath = process.env.PATH;

  afterEach(() => {
    process.env.PATH = realPath;
    resetExecutablePathCache();
  });

  it('returns null on non-Windows platforms', () => {
    if (process.platform === 'win32') return;
    expect(resolveExecutableOnPath('claude', true)).toBeNull();
  });

  itOnWindows('resolves a .exe on PATH so it can be spawned without a shell', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pathtest-'));
    const exe = path.join(dir, 'claude.exe');
    fs.writeFileSync(exe, 'fake');
    process.env.PATH = dir;
    resetExecutablePathCache();
    expect(resolveExecutableOnPath('claude', true)).toBe(exe);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  itOnWindows('returns null when only a .cmd shim exists (a shell would be required)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pathtest-'));
    fs.writeFileSync(path.join(dir, 'claude.cmd'), '@echo off');
    process.env.PATH = dir;
    resetExecutablePathCache();
    expect(resolveExecutableOnPath('claude', true)).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  itOnWindows('caches the resolution unless forced', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pathtest-'));
    fs.writeFileSync(path.join(dir, 'claude.exe'), 'fake');
    process.env.PATH = dir;
    resetExecutablePathCache();
    expect(resolveExecutableOnPath('claude')).toBe(path.join(dir, 'claude.exe'));
    fs.rmSync(dir, { recursive: true, force: true });
    // Cached: still resolves even though the file is gone.
    expect(resolveExecutableOnPath('claude')).toBe(path.join(dir, 'claude.exe'));
    // Forced: re-probes and now finds nothing.
    expect(resolveExecutableOnPath('claude', true)).toBeNull();
  });
});
