// ── Shared snapshot loading for the MCP server's read-only databases ──────────
// Used by db.ts (jarvis.db) and index-db.ts (jarvis-index.db). Parses a file
// once per mtime/size, remembers a file that cannot be parsed the same way, and
// turns failures into errors that tell the MCP client what to do.
//
// There is deliberately no fallback to the previous snapshot or to the app's
// .bak files: stale data presented as live is worse than an error, and
// recovering the file is the desktop app's job.

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import { readDbFileBytes } from '../storage/db-file.js';
import { resetEncryptionKeyCache } from '../storage/encryption.js';

type SqlJs = Awaited<ReturnType<typeof initSqlJs>>;

let SQL: SqlJs | null = null;

async function getSql(): Promise<SqlJs> {
  if (!SQL) SQL = await initSqlJs();
  return SQL;
}

export interface SnapshotLoader {
  /** Return the snapshot of the (existing) file; callers must NOT close it. */
  load(): Promise<SqlJsDatabase>;
  /** Forget the cached result, so the next load() re-reads the file. */
  reset(): void;
}

/**
 * @param filePath      database file to load
 * @param label         how errors name the file, e.g. "Jarvis database"
 * @param corruptAdvice what the user should do when the file cannot be parsed
 */
export function createSnapshotLoader(filePath: string, label: string, corruptAdvice: string): SnapshotLoader {
  let cached: { mtimeMs: number; size: number; db?: SqlJsDatabase; error?: string } | null = null;

  function reset(): void {
    cached?.db?.close();
    cached = null;
  }

  async function load(): Promise<SqlJsDatabase> {
    const sql = await getSql();
    const { mtimeMs, size } = fs.statSync(filePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      if (cached.db) return cached.db;
      throw new Error(cached.error);
    }

    let bytes: Buffer;
    try {
      // Decrypts in memory when the file is encrypted (magic header); legacy
      // plaintext files load as-is. Read-only: nothing is written back.
      bytes = readDbFileBytes(filePath);
    } catch (err) {
      // Not remembered: the encryption key (or access to a locked file) can come
      // back without the file changing. Drop the cached key too, or the retry
      // would reuse the wrong one.
      reset();
      resetEncryptionKeyCache();
      throw new Error(
        `The ${label} at ${filePath} could not be read or decrypted: ${(err as Error).message}`,
        { cause: err },
      );
    }

    try {
      const db = parse(sql, bytes);
      reset();
      cached = { mtimeMs, size, db };
      return db;
    } catch (err) {
      reset();
      const error =
        `The ${label} at ${filePath} is damaged and could not be opened as a SQLite database ` +
        `(${(err as Error).message}). ${corruptAdvice}`;
      cached = { mtimeMs, size, error };
      throw new Error(error, { cause: err });
    }
  }

  return { load, reset };
}

function parse(sql: SqlJs, bytes: Buffer): SqlJsDatabase {
  // sql.js opens zero bytes as a valid, empty database.
  if (bytes.length === 0) throw new Error('the file is empty');
  const db = new sql.Database(bytes);
  try {
    // sql.js only notices a corrupt file on the first statement.
    db.exec('SELECT count(*) FROM sqlite_master');
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
