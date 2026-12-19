/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import initSqlJs from 'sql.js';
import { closeDatabase, getDatabase } from '../../src/storage/database';
import { decryptDbFileBytes, encryptDbFileBytes, isEncryptedDbFile } from '../../src/storage/db-file';
import { TEMP_MIN_AGE_MS, canCleanUpPlaintext, cleanUpPlaintextCopies } from '../../src/storage/plaintext-cleanup';

let dir: string;
let db: string;
const OLD = new Date(Date.now() - 2 * TEMP_MIN_AGE_MS);
/** Above the highest process id on Linux, and never reached in practice on Windows. */
const deadPid = 999_999_996;

async function sqlite(marker: string): Promise<Buffer> {
  const SQL = await initSqlJs();
  const source = new SQL.Database();
  source.run('CREATE TABLE t (v TEXT)');
  source.run('INSERT INTO t VALUES (?)', [marker]);
  const bytes = Buffer.from(source.export());
  source.close();
  return bytes;
}

function write(name: string, bytes: Buffer, date = OLD): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, date, date);
  return file;
}

beforeEach(async () => {
  vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'cleanup-test-key');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-plaintext-'));
  db = write('jarvis.db', encryptDbFileBytes(await sqlite('live')));
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('plaintext backups', () => {
  it('are replaced by encrypted copies with the same content and date', async () => {
    const plain = await sqlite('backup');
    const bak1 = write('jarvis.db.bak.1', plain);
    const encrypted = encryptDbFileBytes(await sqlite('already encrypted'));
    const bak2 = write('jarvis.db.bak.2', encrypted);

    expect(canCleanUpPlaintext(db)).toBe(true);
    await cleanUpPlaintextCopies(db);
    const after = fs.readFileSync(bak1);
    expect(isEncryptedDbFile(after)).toBe(true);
    expect(decryptDbFileBytes(after).equals(plain)).toBe(true);
    expect(Math.abs(fs.statSync(bak1).mtimeMs - OLD.getTime())).toBeLessThan(2000);
    expect(fs.readFileSync(bak2).equals(encrypted)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['jarvis.db', 'jarvis.db.bak.1', 'jarvis.db.bak.2']);
    expect(canCleanUpPlaintext(db)).toBe(false);
  });

  it('are kept when the encrypted copy does not read back the same', async () => {
    const plain = await sqlite('backup');
    const bak1 = write('jarvis.db.bak.1', plain);
    const readFile = fs.promises.readFile;
    vi.spyOn(fs.promises, 'readFile').mockImplementation((async (file: string) =>
      String(file).includes('.encrypting-') ? encryptDbFileBytes(Buffer.from('damaged')) : readFile(file)) as never);
    await cleanUpPlaintextCopies(db);
    expect(fs.readFileSync(bak1).equals(plain)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['jarvis.db', 'jarvis.db.bak.1']);
  });

  it('are kept when the replacement fails, and half-finished copies are removed next time', async () => {
    const plain = await sqlite('backup');
    const bak1 = write('jarvis.db.bak.1', plain);
    write(`jarvis.db.bak.1.encrypting-${deadPid}`, Buffer.from('half'));
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('locked'));
    await cleanUpPlaintextCopies(db);
    expect(fs.readFileSync(bak1).equals(plain)).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['jarvis.db', 'jarvis.db.bak.1']);

    rename.mockRestore();
    await cleanUpPlaintextCopies(db);
    expect(isEncryptedDbFile(fs.readFileSync(bak1))).toBe(true);
  });
});

describe('abandoned temp files', () => {
  it('are deleted when old and abandoned, plaintext or encrypted; everything else is kept', async () => {
    const plain = await sqlite('temp');
    const gone = [
      write(`jarvis.db.tmp-${deadPid}-1`, plain),
      write(`jarvis.db.tmp-${deadPid}-3`, encryptDbFileBytes(plain)), // encrypted temp files are cleaned too
    ];
    const kept = [
      write(`jarvis.db.tmp-${process.pid}-1`, plain), // its process still runs
      write(`jarvis.db.tmp-${deadPid}-2`, plain, new Date()), // too recent
      write(`jarvis.db.corrupt-2026-01-01`, plain),
      write(`jarvis-index.db.tmp-${deadPid}-1`, plain),
      write(`other.db.tmp-${deadPid}-1`, plain),
    ];
    expect(canCleanUpPlaintext(db)).toBe(true);
    await cleanUpPlaintextCopies(db);
    for (const f of gone) expect(fs.existsSync(f)).toBe(false);
    expect(kept.filter((f) => !fs.existsSync(f))).toEqual([]);
  });
});

describe('nothing is touched', () => {
  const damage: [string, () => Promise<void>][] = [
    ['still plaintext', async () => fs.writeFileSync(db, await sqlite('live'))],
    ['damaged', async () => { const b = fs.readFileSync(db); b[b.length >> 1] ^= 1; fs.writeFileSync(db, b); }],
    ['missing', async () => fs.rmSync(db)],
    ['encrypted but not a database', async () => fs.writeFileSync(db, encryptDbFileBytes(Buffer.from('nonsense')))],
    ['locked by another key', async () => { vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'other-key'); }],
  ];
  it.each(damage)('when the live database is %s', async (_name, break_) => {
    const plain = await sqlite('copy');
    const files = [write('jarvis.db.bak.1', plain), write(`jarvis.db.tmp-${deadPid}-1`, plain)];
    await break_();
    await cleanUpPlaintextCopies(db);
    for (const file of files) expect(fs.readFileSync(file).equals(plain)).toBe(true);
  });
});

it('getDatabase cleans up on the first start after the one that encrypted the database', async () => {
  const plain = await sqlite('copy');
  fs.writeFileSync(db, plain);
  const bak1 = write('jarvis.db.bak.1', plain);
  const temp = write(`jarvis.db.tmp-${deadPid}-1`, plain);

  await getDatabase(db);
  closeDatabase();
  await new Promise((r) => setTimeout(r, 100));
  expect(isEncryptedDbFile(fs.readFileSync(db))).toBe(true);
  expect(fs.readFileSync(bak1).equals(plain)).toBe(true);
  expect(fs.existsSync(temp)).toBe(true);

  await getDatabase(db);
  await vi.waitFor(() => {
    expect(isEncryptedDbFile(fs.readFileSync(bak1))).toBe(true);
    expect(fs.existsSync(temp)).toBe(false);
  }, 5000);
});
