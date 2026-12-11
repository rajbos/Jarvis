// ── Read-only access to the database encryption key ───────────────────────────
// The app's getEncryptionKey() (src/storage/encryption.ts) creates, archives and
// rewrites key files, and needs Electron's safeStorage, which this plain Node
// process does not have. The server only ever READS keys:
//
//   1. JARVIS_ENCRYPTION_KEY
//   2. keystore.fallback.bin, when it exists
//   3. keystore.bin, unlocked by a short-lived Electron helper process
//      (src/main/unlock-helper.ts) that returns the key over its stdout pipe
//
// plus their archived `.bak` files. A key is kept in memory only: never in a
// file, argument, environment variable or log line.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveKey, getConfigDirPath } from '../storage/encryption.js';
import { UNLOCK_FLAG, parseUnlockReply } from '../services/key-unlock.js';

// Starting Electron takes a few seconds, but over a minute was seen on a busy
// machine. A client that gives up earlier finds the unlock finished on its retry.
const HELPER_TIMEOUT_MS = 120_000;

/** Where the Electron helper lives, or null when there is no Electron to run it. */
export interface HelperLaunch {
  command: string;
  args: string[];
}

/**
 * How to start the helper for a server script in `moduleDir` (dist/mcp-server).
 * - Installed build: the Jarvis executable two levels above resources/app.asar.unpacked.
 * - Repo checkout: the Electron binary in node_modules. Read from path.txt because
 *   require('electron') downloads a missing binary and prints to stdout.
 */
export function resolveHelperLaunch(moduleDir: string = __dirname): HelperLaunch | null {
  const unpacked = `${path.sep}app.asar.unpacked${path.sep}`;
  const at = moduleDir.lastIndexOf(unpacked);
  if (at >= 0) {
    const command = process.versions.electron
      ? process.execPath
      : path.join(path.dirname(moduleDir.slice(0, at)), 'Jarvis.exe');
    return fs.existsSync(command) ? { command, args: [UNLOCK_FLAG] } : null;
  }
  const root = path.resolve(moduleDir, '..', '..');
  try {
    const electronDir = path.join(root, 'node_modules', 'electron');
    const exe = fs.readFileSync(path.join(electronDir, 'path.txt'), 'utf8').trim();
    const command = path.join(electronDir, 'dist', exe);
    const script = path.join(root, 'dist', 'main', 'entry.js');
    return fs.existsSync(command) && fs.existsSync(script) ? { command, args: [script, UNLOCK_FLAG] } : null;
  } catch {
    return null;
  }
}

/** The folder whose "Local State" holds the OS-protected safeStorage key (Electron's userData). */
function electronUserDataDir(configDir: string): string {
  return process.env.JARVIS_CONFIG_DIR ? path.join(configDir, 'electron') : configDir;
}

/** Key files of one kind: the live file first, then its archives, newest first. */
function keyFiles(configDir: string, name: string): string[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(configDir);
  } catch {
    // No config dir, so no keys
  }
  const archives = names.filter((n) => n.startsWith(`${name}.`) && n.endsWith('.bak')).sort().reverse();
  return [...(names.includes(name) ? [name] : []), ...archives].map((n) => path.join(configDir, n));
}

/** Keys readable without Electron. */
export function readPlainKeys(): Buffer[] {
  const envKey = process.env.JARVIS_ENCRYPTION_KEY;
  if (envKey) return [deriveKey(envKey)];
  return keyFiles(getConfigDirPath(), 'keystore.fallback.bin')
    .map((file) => {
      try {
        return fs.readFileSync(file);
      } catch {
        return Buffer.alloc(0);
      }
    })
    .filter((key) => key.length === 32);
}

/** Keys from keystore.bin and its archives, unlocked by the Electron helper. Throws when it cannot run. */
export async function unlockKeystoreKeys(launch: HelperLaunch | null = resolveHelperLaunch()): Promise<Buffer[]> {
  if (process.env.JARVIS_ENCRYPTION_KEY) return [];
  const configDir = getConfigDirPath();
  const files = keyFiles(configDir, 'keystore.bin');
  if (files.length === 0) return [];
  if (!launch) throw new Error('the Electron runtime that unlocks keystore.bin was not found');

  // The helper gets a throwaway profile holding a copy of "Local State" (its key
  // is still DPAPI-protected). In the real profile Chromium would replace a
  // master key it cannot read, locking the app out of everything it stored.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mcp-unlock-'));
  try {
    const localState = path.join(electronUserDataDir(configDir), 'Local State');
    if (fs.existsSync(localState)) fs.copyFileSync(localState, path.join(profile, 'Local State'));
    else if (process.platform === 'win32') throw new Error(`${localState} is missing, so keystore.bin cannot be unlocked`);

    const env: NodeJS.ProcessEnv = { ...process.env, JARVIS_UNLOCK_PROFILE: profile, JARVIS_UNLOCK_FILES: JSON.stringify(files) };
    delete env.ELECTRON_RUN_AS_NODE;
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(launch.command, launch.args, { env, timeout: HELPER_TIMEOUT_MS, windowsHide: true }, (err, out) => {
        // Not err.message: it can quote the helper's output.
        if (err) reject(new Error(`the keystore unlock helper failed (${err.killed ? 'timed out' : `exit ${err.code ?? 'unknown'}`})`));
        else resolve(out);
      });
    });
    return parseUnlockReply(stdout);
  } finally {
    // Not awaited: the exiting helper can hold files for a moment. A leftover
    // only contains a DPAPI-protected blob.
    fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }
}
