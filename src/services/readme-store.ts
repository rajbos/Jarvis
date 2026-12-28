// ── README store ──────────────────────────────────────────────────────────────
// README excerpts live in their OWN SQLite file (jarvis-readmes.db, next to
// jarvis.db). Only the MCP server's repo search reads them, but in the main
// database they were most of its size: held in memory by the app and rewritten
// on every save.
//
// github_repos.readme_excerpt is only a staging column. The trickle loader
// (github-repo-catalog.ts) writes new excerpts there, and moveReadmesToStore()
// moves them out in bulk. The store is on disk before the column is cleared, so
// a crash in between only repeats the move. The first move after an upgrade is
// also the migration of everything older versions stored in the column.

import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import fs from 'node:fs';
import { DbKeyError, asBuffer, encryptDbFileBytes, readDbFileBytes } from '../storage/db-file';
import { saveDatabase, writeFileAtomic } from '../storage/database';
import { logger } from './logger';

// A plain rowid table: WITHOUT ROWID stores long texts with about 45% overhead.
const STORE_SCHEMA = 'CREATE TABLE IF NOT EXISTS readmes (full_name TEXT PRIMARY KEY, excerpt TEXT NOT NULL)';

/** Free space in the main database that is worth a VACUUM after a move. */
const VACUUM_MIN_FREE_BYTES = 1024 * 1024;

export interface ReadmeMoveResult {
  moved: number;
  /** Stored READMEs dropped because the repo, or its README, is gone. */
  removed: number;
  /** Repos whose README text turned out to be missing and is fetched again. */
  refetch: number;
}

/**
 * Open the store, or an empty one when there is no usable file: everything in it
 * can be fetched again. The main database opened with the same key, so a store
 * that does not decrypt is damaged. A locked file or one written by a newer
 * version still throws, so it is never overwritten.
 */
async function openStore(filePath: string): Promise<SqlJsDatabase> {
  const SQL = await initSqlJs();
  if (fs.existsSync(filePath)) {
    let bytes: Buffer | null = null;
    try {
      bytes = readDbFileBytes(filePath);
    } catch (err) {
      if (!(err instanceof DbKeyError)) throw err;
      logger.warn('[Readmes] The README store cannot be decrypted, rebuilding it');
    }
    if (bytes) {
      const store = new SQL.Database(bytes);
      try {
        store.run(STORE_SCHEMA);
        return store;
      } catch (err) {
        logger.warn('[Readmes] The README store is unreadable, rebuilding it:', (err as Error).message);
        store.close();
      }
    }
  }
  const store = new SQL.Database();
  store.run(STORE_SCHEMA);
  return store;
}

function eachRow(db: SqlJsDatabase, sql: string, visit: (row: Record<string, unknown>) => void): void {
  const stmt = db.prepare(sql);
  try {
    while (stmt.step()) visit(stmt.getAsObject());
  } finally {
    stmt.free();
  }
}

function pragma(db: SqlJsDatabase, name: string): number {
  return Number(db.exec(`PRAGMA ${name}`)[0]?.values[0]?.[0] ?? 0);
}

/**
 * Move staged README excerpts from the main database to the store at `filePath`.
 * Does nothing when no excerpt is staged and the store exists.
 */
export async function moveReadmesToStore(db: SqlJsDatabase, filePath: string): Promise<ReadmeMoveResult> {
  const result: ReadmeMoveResult = { moved: 0, removed: 0, refetch: 0 };
  const hasStaged = db.exec('SELECT 1 FROM github_repos WHERE readme_excerpt IS NOT NULL LIMIT 1').length > 0;
  if (!hasStaged && fs.existsSync(filePath)) return result;

  const store = await openStore(filePath);
  try {
    // No awaits from here on: nothing may stage an excerpt between reading and clearing.
    const insert = store.prepare('INSERT OR REPLACE INTO readmes (full_name, excerpt) VALUES (?, ?)');
    store.run('BEGIN');
    try {
      eachRow(db, 'SELECT full_name, readme_excerpt FROM github_repos WHERE readme_excerpt IS NOT NULL', (r) => {
        insert.run([r.full_name as string, r.readme_excerpt as string]);
        result.moved++;
      });
    } finally {
      insert.free();
    }

    const stored = new Set<string>();
    eachRow(store, 'SELECT full_name FROM readmes', (r) => stored.add(r.full_name as string));
    const missing: string[] = [];
    const gone = new Set(stored);
    eachRow(db, "SELECT full_name, readme_status, readme_etag FROM github_repos WHERE readme_status IN ('ok', 'error')", (r) => {
      const name = r.full_name as string;
      gone.delete(name);
      if (!stored.has(name) && (r.readme_status === 'ok' || r.readme_etag !== null)) missing.push(name);
    });
    for (const name of gone) store.run('DELETE FROM readmes WHERE full_name = ?', [name]);
    result.removed = gone.size;
    store.run('COMMIT');

    writeFileAtomic(filePath, encryptDbFileBytes(asBuffer(store.export())));

    db.run('UPDATE github_repos SET readme_excerpt = NULL WHERE readme_excerpt IS NOT NULL');
    // An ETag without its text would be answered with "304 Not Modified" forever.
    // Failed fetches keep their date, so they are still retried once a day.
    for (const name of missing) {
      db.run(
        `UPDATE github_repos SET readme_etag = NULL,
           readme_fetched_at = CASE WHEN readme_status = 'ok' THEN NULL ELSE readme_fetched_at END
         WHERE full_name = ?`,
        [name],
      );
    }
    result.refetch = missing.length;
  } finally {
    store.close();
  }

  // Cleared text only becomes free pages, which every save would still write.
  if (pragma(db, 'freelist_count') * pragma(db, 'page_size') >= VACUUM_MIN_FREE_BYTES) db.run('VACUUM');
  saveDatabase();
  logger.info(`[Readmes] Moved ${result.moved} README(s) to ${filePath}, removed ${result.removed}, ${result.refetch} to fetch again`);
  return result;
}
