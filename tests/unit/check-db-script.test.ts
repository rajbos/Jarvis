import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { encryptBytes } from '../../src/storage/encryption';
import { DB_FILE_FORMAT_VERSION, DB_FILE_MAGIC } from '../../src/storage/db-file';

type ReadDatabaseBytes = (
  file: string,
  unlock: () => Promise<Buffer[]>,
) => Promise<{ bytes: Buffer; encrypted: boolean }>;

const SCRIPT = path.resolve(__dirname, '../../.github/skills/check-db/check-db.js');
const KEY = Buffer.alloc(32, 3);
const PLAIN = Buffer.from('SQLite format 3\0 synthetic');
let dir: string;
let file: string;
let readDatabaseBytes: ReadDatabaseBytes;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-check-db-'));
  file = path.join(dir, 'jarvis.db');
  vi.stubEnv('JARVIS_ENCRYPTION_KEY', '');
  vi.stubEnv('JARVIS_DB', file); // read when the script loads; also locates the fallback keys
  const nodeRequire = createRequire(import.meta.url);
  delete nodeRequire.cache[SCRIPT];
  ({ readDatabaseBytes } = nodeRequire(SCRIPT) as { readDatabaseBytes: ReadDatabaseBytes });
  fs.writeFileSync(file, Buffer.concat([DB_FILE_MAGIC, Buffer.from([DB_FILE_FORMAT_VERSION]), encryptBytes(PLAIN, KEY)]));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('check-db script', () => {
  it('reads a database encrypted with the key in keystore.bin', async () => {
    const result = await readDatabaseBytes(file, async () => [Buffer.alloc(32, 9), KEY]);
    expect(result.encrypted).toBe(true);
    expect(result.bytes.equals(PLAIN)).toBe(true);
  });

  it('does not start Electron when a key file next to the database fits', async () => {
    fs.writeFileSync(path.join(dir, 'keystore.fallback.bin'), KEY);
    const unlock = vi.fn<() => Promise<Buffer[]>>();
    expect((await readDatabaseBytes(file, unlock)).bytes.equals(PLAIN)).toBe(true);
    expect(unlock).not.toHaveBeenCalled();
  });

  it('reads a plaintext database without any key', async () => {
    fs.writeFileSync(file, PLAIN);
    const result = await readDatabaseBytes(file, async () => { throw new Error('not needed'); });
    expect(result).toEqual({ bytes: PLAIN, encrypted: false });
  });

  it('explains why it cannot decrypt, leaving every file alone', async () => {
    const before = fs.readFileSync(file);
    await expect(readDatabaseBytes(file, async () => { throw new Error('no helper here'); })).rejects.toThrow(/cannot decrypt .*no helper here/);
    await expect(readDatabaseBytes(file, async () => [])).rejects.toThrow(/no available key works/);
    expect(fs.readdirSync(dir)).toEqual(['jarvis.db']);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});
