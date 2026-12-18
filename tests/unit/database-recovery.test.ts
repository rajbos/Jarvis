import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import { createMemoryDatabase, getDatabase, getDatabaseRecovery, closeDatabase, getConfigValue, setConfigValue } from '../../src/storage/database';
import { encryptDbFileBytes, decryptDbFileBytes, isEncryptedDbFile } from '../../src/storage/db-file';

describe('Database corruption recovery', { timeout: 20_000 }, () => {
  let template: SqlJsDatabase;
  let dir: string;
  let dbFile: string;
  let savedEnvKey: string | undefined;
  const bak = (n: number): string => `${dbFile}.bak.${n}`;
  const preserved = (): string[] => fs.readdirSync(dir).filter((n) => n.startsWith('jarvis.db.corrupt-'));
  /** Content of every file in the folder, to assert nothing was touched. */
  const snapshot = (): Record<string, string> =>
    Object.fromEntries(fs.readdirSync(dir).map((n) => [n, fs.readFileSync(path.join(dir, n)).toString('base64')]));

  /** Writes a valid encrypted database holding `marker`, padded past the 100 KB rotation threshold. */
  function makeDb(file: string, marker: string): void {
    setConfigValue(template, 'marker', marker);
    fs.writeFileSync(file, encryptDbFileBytes(Buffer.from(template.export())));
  }

  /** Damages an encrypted file so authentication fails while the header stays intact. */
  function flipByte(file: string): void {
    const bytes = fs.readFileSync(file);
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(file, bytes);
  }

  async function expectRestored(marker: string, backup: string, corruptBytes: Buffer): Promise<void> {
    const db = await getDatabase(dbFile);
    expect(getConfigValue(db, 'marker')).toBe(marker);
    expect(getDatabaseRecovery()?.backupPath).toBe(backup);
    expect(preserved()).toHaveLength(1);
    expect(getDatabaseRecovery()?.preservedPath).toBe(path.join(dir, preserved()[0]));
    expect(fs.readFileSync(path.join(dir, preserved()[0])).equals(corruptBytes)).toBe(true);

    // The restored data is persisted, so the next start is a normal one.
    closeDatabase();
    const reopened = await getDatabase(dbFile);
    expect(getConfigValue(reopened, 'marker')).toBe(marker);
    expect(getDatabaseRecovery()).toBeNull();
    closeDatabase();
  }

  beforeAll(async () => {
    template = await createMemoryDatabase();
    setConfigValue(template, 'padding', 'x'.repeat(120_000));
  });
  afterAll(() => template.close());

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-recovery-'));
    dbFile = path.join(dir, 'jarvis.db');
    savedEnvKey = process.env.JARVIS_ENCRYPTION_KEY;
    process.env.JARVIS_ENCRYPTION_KEY = 'recovery-test-key';
  });

  afterEach(() => {
    closeDatabase();
    if (savedEnvKey === undefined) delete process.env.JARVIS_ENCRYPTION_KEY;
    else process.env.JARVIS_ENCRYPTION_KEY = savedEnvKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const damage: [string, (file: string) => void][] = [
    ['not a database', (f) => fs.writeFileSync(f, crypto.randomBytes(200_000))],
    ['damaged ciphertext', flipByte],
    ['cut off halfway', (f) => fs.truncateSync(f, 60_000)],
    ['cut off inside the header', (f) => fs.truncateSync(f, 20)],
    ['a few bytes long', (f) => fs.truncateSync(f, 4)],
    ['empty', (f) => fs.truncateSync(f, 0)],
  ];
  it.each(damage)('restores the newest backup when the main file is %s', async (_name, corrupt) => {
    makeDb(dbFile, 'current');
    makeDb(bak(1), 'newest');
    makeDb(bak(2), 'older');
    corrupt(dbFile);
    await expectRestored('newest', bak(1), fs.readFileSync(dbFile));
  });

  it('restores when a plaintext main file is truncated (only visible on the first query)', async () => {
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run('CREATE TABLE t (v TEXT)');
    legacy.run('INSERT INTO t VALUES (?)', ['y'.repeat(50_000)]);
    const bytes = Buffer.from(legacy.export()).subarray(0, 20_000);
    legacy.close();
    fs.writeFileSync(dbFile, bytes);
    makeDb(bak(1), 'newest');
    await expectRestored('newest', bak(1), bytes);
  });

  it('skips a corrupt newest backup', async () => {
    makeDb(dbFile, 'current');
    makeDb(bak(1), 'newest');
    makeDb(bak(2), 'older');
    flipByte(dbFile);
    flipByte(bak(1));
    await expectRestored('older', bak(2), fs.readFileSync(dbFile));
  });

  it('does not rotate a corrupt file into the backups', async () => {
    makeDb(bak(1), 'newest');
    const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
    fs.utimesSync(bak(1), twoDaysAgo, twoDaysAgo);
    const before = fs.readFileSync(bak(1));
    fs.writeFileSync(dbFile, crypto.randomBytes(200_000));

    await getDatabase(dbFile);
    expect(fs.readFileSync(bak(1)).equals(before)).toBe(true);
    expect(fs.existsSync(bak(2))).toBe(false);
    expect(getDatabaseRecovery()?.backupDate.getTime()).toBeCloseTo(twoDaysAgo.getTime(), -2);
  });

  it('still rotates a healthy file', async () => {
    makeDb(dbFile, 'current');
    const before = fs.readFileSync(dbFile);
    await getDatabase(dbFile);
    expect(fs.readFileSync(bak(1)).equals(before)).toBe(true);
    expect(getDatabaseRecovery()).toBeNull();
  });

  it('encrypts a legacy plaintext database into its backup during rotation', async () => {
    // A legacy plaintext database larger than the 100 KB rotation threshold.
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run('CREATE TABLE t (v TEXT)');
    legacy.run('INSERT INTO t VALUES (?)', ['p'.repeat(120_000)]);
    const plainBytes = Buffer.from(legacy.export());
    legacy.close();
    fs.writeFileSync(dbFile, plainBytes);

    await getDatabase(dbFile);
    // The backup must be encrypted, never a plaintext copy of the user's data.
    const backupBytes = fs.readFileSync(bak(1));
    expect(isEncryptedDbFile(backupBytes)).toBe(true);
    // The backup decrypts to the same content as the original plaintext file.
    expect(decryptDbFileBytes(backupBytes).equals(plainBytes)).toBe(true);
  });

  it('throws and leaves every file intact when all of them are bad', async () => {
    for (const f of [dbFile, bak(1), bak(2), bak(3)]) fs.writeFileSync(f, crypto.randomBytes(200_000));
    const before = snapshot();
    await expect(getDatabase(dbFile)).rejects.toThrow(/corrupt .* none of its backups/);
    closeDatabase(); // before-quit must not save the failed database
    expect(snapshot()).toEqual(before);
  });

  it('throws when the file is corrupt and there are no backups', async () => {
    fs.writeFileSync(dbFile, crypto.randomBytes(200_000));
    const before = snapshot();
    await expect(getDatabase(dbFile)).rejects.toThrow(/corrupt .* no backup/);
    closeDatabase();
    expect(snapshot()).toEqual(before);
  });

  it('does not save a database whose schema init failed', async () => {
    const SQL = await initSqlJs();
    const broken = new SQL.Database();
    // v1 database without github_orgs: the first migration throws.
    broken.run('PRAGMA user_version = 1');
    broken.run('CREATE TABLE t (v TEXT)');
    fs.writeFileSync(dbFile, Buffer.from(broken.export()));
    broken.close();
    const before = snapshot();
    await expect(getDatabase(dbFile)).rejects.toThrow(/github_orgs/);
    closeDatabase();
    expect(snapshot()).toEqual(before);
  });

  it('treats a wrong key as a key problem and leaves every file intact', async () => {
    makeDb(dbFile, 'current');
    makeDb(bak(1), 'newest');
    const before = snapshot();
    process.env.JARVIS_ENCRYPTION_KEY = 'another-key';
    await expect(getDatabase(dbFile)).rejects.toThrow(/encryption key is unavailable/i);
    expect(snapshot()).toEqual(before);
  });

  it('does not let a plaintext backup override a wrong key', async () => {
    makeDb(dbFile, 'current');
    const SQL = await initSqlJs();
    const legacy = new SQL.Database();
    legacy.run('CREATE TABLE t (v TEXT)');
    fs.writeFileSync(bak(1), Buffer.from(legacy.export()));
    legacy.close();
    const before = snapshot();
    process.env.JARVIS_ENCRYPTION_KEY = 'another-key';
    await expect(getDatabase(dbFile)).rejects.toThrow(/encryption key is unavailable/i);
    expect(snapshot()).toEqual(before);
  });

  it('does not restore over a file from a newer format version', async () => {
    makeDb(dbFile, 'current');
    makeDb(bak(1), 'newest');
    const bytes = fs.readFileSync(dbFile);
    bytes[8] = 99;
    fs.writeFileSync(dbFile, bytes);
    const before = snapshot();
    await expect(getDatabase(dbFile)).rejects.toThrow(/format version 99/);
    expect(snapshot()).toEqual(before);
  });

  it('restores a backup whose decrypted payload is checked, not just its header', async () => {
    fs.writeFileSync(dbFile, crypto.randomBytes(200_000));
    const fake = encryptDbFileBytes(Buffer.from('not sqlite at all'));
    expect(isEncryptedDbFile(fake)).toBe(true);
    fs.writeFileSync(bak(1), fake);
    makeDb(bak(2), 'older');
    await expectRestored('older', bak(2), fs.readFileSync(dbFile));
  });
});
