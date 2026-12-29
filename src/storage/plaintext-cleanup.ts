// ── Plaintext copies and abandoned temp files ────────────────────────────────
// Encrypting jarvis.db leaves older plaintext copies next to it: the .bak.N
// backups, and .tmp-* files from saves that were interrupted. Backups are
// re-encrypted in place and abandoned temp files (plaintext or encrypted)
// deleted, but only once the encrypted database has proved readable: until then
// a plaintext copy may be the only one left.
//
// Other copies (the file index) are left alone. jarvis.db.corrupt-* copies are
// capped by pruneCorruptCopies() in db-recovery.ts when a new one is created.

import fs from 'fs';
import path from 'path';
import { encryptDbFileBytes, decryptDbFileBytes, isDecryptableWithCurrentKey } from './db-file';
import { BACKUP_COUNT, SQLITE_MAGIC, backupPath } from './db-recovery';
import { logger } from '../services/logger';

/** A temp file younger than this may still be in use, e.g. by a copy synced from another machine. */
export const TEMP_MIN_AGE_MS = 24 * 60 * 60 * 1000;

function isPlaintextDb(file: string): boolean {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(SQLITE_MAGIC.length);
      return fs.readSync(fd, head, 0, head.length, 0) === head.length && head.equals(SQLITE_MAGIC);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** True when a process with this id runs; also when that cannot be determined. */
function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Files in the database's folder whose name after the database name matches `pattern`, which captures the id of a process that is gone. */
function abandonedFiles(dbPath: string, pattern: RegExp): string[] {
  const dir = path.dirname(dbPath);
  const base = path.basename(dbPath);
  try {
    return fs.readdirSync(dir)
      .filter((name) => {
        const pid = name.startsWith(base) ? pattern.exec(name.slice(base.length))?.[1] : undefined;
        return pid !== undefined && !processIsRunning(Number(pid));
      })
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function plaintextBackups(dbPath: string): string[] {
  return Array.from({ length: BACKUP_COUNT }, (_, i) => backupPath(dbPath, i + 1)).filter(isPlaintextDb);
}

/**
 * Abandoned temp files of writeFileAtomic() / copyFileAtomicEncrypted() whose
 * process is gone. Both plaintext (legacy) and encrypted temp files are
 * included: the main database file is authoritative, and a temp file whose
 * rename never completed is an incomplete write, never a source of truth.
 */
function abandonedTempFiles(dbPath: string): string[] {
  return abandonedFiles(dbPath, /^\.tmp-(\d+)-\d+$/).filter((file) => {
    try {
      return Date.now() - fs.statSync(file).mtimeMs > TEMP_MIN_AGE_MS;
    } catch {
      return false;
    }
  });
}

/**
 * True when there are plaintext copies to clean up and the encrypted database on
 * disk opens with the current key. Call it BEFORE the first save: a file written
 * by an earlier run proves that the key survived a restart. (On the run that first
 * encrypts the database it is still plaintext, so cleanup waits for the next one.)
 */
export function canCleanUpPlaintext(dbPath: string): boolean {
  try {
    if (plaintextBackups(dbPath).length === 0 && abandonedTempFiles(dbPath).length === 0) return false;
    return isDecryptableWithCurrentKey(fs.readFileSync(dbPath));
  } catch (err) {
    logger.warn('[DB] Could not check for plaintext copies:', (err as Error).message);
    return false;
  }
}

/** True when the database file on disk decrypts with the current key to a SQLite database. */
function liveFileIsReadable(dbPath: string): boolean {
  const bytes = fs.readFileSync(dbPath);
  return isDecryptableWithCurrentKey(bytes) && decryptDbFileBytes(bytes).subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
}

/** Replace a plaintext backup by an encrypted copy that was read back and compared first. */
async function encryptBackup(file: string): Promise<void> {
  const tmp = `${file}.encrypting-${process.pid}`;
  try {
    const { atime, mtime } = await fs.promises.stat(file);
    const plain = await fs.promises.readFile(file);
    const handle = await fs.promises.open(tmp, 'w');
    try {
      await handle.writeFile(encryptDbFileBytes(plain));
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!decryptDbFileBytes(await fs.promises.readFile(tmp)).equals(plain)) {
      throw new Error('the encrypted copy does not match');
    }
    // The date decides when backups rotate and is shown after a restore.
    await fs.promises.utimes(tmp, atime, mtime);
    await fs.promises.rename(tmp, file);
    logger.info(`[DB] Encrypted the plaintext backup ${path.basename(file)}`);
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Encrypt plaintext backups and delete abandoned temp files (plaintext or
 * encrypted). Call it after a successful save, and only when
 * {@link canCleanUpPlaintext} was true before it. Never throws; whatever fails
 * is kept and retried on the next start.
 */
export async function cleanUpPlaintextCopies(dbPath: string): Promise<void> {
  try {
    if (!liveFileIsReadable(dbPath)) {
      logger.warn('[DB] Kept plaintext copies: the encrypted database could not be read back');
      return;
    }
  } catch (err) {
    logger.warn('[DB] Kept plaintext copies:', (err as Error).message);
    return;
  }

  const attempt = async (file: string, action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (err) {
      logger.warn(`[DB] Could not clean up ${path.basename(file)}:`, (err as Error).message);
    }
  };
  // Encrypted half-finished copies of an earlier cleanup: the originals still exist.
  for (const file of abandonedFiles(dbPath, /^\.bak\.\d\.encrypting-(\d+)$/)) {
    await attempt(file, () => fs.promises.rm(file));
  }
  for (const file of plaintextBackups(dbPath)) await attempt(file, () => encryptBackup(file));
  for (const file of abandonedTempFiles(dbPath)) {
    await attempt(file, async () => {
      await fs.promises.rm(file);
      logger.info(`[DB] Deleted the abandoned temp file ${path.basename(file)}`);
    });
  }
}
