// ── Read-only loader for the README store (jarvis-readmes.db) ─────────────────
// The Electron app fills it (src/services/readme-store.ts); see there for why it
// is a separate file. Only repo search opens it.

import type { Database as SqlJsDatabase } from 'sql.js';
import fs from 'fs';
import { DB_PATH } from './db.js';
import { createSnapshotLoader } from './snapshot-loader.js';
import { getReadmeDbPath } from '../storage/db-file.js';

/** Store path resolved once at startup; can be overridden via JARVIS_README_DB. */
export const README_DB_PATH = process.env['JARVIS_README_DB'] ?? getReadmeDbPath(DB_PATH);

const loader = createSnapshotLoader(
  README_DB_PATH,
  'Jarvis README store',
  'It only holds derived data: quit Jarvis, delete the file, then start Jarvis and let it fetch the READMEs again.',
);

/**
 * Return the README store, or null when the app has not created one yet (the
 * excerpts are then still in the main database). Open the main snapshot FIRST:
 * the app writes this file before it clears the main database, so that order
 * never misses a README that is being moved.
 * The returned handle is shared; callers must NOT close it.
 */
export async function openReadmeSnapshot(): Promise<SqlJsDatabase | null> {
  if (!fs.existsSync(README_DB_PATH)) {
    loader.reset();
    return null;
  }
  return loader.load();
}
