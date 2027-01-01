/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Notifications plugin — IPC handler tests.
 *
 * Full-handler pattern: registers only the notifications handlers against a
 * real in-memory DB, then invokes captured handlers directly to verify:
 * - Input validation guards
 * - `markNotificationRead` (not DELETE) is called when dismissing
 * - Auto-dismiss log listing/stats
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

// ── Track registered handlers ─────────────────────────────────────────────────
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/services/github-oauth', () => ({
  getPrimaryGitHubLogin: vi.fn(() => null),
}));

vi.mock('../../src/services/github-repo-access', () => ({
  listAccountsWithAccess: vi.fn(async () => []),
  accessForRepo: vi.fn(async () => null),
  accessForOwner: vi.fn(async () => null),
  accessForAccount: vi.fn(async () => null),
}));

vi.mock('../../src/services/github-notifications', () => ({
  fetchNotifications: vi.fn().mockResolvedValue([]),
  fetchNotificationsForRepo: vi.fn().mockResolvedValue([]),
  loadKnownSubjectActors: vi.fn(() => new Map()),
  storeNotificationsForAccount: vi.fn(),
  deleteNotificationsOfUntrackedAccounts: vi.fn(),
  storeNotificationsForOwner: vi.fn(),
  storeNotificationsForRepo: vi.fn(),
  getNotificationCounts: vi.fn().mockReturnValue({ total: 0, perOrg: {}, perRepo: {}, starredTotal: 0, fetchedAt: null }),
  listNotificationsForRepo: vi.fn().mockReturnValue([]),
  listNotificationsForOwner: vi.fn().mockReturnValue([]),
  listNotificationsForStarred: vi.fn().mockReturnValue([]),
  listPrNotifications: vi.fn().mockReturnValue([]),
  listIssueNotifications: vi.fn().mockReturnValue([]),
  deleteNotification: vi.fn(),
  markNotificationRead: vi.fn().mockResolvedValue(undefined),
  listMergedDependabotPRNotifications: vi.fn().mockResolvedValue([]),
  listDeletedBranchNotifications: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/services/github-workflows', () => ({
  fetchAndStoreWorkflowData: vi.fn().mockResolvedValue({ runsStored: 0 }),
}));

vi.mock('../../src/plugins/notifications/workflow-cache', () => ({
  isWorkflowDataFresh: vi.fn().mockReturnValue(true),
}));

import { registerHandlers } from '../../src/plugins/notifications/handler';
import {
  listAccountsWithAccess,
  accessForRepo,
  accessForOwner,
  accessForAccount,
} from '../../src/services/github-repo-access';
import {
  markNotificationRead,
  deleteNotification,
  listNotificationsForRepo,
  listIssueNotifications,
  listDeletedBranchNotifications,
  getNotificationCounts,
} from '../../src/services/github-notifications';

// ── Helper ────────────────────────────────────────────────────────────────────

