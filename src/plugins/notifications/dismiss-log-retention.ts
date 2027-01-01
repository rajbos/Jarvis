// ── Auto-dismiss log retention ────────────────────────────────────────────────
// Keeps auto_dismiss_log small: the whole database is encrypted and rewritten on
// every save. Rows older than the retention window become one count per day and
// reason in auto_dismiss_daily, so the charts and the all-time total keep them.
import type { Database as SqlJsDatabase } from 'sql.js';
import { saveDatabase } from '../../storage/database';
import { logger } from '../../services/logger';

/** Days of individual dismissals to keep; the history list only shows the newest 200. */
export const DISMISS_LOG_RETENTION_DAYS = 90;
/** Free space the startup cleanup must have produced before it is worth a VACUUM. */
const VACUUM_MIN_FREE_BYTES = 1024 * 1024;

/**
 * Dismissals per UTC day and reason from the detailed log. A notification counts
 * once a day: a sweep that keeps finding the same one logs it again each time.
 */
const LOGGED_PER_DAY_SQL = `
  SELECT date(dismissed_at) AS day, reason, COUNT(DISTINCT notification_id) AS count
  FROM auto_dismiss_log`;

/** Subquery with every dismissal ever, rolled up or not: columns day, reason, count. */
export const DISMISSALS_PER_DAY_SQL = `(
  SELECT day, reason, count FROM auto_dismiss_daily
  UNION ALL ${LOGGED_PER_DAY_SQL} GROUP BY 1, 2)`;

/**
 * Moves rows from before the retention window into daily counts. Works on whole
 * UTC days, so a day is never split. Returns the number of log rows removed; the
 * caller saves. Never throws, and a failure leaves the log as it was.
 */
export function rollUpDismissLog(db: SqlJsDatabase): number {
  try {
    const cutoff = db.exec(`SELECT date('now', '-${DISMISS_LOG_RETENTION_DAYS} days')`)[0].values[0][0];
    db.run('SAVEPOINT roll_up_dismiss_log');
    try {
      db.run(
        `INSERT INTO auto_dismiss_daily (day, reason, count)
         ${LOGGED_PER_DAY_SQL} WHERE date(dismissed_at) < ? GROUP BY 1, 2
         ON CONFLICT(day, reason) DO UPDATE SET count = count + excluded.count`,
        [cutoff],
      );
      db.run('DELETE FROM auto_dismiss_log WHERE date(dismissed_at) < ?', [cutoff]);
      const removed = db.getRowsModified();
      db.run('RELEASE roll_up_dismiss_log');
      return removed;
    } catch (err) {
      db.run('ROLLBACK TO roll_up_dismiss_log');
      db.run('RELEASE roll_up_dismiss_log');
      throw err;
    }
  } catch (err) {
    logger.warn('[AutoDismiss] Could not roll up the dismiss log:', err instanceof Error ? err.message : String(err));
    return 0;
  }
}

/** Startup cleanup: rolls up old rows and gives the freed space back. Never throws. */
export function cleanUpDismissLog(db: SqlJsDatabase): void {
  const removed = rollUpDismissLog(db);
  if (removed === 0) return;
  saveDatabase();
  logger.info(`[AutoDismiss] Dismiss log cleanup: ${removed} row(s) rolled up into daily counts`);
  try {
    // Deleted rows only become free pages, which every save still exports.
    const pragma = (name: string): number => Number(db.exec(`PRAGMA ${name}`)[0]?.values[0]?.[0] ?? 0);
    if (pragma('freelist_count') * pragma('page_size') >= VACUUM_MIN_FREE_BYTES) db.run('VACUUM');
  } catch (err) {
    logger.warn('[AutoDismiss] VACUUM after the dismiss log cleanup failed:', err instanceof Error ? err.message : String(err));
  }
}
