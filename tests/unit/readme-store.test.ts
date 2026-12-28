/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSchema } from '../../src/storage/schema';
import { DB_FILE_MAGIC, DbFormatVersionError, getReadmeDbPath, isEncryptedDbFile, readDbFileBytes } from '../../src/storage/db-file';
import { moveReadmesToStore } from '../../src/services/readme-store';

let dir: string;
let file: string;
let db: SqlJsDatabase;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-readmes-'));
  file = getReadmeDbPath(path.join(dir, 'jarvis.db'));
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function addRepo(name: string, excerpt: string | null, status = 'ok'): void {
  db.run(
    `INSERT INTO github_repos (full_name, name, readme_excerpt, readme_etag, readme_status, readme_fetched_at)
     VALUES (?, ?, ?, '"tag"', ?, '2026-01-01')`,
    [name, name, excerpt, status],
  );
}

async function stored(): Promise<unknown[][]> {
  const SQL = await initSqlJs();
  const store = new SQL.Database(readDbFileBytes(file));
  const rows = store.exec('SELECT full_name, excerpt FROM readmes ORDER BY full_name')[0]?.values ?? [];
  store.close();
  return rows;
}

const repo = (name: string) =>
  db.exec('SELECT readme_excerpt, readme_etag, readme_fetched_at FROM github_repos WHERE full_name = ?', [name])[0].values[0];

describe('moveReadmesToStore', () => {
  it('moves staged READMEs to an encrypted file and keeps their fetch state', async () => {
    addRepo('a/one', 'First');
    addRepo('a/two', '');
    expect(await moveReadmesToStore(db, file)).toEqual({ moved: 2, removed: 0, refetch: 0 });
    expect(isEncryptedDbFile(fs.readFileSync(file))).toBe(true);
    expect(await stored()).toEqual([['a/one', 'First'], ['a/two', '']]);
    expect(repo('a/one')).toEqual([null, '"tag"', '2026-01-01']);
  });

  it('adds to and updates the store, and drops READMEs that are gone', async () => {
    for (const name of ['a/keep', 'a/change', 'a/deleted', 'a/no-readme']) addRepo(name, 'old');
    await moveReadmesToStore(db, file);
    db.run("UPDATE github_repos SET readme_excerpt = 'new' WHERE full_name = 'a/change'");
    db.run("DELETE FROM github_repos WHERE full_name = 'a/deleted'");
    db.run("UPDATE github_repos SET readme_status = 'none' WHERE full_name = 'a/no-readme'");
    expect(await moveReadmesToStore(db, file)).toEqual({ moved: 1, removed: 2, refetch: 0 });
    expect(await stored()).toEqual([['a/change', 'new'], ['a/keep', 'old']]);
  });

  it('does not touch the file when nothing is staged', async () => {
    addRepo('a/one', 'First');
    await moveReadmesToStore(db, file);
    const before = fs.readFileSync(file);
    expect(await moveReadmesToStore(db, file)).toEqual({ moved: 0, removed: 0, refetch: 0 });
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });

  it('keeps the staged READMEs when the store cannot be written', async () => {
    addRepo('a/one', 'First');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
    await expect(moveReadmesToStore(db, file)).rejects.toThrow('disk full');
    expect(repo('a/one')[0]).toBe('First');
  });

  it.each([
    ['missing', () => fs.rmSync(file)],
    ['damaged', () => { const b = fs.readFileSync(file); b[b.length - 1] ^= 1; fs.writeFileSync(file, b); }],
  ])('fetches READMEs again when the store is %s', async (_label, breakStore) => {
    addRepo('a/lost', 'Lost');
    addRepo('a/failed', 'Lost too', 'error');
    await moveReadmesToStore(db, file);
    breakStore();
    addRepo('a/new', 'New');
    expect(await moveReadmesToStore(db, file)).toEqual({ moved: 1, removed: 0, refetch: 2 });
    expect(await stored()).toEqual([['a/new', 'New']]);
    expect(repo('a/lost')).toEqual([null, null, null]);
    expect(repo('a/failed')).toEqual([null, null, '2026-01-01']);
  });

  it('never overwrites a store written by a newer version', async () => {
    addRepo('a/one', 'First');
    const newer = Buffer.concat([DB_FILE_MAGIC, Buffer.from([99]), Buffer.alloc(64)]);
    fs.writeFileSync(file, newer);
    await expect(moveReadmesToStore(db, file)).rejects.toThrow(DbFormatVersionError);
    expect(fs.readFileSync(file).equals(newer)).toBe(true);
    expect(repo('a/one')[0]).toBe('First');
  });
});
