/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import initSqlJs from 'sql.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { encryptDbFileBytes } from '../../src/storage/db-file';

const tempPaths: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const tempPath of tempPaths.splice(0)) {
    fs.rmSync(tempPath, { force: true });
  }
});

async function writeIndex(label: string, values: string[]): Promise<string> {
  const SQL = await initSqlJs();
  const source = new SQL.Database();
  source.run('CREATE TABLE sample (value TEXT)');
  for (const v of values) source.run('INSERT INTO sample VALUES (?)', [v]);
  const dbPath = path.join(os.tmpdir(), `jarvis-index-${label}-${process.pid}-${Date.now()}.db`);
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

describe('MCP index snapshot loader', () => {
  it('loads a snapshot from JARVIS_INDEX_DB', async () => {
    const dbPath = await writeIndex('load', ['first']);
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { INDEX_DB_PATH, openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    expect(INDEX_DB_PATH).toBe(dbPath);

    const db = await openIndexSnapshot();
    expect(db!.exec('SELECT value FROM sample')[0].values[0][0]).toBe('first');
  });

  it('reuses the parsed database while the file is unchanged', async () => {
    const dbPath = await writeIndex('cache', ['only']);
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    const first = await openIndexSnapshot();
    const second = await openIndexSnapshot();
    expect(second).toBe(first);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(1);

    fs.appendFileSync(dbPath, Buffer.alloc(1));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dbPath, future, future);
    const third = await openIndexSnapshot();
    expect(third).not.toBe(first);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(2);
    readSpy.mockRestore();
  });

  it('returns null instead of throwing when the index is missing', async () => {
    const dbPath = path.join(os.tmpdir(), `missing-index-${process.pid}-${Date.now()}.db`);
    tempPaths.push(dbPath);
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    await expect(openIndexSnapshot()).resolves.toBeNull();
  });

  it('drops the cached handle when the index is deleted and recreated', async () => {
    const dbPath = await writeIndex('recreate', ['old']);
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');

    const first = await openIndexSnapshot();
    const stat = fs.statSync(dbPath);
    fs.rmSync(dbPath);
    expect(await openIndexSnapshot()).toBeNull();

    // Same size and mtime, different content: only a cleared cache notices.
    const replacement = await writeIndex('recreate-new', ['new']);
    expect(fs.statSync(replacement).size).toBe(stat.size);
    fs.renameSync(replacement, dbPath);
    fs.utimesSync(dbPath, stat.atime, stat.mtime);

    const second = await openIndexSnapshot();
    expect(second).not.toBe(first);
    expect(second!.exec('SELECT value FROM sample')[0].values[0][0]).toBe('new');
  });

  it.each(CORRUPT_FILES)('reports a %s as damaged and does not re-read it until it changes', async (_name, makeBytes) => {
    const good = fs.readFileSync(await writeIndex('corrupt-src', ['ok']));
    const dbPath = await writeIndex('corrupt', ['ok']);
    fs.writeFileSync(dbPath, makeBytes(good));
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    const error = await openIndexSnapshot().catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain(dbPath);
    expect(message).toMatch(/damaged/);
    expect(message).toMatch(/delete the file/);

    await expect(openIndexSnapshot()).rejects.toThrow(message);
    expect(readSpy.mock.calls.filter(([p]) => p === dbPath)).toHaveLength(1);
    readSpy.mockRestore();

    fs.writeFileSync(dbPath, good);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(dbPath, future, future);
    const db = await openIndexSnapshot();
    expect(db!.exec('SELECT value FROM sample')[0].values).toEqual([['ok']]);
  });

  it('does not serve the previous snapshot when the file becomes damaged', async () => {
    const dbPath = await writeIndex('turned-bad', ['stale']);
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    await openIndexSnapshot();

    fs.writeFileSync(dbPath, 'not a database');
    await expect(openIndexSnapshot()).rejects.toThrow(/damaged/);
    await expect(openIndexSnapshot()).rejects.toThrow(/damaged/);
  });

  it('retries a decrypt failure, so a key that becomes available works without a file change', async () => {
    const dbPath = await writeIndex('late-key', ['secret']);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'right-key-for-this-test');
    fs.writeFileSync(dbPath, encryptDbFileBytes(fs.readFileSync(dbPath)));
    vi.stubEnv('JARVIS_INDEX_DB', dbPath);

    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'wrong-key-for-this-test');
    const { openIndexSnapshot } = await import('../../src/mcp-server/index-db');
    const error = await openIndexSnapshot().catch((e: Error) => e);
    expect((error as Error).message).toContain(dbPath);
    expect((error as Error).message).toMatch(/encryption key is unavailable/);
    expect((error as Error).message).not.toMatch(/damaged/);

    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'right-key-for-this-test');
    const db = await openIndexSnapshot();
    expect(db!.exec('SELECT value FROM sample')[0].values).toEqual([['secret']]);
  });
});
