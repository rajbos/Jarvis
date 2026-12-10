/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { encryptDbFileBytes, isEncryptedDbFile } from '../../src/storage/db-file';

const tempPaths: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { force: true });
  }
});

async function writeDb(label: string, values: string[]): Promise<string> {
  const SQL = await initSqlJs();
  const source = new SQL.Database();
  source.run('CREATE TABLE sample (value TEXT)');
  for (const v of values) source.run('INSERT INTO sample VALUES (?)', [v]);
  const dbPath = path.join(os.tmpdir(), `jarvis-mcp-${label}-${process.pid}-${Date.now()}.db`);
  tempPaths.push(dbPath);
  fs.writeFileSync(dbPath, Buffer.from(source.export()));
  source.close();
  return dbPath;
}

const CORRUPT_FILES: [string, (good: Buffer) => Buffer][] = [
  ['file of garbage bytes', () => Buffer.alloc(5000, 7)],
  ['truncated file', (good) => good.subarray(0, good.length / 2)],
  ['zero-byte file', () => Buffer.alloc(0)],
];

describe('MCP database snapshot loader', () => {
  it('loads a fresh snapshot from JARVIS_DB', async () => {
    const SQL = await initSqlJs();
    const source = new SQL.Database();
    source.run('CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES (\'first\')');
    const dbPath = path.join(os.tmpdir(), `jarvis-mcp-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    fs.writeFileSync(dbPath, Buffer.from(source.export()));
    source.close();

    vi.stubEnv('JARVIS_DB', dbPath);
    const { DB_PATH, openSnapshot } = await import('../../src/mcp-server/db');
    expect(DB_PATH).toBe(dbPath);

    const first = await openSnapshot();
    expect(first.exec('SELECT value FROM sample')[0].values[0][0]).toBe('first');

    const updated = new SQL.Database(fs.readFileSync(dbPath));
    updated.run("INSERT INTO sample VALUES ('second')");
    fs.writeFileSync(dbPath, Buffer.from(updated.export()));
    updated.close();
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dbPath, future, future);

    const second = await openSnapshot();
    expect(second.exec('SELECT value FROM sample ORDER BY rowid')[0].values).toEqual([
      ['first'],
      ['second'],
    ]);
  });

  it('reuses the parsed database while the file is unchanged', async () => {
    const SQL = await initSqlJs();
    const source = new SQL.Database();
    source.run("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('only')");
    const dbPath = path.join(os.tmpdir(), `jarvis-mcp-cache-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    fs.writeFileSync(dbPath, Buffer.from(source.export()));
    source.close();

    vi.stubEnv('JARVIS_DB', dbPath);
    const { openSnapshot } = await import('../../src/mcp-server/db');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    const first = await openSnapshot();
    const second = await openSnapshot();
    expect(second).toBe(first);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(1);

    fs.appendFileSync(dbPath, Buffer.alloc(0));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dbPath, future, future);
    const third = await openSnapshot();
    expect(third).not.toBe(first);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(2);
    readSpy.mockRestore();
  });

  it('reports the resolved path when the database is missing', async () => {
    const dbPath = path.join(os.tmpdir(), `missing-jarvis-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    vi.stubEnv('JARVIS_DB', dbPath);

    const { openSnapshot } = await import('../../src/mcp-server/db');
    await expect(openSnapshot()).rejects.toThrow(`Jarvis database not found at: ${dbPath}`);
  });

  it('loads an encrypted database file (magic header) read-only in memory', async () => {
    const SQL = await initSqlJs();
    const source = new SQL.Database();
    source.run("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('cipher-row')");
    const dbPath = path.join(os.tmpdir(), `jarvis-mcp-encrypted-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    fs.writeFileSync(dbPath, encryptDbFileBytes(Buffer.from(source.export())));
    source.close();
    expect(isEncryptedDbFile(fs.readFileSync(dbPath))).toBe(true);

    vi.stubEnv('JARVIS_DB', dbPath);
    const { openSnapshot } = await import('../../src/mcp-server/db');
    const db = await openSnapshot();
    expect(db.exec('SELECT value FROM sample')[0].values[0][0]).toBe('cipher-row');
    // Read-only snapshot: the file on disk is still encrypted.
    expect(isEncryptedDbFile(fs.readFileSync(dbPath))).toBe(true);
  });

  it('rejects with a clear error when the key is wrong, leaving the file untouched', async () => {
    const SQL = await initSqlJs();
    const source = new SQL.Database();
    source.run("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('x')");
    const dbPath = path.join(os.tmpdir(), `jarvis-mcp-wrongkey-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    fs.writeFileSync(dbPath, encryptDbFileBytes(Buffer.from(source.export())));
    source.close();
    const before = fs.readFileSync(dbPath);

    vi.stubEnv('JARVIS_DB', dbPath);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'wrong-key-for-this-test');
    const { openSnapshot } = await import('../../src/mcp-server/db');
    await expect(openSnapshot()).rejects.toThrow(/encryption key is unavailable/i);
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true);
  });

  it.each(CORRUPT_FILES)('reports a %s as damaged and does not re-read it until it changes', async (_name, makeBytes) => {
    const good = fs.readFileSync(await writeDb('corrupt-src', ['ok']));
    const dbPath = await writeDb('corrupt', ['ok']);
    fs.writeFileSync(dbPath, makeBytes(good));
    vi.stubEnv('JARVIS_DB', dbPath);
    const { openSnapshot } = await import('../../src/mcp-server/db');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    const error = await openSnapshot().catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(dbPath);
    expect(message).toMatch(/damaged/);
    expect(message).toMatch(/Restart the Jarvis desktop app.*\.bak\.1/);

    await expect(openSnapshot()).rejects.toThrow(message);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(1);
    readSpy.mockRestore();

    fs.writeFileSync(dbPath, good);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dbPath, future, future);
    const db = await openSnapshot();
    expect(db.exec('SELECT value FROM sample')[0].values).toEqual([['ok']]);
  });

  it('does not serve the previous snapshot when the file becomes damaged', async () => {
    const dbPath = await writeDb('turned-bad', ['stale']);
    vi.stubEnv('JARVIS_DB', dbPath);
    const { openSnapshot } = await import('../../src/mcp-server/db');
    await openSnapshot();

    fs.writeFileSync(dbPath, 'not a database');
    await expect(openSnapshot()).rejects.toThrow(/damaged/);
    await expect(openSnapshot()).rejects.toThrow(/damaged/);
  });

  it('retries a decrypt failure, so a key that becomes available works without a file change', async () => {
    const dbPath = await writeDb('late-key', ['secret']);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'right-key-for-this-test');
    fs.writeFileSync(dbPath, encryptDbFileBytes(fs.readFileSync(dbPath)));
    vi.stubEnv('JARVIS_DB', dbPath);

    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'wrong-key-for-this-test');
    const { openSnapshot } = await import('../../src/mcp-server/db');
    const error = await openSnapshot().catch((e: Error) => e);
    expect((error as Error).message).toContain(dbPath);
    expect((error as Error).message).toMatch(/encryption key is unavailable/);
    expect((error as Error).message).not.toMatch(/damaged/);

    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'right-key-for-this-test');
    const db = await openSnapshot();
    expect(db.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
  });
});
