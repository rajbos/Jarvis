// ── Opening the database with fallback to its daily backups ──────────────────
// A corrupt jarvis.db is replaced in memory by the newest usable .bak.N file.
// Nothing here modifies an existing file: the unreadable original is copied
// aside before the caller gets a chance to save over it.

import fs from 'fs';
import path from 'path';
import type { Database as SqlJsDatabase, SqlJsStatic } from 'sql.js';
import { DbFormatVersionError, DbKeyError, decryptDbFileBytes, isDecryptableWithCurrentKey, isEncryptedDbFile } from './db-file';
import { logger } from '../services/logger';

/** Number of rotating daily backups kept next to the database (.bak.1 is newest). */
export const BACKUP_COUNT = 3;

/** Number of preserved unreadable originals (jarvis.db.corrupt-*) kept; older ones are deleted. */
export const CORRUPT_COPY_COUNT = 3;

/**
 * Deletes all but the newest `keep` preserved copies of `filePath`. Names embed
 * an ISO timestamp, so they sort chronologically. Never throws: failing to
 * prune must not block recovery. Returns the deleted paths.
 */
export function pruneCorruptCopies(filePath: string, keep: number = CORRUPT_COPY_COUNT): string[] {
  const dir = path.dirname(filePath);
  const prefix = `${path.basename(filePath)}.corrupt-`;
  const removed: string[] = [];
  try {
    const names = fs.readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      const full = path.join(dir, name);
      try {
        fs.unlinkSync(full);
        removed.push(full);
      } catch (err) {
        logger.warn(`[DB] Could not delete old preserved copy ${full}:`, (err as Error).message);
      }
    }
  } catch (err) {
    logger.warn(`[DB] Could not prune preserved copies of ${filePath}:`, (err as Error).message);
  }
  if (removed.length > 0) logger.info(`[DB] Deleted ${removed.length} old preserved database cop${removed.length === 1 ? 'y' : 'ies'}`);
  return removed;
}

export function backupPath(filePath: string, n: number): string {
  return `${filePath}.bak.${n}`;
}

export interface DatabaseRecovery {
  /** Backup file the data was restored from. */
  backupPath: string;
  /** When the restored data was last written. */
  backupDate: Date;
  /** Copy of the unreadable original database file. */
  preservedPath: string;
}

export const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

/** Decrypts (when needed), opens and probes raw file bytes. Throws when they are not a usable database. */
function openBytes(SQL: SqlJsStatic, raw: Buffer): SqlJsDatabase {
  const bytes = isEncryptedDbFile(raw) ? decryptDbFileBytes(raw) : raw;
  // SQLite treats an empty or very short file as a new database, which the
  // next save would write over the user's data.
  if (!bytes.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    throw new Error('file is not a database');
  }
  const database = new SQL.Database(bytes);
  try {
    // sql.js opens lazily: corruption only surfaces on the first query.
    database.exec('SELECT count(*) FROM sqlite_master');
    return database;
  } catch (err) {
    database.close();
    throw err;
  }
}

/**
 * Opens an existing database file, falling back to its backups when it is corrupt.
 *
 * A wrong key and a damaged encrypted file both fail authentication. They are
 * told apart by the backups: only when one decrypts with the current key is the
 * key known to be right and the main file taken as damaged. Otherwise the key
 * error is thrown and every file is left as it was.
 */
export function openDatabaseFile(
  SQL: SqlJsStatic,
  filePath: string,
): { database: SqlJsDatabase; recovery: DatabaseRecovery | null } {
  // A read error (locked file, permissions) is not corruption and propagates.
  const raw = fs.readFileSync(filePath);
  const backups = Array.from({ length: BACKUP_COUNT }, (_, i) => backupPath(filePath, i + 1)).filter((p) => fs.existsSync(p));

  // Nothing to lose and nothing to restore: start fresh.
  if (raw.length === 0 && backups.length === 0) return { database: new SQL.Database(), recovery: null };

  let cause: Error;
  try {
    return { database: openBytes(SQL, raw), recovery: null };
  } catch (err) {
    if (err instanceof DbFormatVersionError) throw err;
    cause = err as Error;
  }
  logger.error(`[DB] Could not open ${filePath}:`, cause.message);

  for (const candidate of backups) {
    let database: SqlJsDatabase;
    try {
      const rawBackup = fs.readFileSync(candidate);
      if (cause instanceof DbKeyError && !isDecryptableWithCurrentKey(rawBackup)) {
        logger.warn(`[DB] Skipping backup ${candidate}: it does not confirm the encryption key`);
        continue;
      }
      database = openBytes(SQL, rawBackup);
    } catch (err) {
      logger.warn(`[DB] Backup ${candidate} is not usable:`, (err as Error).message);
      continue;
    }

    try {
      const backupDate = fs.statSync(candidate).mtime;
      // Copy rather than move: a crash before the next save must not leave a
      // missing jarvis.db, which would start an empty database.
      const preservedPath = `${filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      fs.copyFileSync(filePath, preservedPath, fs.constants.COPYFILE_EXCL);
      logger.warn(`[DB] Restored from backup ${candidate} (${backupDate.toISOString()}); the unreadable file was kept as ${preservedPath}`);
      pruneCorruptCopies(filePath);
      return { database, recovery: { backupPath: candidate, backupDate, preservedPath } };
    } catch (err) {
      database.close();
      throw err;
    }
  }

  if (cause instanceof DbKeyError) throw cause;
  throw new Error(
    `The Jarvis database ${filePath} is corrupt (${cause.message}) and ` +
      (backups.length === 0 ? 'there is no backup to restore. ' : 'none of its backups could be opened. ') +
      'The files were left intact on disk.',
    { cause },
  );
}
