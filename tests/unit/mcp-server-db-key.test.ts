import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readPlainKeys, resolveHelperLaunch, unlockKeystoreKeys } from '../../src/mcp-server/db-key';
import { UNLOCK_FLAG, formatUnlockReply, parseUnlockReply } from '../../src/services/key-unlock';

let dir: string;
const KEY = Buffer.alloc(32, 7);

/** A stand-in for the Electron helper: a Node script run with the helper's environment. */
function fakeHelper(body: string) {
  const script = path.join(dir, 'helper.js');
  fs.writeFileSync(script, body);
  return { command: process.execPath, args: [script] };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mcp-key-'));
  vi.stubEnv('JARVIS_ENCRYPTION_KEY', '');
  vi.stubEnv('JARVIS_CONFIG_DIR', dir);
  fs.mkdirSync(path.join(dir, 'electron'));
  fs.writeFileSync(path.join(dir, 'electron', 'Local State'), '{"os_crypt":{}}');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('unlock reply', () => {
  it('round-trips keys and ignores other output', () => {
    expect(parseUnlockReply(`noise\r\n${formatUnlockReply([KEY])}more`)).toEqual([KEY]);
  });

  it('drops values that are not 32-byte keys', () => {
    expect(parseUnlockReply(formatUnlockReply([Buffer.alloc(5)]))).toEqual([]);
  });

  it('does not quote key material when the reply is damaged', () => {
    const damaged = formatUnlockReply([KEY]).trim().slice(0, -2);
    const error = (() => { try { parseUnlockReply(damaged); return null; } catch (e) { return e as Error; } })();
    expect(error?.message).toMatch(/unreadable/);
    expect(error?.message).not.toContain('0707');
    expect(() => parseUnlockReply('')).toThrow(/no answer/);
  });
});

describe('readPlainKeys', () => {
  it('reads the fallback key and its archives without touching them', () => {
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin'), KEY);
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin.2026-01-01.bak'), Buffer.alloc(32, 8));
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin.2026-01-02.bak'), 'short');
    const before = fs.readdirSync(dir);
    expect(readPlainKeys()).toEqual([KEY, Buffer.alloc(32, 8)]);
    expect(fs.readdirSync(dir)).toEqual(before);
  });

  it('uses only JARVIS_ENCRYPTION_KEY when it is set', () => {
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin'), KEY);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'dummy');
    expect(readPlainKeys()).toHaveLength(1);
    expect(readPlainKeys()[0].equals(KEY)).toBe(false);
  });
});

describe('unlockKeystoreKeys', () => {
  it('does not start a helper without a keystore', async () => {
    expect(await unlockKeystoreKeys({ command: 'does-not-exist', args: [] })).toEqual([]);
  });

  it('hands the helper the key files and a private copy of Local State, as real Electron', async () => {
    fs.writeFileSync(path.join(dir, 'keystore.bin'), 'blob');
    fs.writeFileSync(path.join(dir, 'keystore.bin.2026-01-01.bak'), 'old');
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    const launch = fakeHelper(`
      const fs = require('fs'), path = require('path');
      const p = process.env.JARVIS_UNLOCK_PROFILE;
      fs.writeFileSync(${JSON.stringify(path.join(dir, 'seen.json'))}, JSON.stringify({
        profile: p, state: fs.readFileSync(path.join(p, 'Local State'), 'utf8'),
        files: JSON.parse(process.env.JARVIS_UNLOCK_FILES).map((f) => path.basename(f)),
        asNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
      }));
      process.stdout.write(${JSON.stringify(formatUnlockReply([KEY]))});
    `);
    expect(await unlockKeystoreKeys(launch)).toEqual([KEY]);
    const seen = JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8'));
    expect(seen).toMatchObject({ state: '{"os_crypt":{}}', files: ['keystore.bin', 'keystore.bin.2026-01-01.bak'], asNode: null });
    expect(seen.profile.startsWith(dir)).toBe(false);
    await vi.waitFor(() => expect(fs.existsSync(seen.profile)).toBe(false));
  });

  it('reports a failing helper without its output', async () => {
    fs.writeFileSync(path.join(dir, 'keystore.bin'), 'blob');
    const launch = fakeHelper(`process.stdout.write('sensitive'); process.stderr.write('sensitive'); process.exit(3);`);
    const error = await unlockKeystoreKeys(launch).catch((e: Error) => e);
    expect((error as Error).message).toBe('the keystore unlock helper failed (exit 3)');
  });

  it('reports a missing Electron runtime', async () => {
    fs.writeFileSync(path.join(dir, 'keystore.bin'), 'blob');
    await expect(unlockKeystoreKeys(null)).rejects.toThrow(/runtime .* was not found/);
  });
});

describe('resolveHelperLaunch', () => {
  it('uses the installed Jarvis executable next to resources', () => {
    const moduleDir = path.join(dir, 'resources', 'app.asar.unpacked', 'dist', 'mcp-server');
    expect(resolveHelperLaunch(moduleDir)).toBeNull();
    const exe = path.join(dir, 'Jarvis.exe');
    fs.writeFileSync(exe, '');
    expect(resolveHelperLaunch(moduleDir)).toEqual({ command: exe, args: [UNLOCK_FLAG] });
  });

  it('uses the Electron binary and entry script of a repo checkout', () => {
    const moduleDir = path.join(dir, 'dist', 'mcp-server');
    expect(resolveHelperLaunch(moduleDir)).toBeNull();
    const electron = path.join(dir, 'node_modules', 'electron');
    fs.mkdirSync(path.join(electron, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dist', 'main'), { recursive: true });
    fs.writeFileSync(path.join(electron, 'path.txt'), 'electron.exe');
    fs.writeFileSync(path.join(electron, 'dist', 'electron.exe'), '');
    const script = path.join(dir, 'dist', 'main', 'entry.js');
    fs.writeFileSync(script, '');
    expect(resolveHelperLaunch(moduleDir)).toEqual({ command: path.join(electron, 'dist', 'electron.exe'), args: [script, UNLOCK_FLAG] });
  });
});
