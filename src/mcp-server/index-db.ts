// ── Read-only loader for the local file index (jarvis-index.db) ───────────────
// The Electron app builds this index; the MCP server only reads it. Like the
// main database, it is loaded fresh per call so results reflect the latest
// indexing run, but the parsed database is reused while the file is unchanged
// because the index can be tens of megabytes.

import type { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import { DB_PATH } from './db.js';
import { createSnapshotLoader } from './snapshot-loader.js';
import { getIndexDbPath } from '../services/local-file-index.js';

/** Index path resolved once at startup; can be overridden via JARVIS_INDEX_DB. */
export const INDEX_DB_PATH = process.env['JARVIS_INDEX_DB'] ?? getIndexDbPath(DB_PATH);

const loader = createSnapshotLoader(
  INDEX_DB_PATH,
  'Jarvis local file index',
  'It only holds derived data: quit Jarvis, delete the file, then start Jarvis and let its local repo scan rebuild it.',
);

/**
 * Return the index database, or null when the app has not built one yet.
 * Throws an actionable error when the file cannot be read, decrypted or parsed.
 * The returned handle is shared; callers must NOT close it.
 */
export async function openIndexSnapshot(): Promise<SqlJsDatabase | null> {
  if (!fs.existsSync(INDEX_DB_PATH)) {
    // Index was removed (cleared or mid-rebuild): drop the stale handle so a
    // recreated file is always re-read, even if mtime/size happen to match.
    loader.reset();
    return null;
  }
  return loader.load();
}
