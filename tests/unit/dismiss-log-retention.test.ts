/// <reference path="../../src/types/sql.js.d.ts" />
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

vi.mock('../../src/storage/database', () => ({ saveDatabase: vi.fn() }));
vi.mock('../../src/services/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { saveDatabase } from '../../src/storage/database';
import { logger } from '../../src/services/logger';
import {
  cleanUpDismissLog,
  DISMISS_LOG_RETENTION_DAYS,
  DISMISSALS_PER_DAY_SQL,
  rollUpDismissLog,
} from '../../src/plugins/notifications/dismiss-log-retention';

const OLD = DISMISS_LOG_RETENTION_DAYS + 10;

let db: SqlJsDatabase;

function log(id: string, daysAgo: number, reason = 'deleted_branch', time = '12:00:00'): void {
  db.run(
    `INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason, subject_title)
     VALUES (?, date('now', ?) || ' ' || ?, ?, 'Some title')`,
    [id, `-${daysAgo} days`, time, reason],
  );
}

const rows = (sql: string): unknown[][] => db.exec(sql)[0]?.values ?? [];
const loggedIds = (): unknown[] => rows('SELECT notification_id FROM auto_dismiss_log ORDER BY id').map((r) => r[0]);
const total = (): unknown => rows(`SELECT SUM(count) FROM ${DISMISSALS_PER_DAY_SQL}`)[0][0];

beforeEach(async () => {
  vi.clearAllMocks();
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

afterEach(() => db.close());

describe('rollUpDismissLog', () => {
  it('replaces old rows with counts per day and reason and keeps recent ones', () => {
    log('a', OLD);
    log('b', OLD);
    log('c', OLD, 'recovered_workflow');
    log('recent', 1);

    expect(rollUpDismissLog(db)).toBe(3);
    expect(loggedIds()).toEqual(['recent']);
    expect(rows('SELECT reason, count FROM auto_dismiss_daily ORDER BY reason')).toEqual([
      ['deleted_branch', 2],
      ['recovered_workflow', 1],
    ]);
  });

  it('cuts on whole days', () => {
    log('kept', DISMISS_LOG_RETENTION_DAYS, 'deleted_branch', '00:00:00');
    log('rolled', DISMISS_LOG_RETENTION_DAYS + 1, 'deleted_branch', '23:59:59');
    rollUpDismissLog(db);
    expect(loggedIds()).toEqual(['kept']);
  });

  it('counts a notification that was logged by every sweep once per day, before and after', () => {
    for (let hour = 10; hour < 20; hour++) log('same', OLD, 'deleted_branch', `${hour}:00:00`);
    log('same', OLD + 1);
    expect(total()).toBe(2);
    expect(rollUpDismissLog(db)).toBe(11);
    expect(total()).toBe(2);
  });

  it('adds to a day that was rolled up before', () => {
    log('a', OLD);
    rollUpDismissLog(db);
    log('b', OLD);
    rollUpDismissLog(db);
    expect(rows('SELECT count FROM auto_dismiss_daily')).toEqual([[2]]);
  });

  it('leaves everything in place when the delete fails', () => {
    log('a', OLD);
    db.run("CREATE TRIGGER no_delete BEFORE DELETE ON auto_dismiss_log BEGIN SELECT RAISE(ABORT, 'nope'); END");
    expect(rollUpDismissLog(db)).toBe(0);
    expect(loggedIds()).toEqual(['a']);
    expect(rows('SELECT * FROM auto_dismiss_daily')).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe('cleanUpDismissLog', () => {
  it('saves and shrinks the database after a large roll-up', () => {
    db.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 20000)
       INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason, subject_title)
       SELECT 'n' || i, datetime('now', '-${OLD} days'), 'deleted_branch', printf('%.80c', 'x') FROM n`,
    );
    const pages = (): number => rows('PRAGMA page_count')[0][0] as number;
    const before = pages();
    cleanUpDismissLog(db);
    expect(saveDatabase).toHaveBeenCalledOnce();
    expect(pages()).toBeLessThan(before / 2);
    expect(total()).toBe(20000);
  });

  it('does not save when there is nothing old', () => {
    log('recent', 1);
    cleanUpDismissLog(db);
    expect(saveDatabase).not.toHaveBeenCalled();
  });
});
