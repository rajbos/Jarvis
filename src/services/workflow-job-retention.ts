// ── Workflow job retention ────────────────────────────────────────────────────
// Keeps github_workflow_jobs small: the whole database is encrypted and rewritten
// on every save, and each failed job holds up to 13 KB of log text. Jobs are only
// ever looked up through a stored run, so a job without its run is dead weight.
import type { Database as SqlJsDatabase } from 'sql.js';
import { saveDatabase } from '../storage/database';
import { logger } from './logger';

/** Free space the startup cleanup must have produced before it is worth a VACUUM. */
const VACUUM_MIN_FREE_BYTES = 1024 * 1024;

/**
 * Deletes jobs whose run is no longer stored, for one repo or for all of them.
 * Call it after the new runs are stored: a refresh does not fetch the jobs of
 * every run again, so jobs of runs that are still there must survive. Returns
 * the number of rows removed; the caller saves.
 */
export function deleteOrphanedJobs(db: SqlJsDatabase, repoFullName?: string): number {
  // The subquery is not correlated: each job is one lookup in the runs' primary key.
  const orphaned = 'run_id NOT IN (SELECT id FROM github_workflow_runs)';
  if (repoFullName === undefined) {
    db.run(`DELETE FROM github_workflow_jobs WHERE ${orphaned}`);
  } else {
    db.run(`DELETE FROM github_workflow_jobs WHERE repo_full_name = ? AND ${orphaned}`, [repoFullName]);
  }
  return db.getRowsModified();
}

/**
 * Startup cleanup: removes orphans left by versions that never deleted jobs, and
 * gives the freed space back. Never throws.
 */
export function cleanUpOrphanedJobs(db: SqlJsDatabase): void {
  try {
    const removed = deleteOrphanedJobs(db);
    if (removed === 0) return;
    saveDatabase();
    logger.info(`[Workflows] Job cleanup: ${removed} row(s) without a stored run removed`);

    // Deleted rows only become free pages, which every save still exports.
    const pragma = (name: string): number => Number(db.exec(`PRAGMA ${name}`)[0]?.values[0]?.[0] ?? 0);
    if (pragma('freelist_count') * pragma('page_size') >= VACUUM_MIN_FREE_BYTES) db.run('VACUUM');
  } catch (err) {
    logger.warn('[Workflows] Job cleanup failed:', err instanceof Error ? err.message : String(err));
  }
}
