// ── Read-only database loader for the MCP server ──────────────────────────────
// Opens the Jarvis SQLite database as a snapshot (no migrations, no saves,
// no backup rotation). Every call checks the file's mtime/size, so tool results
// always reflect the latest state written by the Electron app, but the parsed
// database is reused while the file is unchanged (it can hold large cached
// OneNote pages and workflow log excerpts).

import type { Database as SqlJsDatabase } from 'sql.js';
import path from 'path';
import fs from 'fs';
import { createSnapshotLoader } from './snapshot-loader.js';

function getDefaultDbPath(): string {
  const appData =
    process.env.APPDATA ||
    path.join(process.env.USERPROFILE ?? '', 'AppData', 'Roaming');
  return path.join(appData, 'Jarvis', 'jarvis.db');
}

/** DB path resolved once at startup; can be overridden via JARVIS_DB env var. */
export const DB_PATH = process.env['JARVIS_DB'] ?? getDefaultDbPath();

const loader = createSnapshotLoader(
  DB_PATH,
  'Jarvis database',
  'No data is returned rather than stale data. Restart the Jarvis desktop app so it can repair or rewrite the ' +
    `file; if that does not help, quit Jarvis and restore the newest working backup (${path.basename(DB_PATH)}.bak.1 to .bak.3 in ` +
    'the same folder), then try again.',
);

/**
 * Return a read-only snapshot of the Jarvis database, re-reading and re-parsing
 * the file only when its mtime or size changed since the last load.
 * Call this at the start of every tool handler to get up-to-date data.
 * Throws an actionable error when the file cannot be read, decrypted or parsed.
 * The returned handle is shared; callers must NOT close it.
 */
export async function openSnapshot(): Promise<SqlJsDatabase> {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`Jarvis database not found at: ${DB_PATH}
Is Jarvis installed and has it been started at least once?`);
  }
  return loader.load();
}
