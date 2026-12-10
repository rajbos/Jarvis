/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createSnapshotLoader } from '../../src/mcp-server/snapshot-loader';
import { DB_FILE_FORMAT_VERSION, DB_FILE_MAGIC } from '../../src/storage/db-file';
import { encryptBytes, resetEncryptionKeyCache } from '../../src/storage/encryption';

// Mock electron: an unmocked require('electron') downloads the real binary on a
// machine without one.
const nodeRequire = createRequire(import.meta.url);
const electronId = nodeRequire.resolve('electron');
const originalElectron = nodeRequire.cache[electronId];
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mcp-loader-'));
  nodeRequire.cache[electronId] = {
    id: electronId,
    filename: electronId,
    loaded: true,
    exports: { safeStorage: { isEncryptionAvailable: () => false } },
    children: [],
    paths: [],
  } as unknown as NodeJS.Module;
  resetEncryptionKeyCache();
});

afterEach(() => {
  if (originalElectron) nodeRequire.cache[electronId] = originalElectron;
  else delete nodeRequire.cache[electronId];
  vi.unstubAllEnvs();
  resetEncryptionKeyCache();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('MCP snapshot loader', () => {
  it('picks up a replaced key file after a decrypt failure, despite the in-process key cache', async () => {
    const SQL = await initSqlJs();
    const source = new SQL.Database();
    source.run("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('secret')");
    const rightKey = Buffer.alloc(32, 2);
    const header = Buffer.concat([DB_FILE_MAGIC, Buffer.from([DB_FILE_FORMAT_VERSION])]);
    const dbPath = path.join(dir, 'sample.db');
    fs.writeFileSync(dbPath, Buffer.concat([header, encryptBytes(Buffer.from(source.export()), rightKey)]));
    source.close();

    vi.stubEnv('JARVIS_ENCRYPTION_KEY', '');
    vi.stubEnv('JARVIS_CONFIG_DIR', dir);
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
