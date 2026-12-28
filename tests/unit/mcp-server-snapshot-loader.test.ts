/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { SNAPSHOT_IDLE_MS, createSnapshotLoader } from '../../src/mcp-server/snapshot-loader';
import { DB_FILE_FORMAT_VERSION, DB_FILE_MAGIC } from '../../src/storage/db-file';
import { encryptBytes } from '../../src/storage/encryption';

// The helper starts Electron; tests supply the keys it would return.
const unlock = vi.hoisted(() => vi.fn<() => Promise<Buffer[]>>());
vi.mock('../../src/mcp-server/db-key', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/mcp-server/db-key')>()),
  unlockKeystoreKeys: unlock,
}));
let dir: string;

async function writeEncryptedDb(name: string, key: Buffer): Promise<string> {
  const SQL = await initSqlJs();
  const source = new SQL.Database();
  source.run("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('secret')");
  const header = Buffer.concat([DB_FILE_MAGIC, Buffer.from([DB_FILE_FORMAT_VERSION])]);
  const dbPath = path.join(dir, name);
  fs.writeFileSync(dbPath, Buffer.concat([header, encryptBytes(Buffer.from(source.export()), key)]));
  source.close();
  return dbPath;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mcp-loader-'));
  unlock.mockReset().mockResolvedValue([]);
  vi.stubEnv('JARVIS_ENCRYPTION_KEY', '');
  vi.stubEnv('JARVIS_CONFIG_DIR', dir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('MCP snapshot loader', () => {
  it('reads with the unlocked keystore key, starting one helper for concurrent calls on both databases', async () => {
    const key = Buffer.alloc(32, 3);
    const main = createSnapshotLoader(await writeEncryptedDb('main.db', key), 'main', 'Fix it.');
    const index = createSnapshotLoader(await writeEncryptedDb('index.db', key), 'index', 'Fix it.');
    unlock.mockResolvedValue([Buffer.alloc(32, 9), key]);

    const [a, b, c] = await Promise.all([main.load(), main.load(), index.load()]);
    expect(a).toBe(b);
    expect(a.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
    expect(c.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
    expect(unlock).toHaveBeenCalledTimes(1);
    main.reset();
    index.reset();
  });

  it('never creates, archives or changes key files', async () => {
    const dbPath = await writeEncryptedDb('sample.db', Buffer.alloc(32, 4));
    const before = () => fs.readdirSync(dir).sort();
    const load = () => createSnapshotLoader(dbPath, 'sample', 'Fix it.').load();

    const empty = before();
    await expect(load()).rejects.toThrow(/could not be read or decrypted/);
    expect(before()).toEqual(empty);

    fs.writeFileSync(path.join(dir, 'keystore.bin'), 'unreadable');
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin'), 'wrong length');
    const withKeys = before();
    await expect(load()).rejects.toThrow(/could not be read or decrypted/);
    expect(before()).toEqual(withKeys);
    expect(fs.readFileSync(path.join(dir, 'keystore.fallback.bin'), 'utf8')).toBe('wrong length');
  });

  it('closes an idle snapshot and loads it again on the next call', async () => {
    const key = Buffer.alloc(32, 6);
    unlock.mockResolvedValue([key]);
    const loader = createSnapshotLoader(await writeEncryptedDb('idle.db', key), 'idle', 'Fix it.');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = await loader.load();
      vi.advanceTimersByTime(SNAPSHOT_IDLE_MS - 1);
      expect(await loader.load()).toBe(first); // still cached, and the wait starts over
      vi.advanceTimersByTime(SNAPSHOT_IDLE_MS - 1);
      expect(first.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);

      vi.advanceTimersByTime(1);
      expect(() => first.exec('SELECT value FROM sample')).toThrow();
      const second = await loader.load();
      expect(second).not.toBe(first);
      expect(second.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
    } finally {
      vi.useRealTimers();
      loader.reset();
    }
  });

  it('says why the keystore could not be unlocked', async () => {
    unlock.mockRejectedValue(new Error('no helper here'));
    const dbPath = await writeEncryptedDb('sample.db', Buffer.alloc(32, 5));
    await expect(createSnapshotLoader(dbPath, 'sample', 'Fix it.').load()).rejects.toThrow(/no helper here/);
  });

  it('picks up a replaced key file after a decrypt failure, despite the in-process key cache', async () => {
    const rightKey = Buffer.alloc(32, 2);
    const dbPath = await writeEncryptedDb('sample.db', rightKey);
    const keyFile = path.join(dir, 'keystore.fallback.bin');
    fs.writeFileSync(keyFile, Buffer.alloc(32, 1));
    const loader = createSnapshotLoader(dbPath, 'sample database', 'Fix it.');
    await expect(loader.load()).rejects.toThrow(/sample database at .* could not be read or decrypted/);

    fs.writeFileSync(keyFile, rightKey);
    const db = await loader.load();
    expect(db.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
    loader.reset();
  });
});
