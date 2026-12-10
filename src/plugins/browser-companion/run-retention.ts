// ── Browser skill run retention ───────────────────────────────────────────────
// Keeps browser_skill_runs small: the whole database is encrypted and rewritten
// on every save, so run history that only grows slows down the entire app.
import type { Database as SqlJsDatabase } from 'sql.js';
import { saveDatabase } from '../../storage/database';
import { logger } from '../../services/logger';

/** Finished runs kept per skill; matches the number the panel lists. */
export const MAX_RUNS_PER_SKILL = 50;
/** Longest JSON text stored in extracted_data for one run. */
export const MAX_STORED_DATA_CHARS = 20_000;
/** Escaping the preview can double its length, so half the cap always fits. */
const PREVIEW_CHARS = MAX_STORED_DATA_CHARS / 2 - 200;
/** Free space the startup cleanup must have produced before it is worth a VACUUM. */
const VACUUM_MIN_FREE_BYTES = 1024 * 1024;

/** Returns `json` unchanged when small enough, else a JSON object holding a preview of it. */
export function capStoredJson(json: string): string {
  if (json.length <= MAX_STORED_DATA_CHARS) return json;
  return JSON.stringify({
    truncated: true,
    originalLength: json.length,
    preview: `${json.slice(0, PREVIEW_CHARS)}… [truncated]`,
  });
}

/**
 * Deletes a skill's oldest finished runs beyond the cap. Running rows are never
 * removed, and neither is the newest run: scheduling reads MAX(started_at).
 */
function deleteExcessRuns(db: SqlJsDatabase, skillId: number): number {
  db.run(
    `DELETE FROM browser_skill_runs
     WHERE skill_id = ? AND COALESCE(status, '') <> 'running' AND id NOT IN (
       SELECT id FROM browser_skill_runs
       WHERE skill_id = ? AND COALESCE(status, '') <> 'running'
       ORDER BY started_at DESC, id DESC LIMIT ?)`,
    [skillId, skillId, MAX_RUNS_PER_SKILL],
  );
  return db.getRowsModified();
}

/** Prunes one skill's history after a run. Never throws; the caller saves. */
export function pruneSkillRuns(db: SqlJsDatabase, skillId: number): void {
  try {
    deleteExcessRuns(db, skillId);
  } catch (err) {
    logger.warn('[BrowserSkill] Could not prune run history:', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Startup cleanup: shrinks history recorded before these caps existed, also for
 * skills that no longer run or were deleted (foreign keys are not enforced, so
 * deleting a skill leaves its runs behind). Never throws.
 */
export function cleanUpRunHistory(db: SqlJsDatabase): void {
  try {
    db.run(
      `DELETE FROM browser_skill_runs
       WHERE COALESCE(status, '') <> 'running' AND skill_id NOT IN (SELECT id FROM browser_skills)`,
    );
    let changed = db.getRowsModified();

    const skills = db.exec('SELECT DISTINCT skill_id FROM browser_skill_runs');
    for (const [skillId] of skills[0]?.values ?? []) changed += deleteExcessRuns(db, skillId as number);

    // Load oversized payloads one at a time; together they can be very large.
    const oversized = db.exec('SELECT id FROM browser_skill_runs WHERE length(extracted_data) > ?', [
      MAX_STORED_DATA_CHARS,
    ]);
    for (const [id] of oversized[0]?.values ?? []) {
      const json = db.exec('SELECT extracted_data FROM browser_skill_runs WHERE id = ?', [id])[0].values[0][0];
      db.run('UPDATE browser_skill_runs SET extracted_data = ? WHERE id = ?', [capStoredJson(String(json)), id]);
      changed += db.getRowsModified();
    }

    if (changed === 0) return;
    saveDatabase();
    logger.info(`[BrowserSkill] Run history cleanup: ${changed} row(s) removed or truncated`);

    // Deleted rows only become free pages, which every save still exports.
    const pragma = (name: string): number => Number(db.exec(`PRAGMA ${name}`)[0]?.values[0]?.[0] ?? 0);
    if (pragma('freelist_count') * pragma('page_size') >= VACUUM_MIN_FREE_BYTES) db.run('VACUUM');
  } catch (err) {
    logger.warn('[BrowserSkill] Run history cleanup failed:', err instanceof Error ? err.message : String(err));
  }
}