function callHandler(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for channel "${channel}"`);
  const fakeEvent = { sender: { id: 1, send: vi.fn(), isDestroyed: () => false } };
  return handler(fakeEvent, ...args);
}

/** Make the (single) tracked account `login` usable with `token`, or none at all. */
function setAccess(account: { token: string; login: string } | null): void {
  const access = account
    ? { id: account.login, host: 'github.com', login: account.login, token: account.token, source: 'oauth' as const, isPrimary: true }
    : null;
  vi.mocked(listAccountsWithAccess).mockResolvedValue(access ? [access] : []);
  vi.mocked(accessForRepo).mockResolvedValue(access);
  vi.mocked(accessForOwner).mockResolvedValue(access);
  vi.mocked(accessForAccount).mockResolvedValue(access);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Notifications plugin — IPC handlers', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    process.env.JARVIS_ENCRYPTION_KEY = 'test-encryption-key-notifications-handler';
    vi.clearAllMocks();
    handlers.clear();

    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());

    registerHandlers(db, () => null);

    setAccess(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    db.close();
  });

  // ── github:fetch-notifications ────────────────────────────────────────────

  describe('github:fetch-notifications', () => {
    it('returns error when not authenticated', async () => {
      const result = (await callHandler('github:fetch-notifications')) as Record<string, unknown>;
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Not authenticated');
    });

    it('returns notification counts when authenticated', async () => {
      setAccess({ token: 'tok', login: 'user' });
      const result = await callHandler('github:fetch-notifications');
      expect(getNotificationCounts).toHaveBeenCalled();
      expect(result).toMatchObject({ total: 0 });
    });
  });

  // ── github:notification-counts ────────────────────────────────────────────

  describe('github:notification-counts', () => {
    it('returns counts from the DB', () => {
      const result = callHandler('github:notification-counts');
      expect(getNotificationCounts).toHaveBeenCalledWith(db);
      expect(result).toMatchObject({ total: 0 });
    });

    it('resolves { ok: false, error } via safeHandle when the underlying call throws', async () => {
      vi.mocked(getNotificationCounts).mockImplementationOnce(() => {
        throw new Error('db read failed');
      });
      // This handler has no try/catch of its own — safeHandle must catch the
      // synchronous throw and turn it into a predictable error payload instead
      // of letting it propagate/reject to the renderer.
      const result = await callHandler('github:notification-counts');
      expect(result).toEqual({ ok: false, error: 'db read failed' });
    });
  });

  // ── github:fetch-notifications-for-owner ──────────────────────────────────

  describe('github:fetch-notifications-for-owner', () => {
    it('returns error for empty owner', async () => {
      const result = (await callHandler('github:fetch-notifications-for-owner', '')) as Record<string, unknown>;
      expect(result).toEqual({ ok: false, error: 'Invalid owner' });
    });

    it('returns error for non-string owner', async () => {
      const result = (await callHandler('github:fetch-notifications-for-owner', 42)) as Record<string, unknown>;
      expect(result).toEqual({ ok: false, error: 'Invalid owner' });
    });

    it('returns error when not authenticated', async () => {
      const result = (await callHandler('github:fetch-notifications-for-owner', 'myorg')) as Record<string, unknown>;
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Not authenticated');
    });
  });

  // ── github:fetch-notifications-for-repo ───────────────────────────────────

  describe('github:fetch-notifications-for-repo', () => {
    it('returns error for repo name without slash', async () => {
      const result = (await callHandler('github:fetch-notifications-for-repo', 'noslash')) as Record<string, unknown>;
      expect(result).toEqual({ ok: false, error: 'Invalid repo' });
    });

    it('returns error for non-string repo name', async () => {
      const result = (await callHandler('github:fetch-notifications-for-repo', 123)) as Record<string, unknown>;
      expect(result).toEqual({ ok: false, error: 'Invalid repo' });
    });

    it('returns error when not authenticated', async () => {
      const result = (await callHandler('github:fetch-notifications-for-repo', 'owner/repo')) as Record<string, unknown>;
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Not authenticated');
    });
  });

  // ── github:list-notifications-for-repo ───────────────────────────────────

  describe('github:list-notifications-for-repo', () => {
    it('returns empty array for empty repoFullName', () => {
      const result = callHandler('github:list-notifications-for-repo', '');
      expect(result).toEqual([]);
    });

    it('returns empty array for non-string repoFullName', () => {
      const result = callHandler('github:list-notifications-for-repo', null);
      expect(result).toEqual([]);
    });

    it('delegates to service for valid repoFullName', () => {
      callHandler('github:list-notifications-for-repo', 'owner/repo');
      expect(listNotificationsForRepo).toHaveBeenCalledWith(db, 'owner/repo');
    });
  });

  // ── github:list-notifications-for-owner ──────────────────────────────────

  describe('github:list-notifications-for-owner', () => {
    it('returns empty array for empty owner', () => {
      const result = callHandler('github:list-notifications-for-owner', '');
      expect(result).toEqual([]);
    });

    it('returns empty array for non-string owner', () => {
      const result = callHandler('github:list-notifications-for-owner', 0);
      expect(result).toEqual([]);
    });
  });

  // ── github:dismiss-notification ───────────────────────────────────────────

  describe('github:dismiss-notification', () => {
    it('does nothing for empty id', async () => {
      await callHandler('github:dismiss-notification', '');
      expect(markNotificationRead).not.toHaveBeenCalled();
      expect(deleteNotification).not.toHaveBeenCalled();
    });

    it('does nothing for non-string id', async () => {
      await callHandler('github:dismiss-notification', 42);
      expect(markNotificationRead).not.toHaveBeenCalled();
      expect(deleteNotification).not.toHaveBeenCalled();
    });

    it('calls markNotificationRead (not delete) when authenticated', async () => {
      setAccess({ token: 'tok', login: 'user' });
      await callHandler('github:dismiss-notification', 'notif-123');

      // Must use PATCH (markNotificationRead), never DELETE
      expect(markNotificationRead).toHaveBeenCalledWith('tok', 'notif-123');
    });

    it('deletes the notification from DB', async () => {
      setAccess({ token: 'tok', login: 'user' });
      await callHandler('github:dismiss-notification', 'notif-123');
      expect(deleteNotification).toHaveBeenCalledWith(db, 'notif-123');
    });

    it('still deletes the local notification when markNotificationRead fails', async () => {
      setAccess({ token: 'tok', login: 'user' });
      vi.mocked(markNotificationRead).mockRejectedValueOnce(new Error('network error'));

      await callHandler('github:dismiss-notification', 'notif-456');

      // Local deletion should still happen even if remote call fails
      expect(deleteNotification).toHaveBeenCalledWith(db, 'notif-456');
    });

    it('deletes the local notification even when not authenticated', async () => {
      setAccess(null);
      await callHandler('github:dismiss-notification', 'notif-789');

      expect(markNotificationRead).not.toHaveBeenCalled();
      expect(deleteNotification).toHaveBeenCalledWith(db, 'notif-789');
    });
  });

  // ── github:list-auto-dismiss-log ──────────────────────────────────────────

  describe('github:list-auto-dismiss-log', () => {
    it('returns empty array on a fresh DB', () => {
      const result = callHandler('github:list-auto-dismiss-log');
      expect(result).toEqual([]);
    });

    it('returns logged entries after they have been stored', () => {
      db.run(
        `INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason, repo_full_name, subject_title, subject_type)
         VALUES ('n1', datetime('now'), 'test_reason', 'owner/repo', 'Some PR', 'PullRequest')`,
      );
      const result = (callHandler('github:list-auto-dismiss-log')) as Record<string, unknown>[];
      expect(result).toHaveLength(1);
      expect(result[0].notification_id).toBe('n1');
      expect(result[0].reason).toBe('test_reason');
    });

    it('respects the limit parameter', () => {
      for (let i = 0; i < 5; i++) {
        db.run(
          `INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason)
           VALUES ('notif-${i}', datetime('now', '-${i} minutes'), 'reason')`,
        );
      }
      const result = (callHandler('github:list-auto-dismiss-log', 3)) as unknown[];
      expect(result).toHaveLength(3);
    });

    it('uses default limit of 200 for invalid limit param', () => {
      const result = callHandler('github:list-auto-dismiss-log', -1);
      expect(Array.isArray(result)).toBe(true);
    });
  });

  // ── github:auto-dismiss-stats ─────────────────────────────────────────────

  describe('github:auto-dismiss-stats', () => {
    it('returns daily, weekly and monthly keys on a fresh DB', () => {
      const result = callHandler('github:auto-dismiss-stats') as Record<string, unknown>;
      expect(Array.isArray(result.daily)).toBe(true);
      expect(Array.isArray(result.weekly)).toBe(true);
      expect(Array.isArray(result.monthly)).toBe(true);
      expect(result.today).toBe(0);
      expect(result.thisWeek).toBe(0);
    });

    it('aggregates entries by day, week and month after log insertion', () => {
      db.run(
        `INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason)
         VALUES ('n1', datetime('now'), 'r1'), ('n2', datetime('now'), 'r2')`,
      );
      const result = callHandler('github:auto-dismiss-stats') as Record<string, unknown>;
      const daily = result.daily as { count: number }[];
      const weekly = result.weekly as { count: number }[];
      expect(daily.reduce((sum, r) => sum + r.count, 0)).toBe(2);
      expect(weekly.reduce((sum, r) => sum + r.count, 0)).toBe(2);
      expect(result.today).toBe(2);
      expect(result.thisWeek).toBe(2);
    });

    it('breaks today down by reason, largest first, and leaves out older days', () => {
      db.run(
        `INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason)
         VALUES ('n1', datetime('now'), 'closed_pr_merged_me'),
                ('n2', datetime('now'), 'closed_pr_dependabot'),
                ('n3', datetime('now'), 'closed_pr_dependabot'),
                ('n4', datetime('now', '-3 days'), 'closed_issue_me')`,
      );
      const result = callHandler('github:auto-dismiss-stats') as Record<string, unknown>;
      expect(result.today).toBe(3);
      expect(result.todayByReason).toEqual([
        { reason: 'closed_pr_dependabot', count: 2 },
        { reason: 'closed_pr_merged_me', count: 1 },
      ]);
    });

    it('includes days that were rolled up into daily counts', () => {
      db.run("INSERT INTO auto_dismiss_daily (day, reason, count) VALUES (date('now', '-200 days'), 'r1', 40)");
      db.run("INSERT INTO auto_dismiss_log (notification_id, dismissed_at, reason) VALUES ('n1', datetime('now'), 'r1')");
      const result = callHandler('github:auto-dismiss-stats') as Record<string, { count: number }[]>;
      for (const key of ['daily', 'weekly', 'monthly']) {
        expect(result[key].map((r) => r.count)).toEqual([1, 40]);
      }
    });

    it('returns an empty breakdown on a fresh DB', () => {
      const result = callHandler('github:auto-dismiss-stats') as Record<string, unknown>;
      expect(result.todayByReason).toEqual([]);
    });
  });

  // ── runAutoDismissSweep — issue closed via collaborated PR ────────────────
  describe('runAutoDismissSweep — issue closed via collaborated PR', () => {
    const issueUrl = 'https://api.github.com/repos/o/r/issues/1';
    const prUrl = 'https://api.github.com/repos/o/r/pulls/9';
    const issueNotif = {
      id: 'n1',
      repo_full_name: 'o/r',
      subject_type: 'Issue',
      subject_title: 'Some bug',
      subject_url: issueUrl,
    };

    function stubFetch(opts: { commitAuthors: string[] }): void {
      vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
        const url = String(input);
        const json = (body: unknown) => ({ ok: true, json: async () => body }) as Response;
        if (url === issueUrl) return json({ state: 'closed' });
        if (url === `${issueUrl}/events`) {
          return json([{ event: 'closed', actor: { login: 'teammate' }, commit_id: null }]);
        }
        if (url.startsWith(`${issueUrl}/timeline`)) {
          return json([{
            event: 'cross-referenced',
            source: { issue: { pull_request: { url: prUrl, merged_at: '2026-08-01T00:00:00Z' } } },
          }]);
        }
        if (url === prUrl) {
          return json({ merged: true, user: { login: 'teammate' }, merged_by: { login: 'teammate' } });
        }
        if (url.startsWith(`${prUrl}/commits`)) {
          return json(opts.commitAuthors.map((login) => ({ author: { login }, committer: { login: 'web-flow' } })));
        }
        return { ok: false, status: 404, json: async () => ({}) } as Response;
      }));
    }

    it('dismisses the notification when the user committed on the merged PR that closed the issue', async () => {
      setAccess({ token: 'token', login: 'rajbos' });
      vi.mocked(listIssueNotifications).mockReturnValue([issueNotif] as unknown as ReturnType<typeof listIssueNotifications>);
      stubFetch({ commitAuthors: ['teammate', 'rajbos'] });

      const { runAutoDismissSweep } = await import('../../src/plugins/notifications/handler');
      const result = await runAutoDismissSweep(db, () => null);

      expect(result.result?.total).toBe(1);
      expect(vi.mocked(deleteNotification)).toHaveBeenCalledWith(db, 'n1');
      const logged = db.exec(`SELECT reason FROM auto_dismiss_log WHERE notification_id = 'n1'`);
      expect(logged[0]?.values[0]?.[0]).toBe('closed_issue_collab_pr');
    });

    it('keeps the notification when the user did not collaborate on the closing PR', async () => {
      setAccess({ token: 'token', login: 'rajbos' });
      vi.mocked(listIssueNotifications).mockReturnValue([issueNotif] as unknown as ReturnType<typeof listIssueNotifications>);
      stubFetch({ commitAuthors: ['teammate', 'other-dev'] });

      const { runAutoDismissSweep } = await import('../../src/plugins/notifications/handler');
      const result = await runAutoDismissSweep(db, () => null);

      expect(result.result?.total).toBe(0);
      expect(vi.mocked(deleteNotification)).not.toHaveBeenCalled();
    });
  });
});
