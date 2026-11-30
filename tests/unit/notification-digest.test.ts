/// <reference path="../../src/types/sql.js.d.ts" />
import { beforeEach, describe, expect, it, vi } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import { GitHubRateLimitError } from '../../src/services/github-fetch';
import {
  buildNotificationDigest,
  cachedHeadShaForPr,
  classifyChecks,
  computeNotificationDigest,
  groupNotificationsForDigest,
  parsePrSubjectUrl,
  prKeyFor,
  resolvePrCheckStatuses,
  unknownCheckStatus,
  type PrCheckStatus,
} from '../../src/services/notification-digest';
import type { StoredNotification } from '../../src/plugins/types';

// Mock the GitHub API boundary so the fan-out tests never touch the network.
const githubRequestMock = vi.fn();
vi.mock('../../src/services/github-api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-api')>();
  return { ...actual, githubRequest: (...args: unknown[]) => githubRequestMock(...args) };
});

function notif(over: Partial<StoredNotification>): StoredNotification {
  return {
    id: 'n1',
    repo_full_name: 'example-org/alpha',
    repo_owner: 'example-org',
    subject_type: 'PullRequest',
    subject_title: 'A pull request',
    subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/7',
    subject_actor_login: 'contributor-one',
    subject_actor_type: 'User',
    reason: 'review_requested',
    unread: 1,
    updated_at: '2030-01-16T10:00:00Z',
    host: 'github.com',
    ...over,
  };
}

describe('classifyChecks', () => {
  it('green when all checks finished with passing conclusions', () => {
    const c = classifyChecks([
      { name: 'build', status: 'completed', conclusion: 'success' },
      { name: 'lint', status: 'completed', conclusion: 'neutral' },
      { name: 'docs', status: 'completed', conclusion: 'skipped' },
    ]);
    expect(c.light).toBe('green');
    expect(c.passed).toBe(3);
    expect(c.label).toBe('Passed');
  });

  it('red on failure / cancelled / timed_out conclusions', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'action_required']) {
      const c = classifyChecks([
        { name: 'build', status: 'completed', conclusion: 'success' },
        { name: 'test', status: 'completed', conclusion },
      ]);
      expect(c.light).toBe('red');
      expect(c.failed).toBe(1);
      expect(c.failedNames).toEqual(['test']);
      expect(c.label).toBe('1 failed');
    }
  });

  it('pending while checks run or when there are none', () => {
    const running = classifyChecks([
      { name: 'build', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'in_progress', conclusion: null },
    ]);
    expect(running.light).toBe('pending');
    expect(running.pending).toBe(1);
    expect(running.label).toBe('Running 1/2');

    const empty = classifyChecks([]);
    expect(empty.light).toBe('pending');
    expect(empty.label).toBe('No checks yet');
  });
});

describe('parsePrSubjectUrl / prKeyFor', () => {
  it('parses github.com and GHE api urls', () => {
    expect(parsePrSubjectUrl('https://api.github.com/repos/example-org/alpha/pulls/42'))
      .toEqual({ repoFullName: 'example-org/alpha', prNumber: 42 });
    expect(parsePrSubjectUrl('https://api.acme-ghe.ghe.com/repos/example-org/alpha/pulls/3'))
      .toEqual({ repoFullName: 'example-org/alpha', prNumber: 3 });
    expect(parsePrSubjectUrl('https://api.github.com/repos/example-org/alpha/issues/9')).toBeNull();
    expect(parsePrSubjectUrl(null)).toBeNull();
  });

  it('builds case-insensitive keys', () => {
    expect(prKeyFor('Example-Org/Alpha', 7)).toBe('example-org/alpha#7');
  });
});

describe('groupNotificationsForDigest', () => {
  it('groups by repo, merges PR notifications per subject url, counts reasons/actors/types', () => {
    const notifications: StoredNotification[] = [
      notif({ id: 'a', subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/7', subject_title: 'PR seven', updated_at: '2030-01-16T10:00:00Z' }),
      notif({ id: 'b', subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/7', subject_title: 'PR seven', reason: 'mention', subject_actor_login: 'contributor-two', updated_at: '2030-01-16T11:00:00Z' }),
      notif({ id: 'c', subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/9', subject_title: 'PR nine', reason: 'subscribed', updated_at: '2030-01-15T09:00:00Z' }),
      notif({ id: 'd', subject_type: 'CheckSuite', subject_title: 'CI failed', subject_url: null, reason: 'ci_activity', subject_actor_login: null, updated_at: '2030-01-16T08:00:00Z' }),
      notif({ id: 'e', repo_full_name: 'example-org/beta', repo_owner: 'example-org', subject_type: 'Issue', subject_title: 'Bug', subject_url: 'https://api.github.com/repos/example-org/beta/issues/1', reason: 'mention', updated_at: '2030-01-16T07:00:00Z' }),
    ];
    const groups = groupNotificationsForDigest(notifications);
    expect(groups.map((g) => g.repoFullName)).toEqual(['example-org/alpha', 'example-org/beta']);
    const alpha = groups[0];
    expect(alpha.total).toBe(4);
    expect(alpha.byType).toEqual({ PullRequest: 3, CheckSuite: 1 });
    expect(alpha.byReason).toEqual({ review_requested: 1, mention: 1, subscribed: 1, ci_activity: 1 });
    expect(alpha.actors[0]).toEqual({ login: 'contributor-one', count: 2 });
    expect(alpha.prs).toHaveLength(2);
    const pr7 = alpha.prs.find((p) => p.prNumber === 7)!;
    expect(pr7.notificationIds).toEqual(['a', 'b']);
    expect(pr7.updatedAt).toBe('2030-01-16T11:00:00Z'); // newest wins
    expect(pr7.prKey).toBe('example-org/alpha#7');
    expect(alpha.others).toHaveLength(1);
    expect(alpha.others[0].subjectType).toBe('CheckSuite');
  });
});

describe('buildNotificationDigest', () => {
  it('attaches check statuses, counts sources and PRs', () => {
    const notifications = [
      notif({ id: 'a', subject_url: 'https://api.github.com/repos/example-org/alpha/pulls/7' }),
      notif({ id: 'b', repo_full_name: 'example-org/beta', repo_owner: 'example-org', subject_type: 'Issue', subject_url: 'https://api.github.com/repos/example-org/beta/issues/1' }),
    ];
    const checks = new Map<string, PrCheckStatus>([
      ['example-org/alpha#7', { ...unknownCheckStatus(), light: 'green', label: 'Passed', source: 'cache' }],
    ]);
    const digest = buildNotificationDigest(notifications, checks, { generatedAt: '2030-01-16T12:00:00Z' });
    expect(digest.total).toBe(2);
    expect(digest.repoCount).toBe(2);
    expect(digest.prCount).toBe(1);
    expect(digest.sources).toEqual({ cache: 1, api: 0, none: 0 });
    expect(digest.repos[0].prs[0].checks.light).toBe('green');
    expect(digest.generatedAt).toBe('2030-01-16T12:00:00Z');
  });
});

describe('resolvePrCheckStatuses', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    githubRequestMock.mockReset();
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  function seedCache(repo: string, pr: number, sha: string, runs: Array<{ workflow: string; status: string; conclusion: string | null; started: string }>): void {
    db.run('INSERT INTO pr_readiness (repo_full_name, pr_number, head_sha, ready, checked_at) VALUES (?, ?, ?, 1, ?)', [repo, pr, sha, '2030-01-16T10:00:00Z']);
    for (const r of runs) {
      db.run(
        `INSERT INTO github_workflow_runs (id, repo_full_name, workflow_name, head_branch, head_sha, status, conclusion, run_started_at)
         VALUES (?, ?, ?, 'main', ?, ?, ?, ?)`,
        [`run-${r.workflow}-${r.started}`, repo, r.workflow, sha, r.status, r.conclusion, r.started],
      );
    }
  }

  it('uses cached workflow runs first and never calls GitHub', async () => {
    seedCache('example-org/alpha', 7, 'sha7', [
      { workflow: 'CI', status: 'completed', conclusion: 'success', started: '2030-01-16T09:00:00Z' },
    ]);
    const out = new Map<string, PrCheckStatus>();
    const accessForRepo = vi.fn(async () => { throw new Error('must not be called on a cache hit'); });
    await resolvePrCheckStatuses(
      db,
      [{ repoFullName: 'example-org/alpha', prNumber: 7, subjectUrl: 'https://api.github.com/repos/example-org/alpha/pulls/7' }],
      out,
      { accessForRepo },
    );
    expect(accessForRepo).not.toHaveBeenCalled();
    expect(githubRequestMock).not.toHaveBeenCalled();
    const status = out.get('example-org/alpha#7')!;
    expect(status.source).toBe('cache');
    expect(status.light).toBe('green');
  });

  it('falls back to githubRequest for check runs when the cache has nothing', async () => {
    githubRequestMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ head: { sha: 'deadbeef', ref: 'feature-x' } }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          check_runs: [
            { name: 'build', status: 'completed', conclusion: 'success' },
            { name: 'test', status: 'completed', conclusion: 'failure' },
          ],
        }),
      });
    const out = new Map<string, PrCheckStatus>();
    await resolvePrCheckStatuses(
      db,
      [{ repoFullName: 'example-org/alpha', prNumber: 7, subjectUrl: 'https://api.github.com/repos/example-org/alpha/pulls/7' }],
      out,
      { accessForRepo: async () => ({ token: 't', host: 'github.com', id: 'me' }) },
    );
    expect(githubRequestMock).toHaveBeenCalledTimes(2);
    // both calls tagged with the digest purpose
    for (const call of githubRequestMock.mock.calls) {
      expect((call[2] as { purpose: string }).purpose).toBe('notifications-digest:pr-checks');
    }
    const status = out.get('example-org/alpha#7')!;
    expect(status.source).toBe('api');
    expect(status.light).toBe('red');
    expect(status.failedNames).toEqual(['test']);
  });

  it('rethrows GitHubRateLimitError and stops the fan-out', async () => {
    seedCache('example-org/alpha', 1, 'sha1', []); // no runs → cache miss → API path
    githubRequestMock.mockRejectedValueOnce(new GitHubRateLimitError('https://api.github.com/x', null, 60_000));
    const out = new Map<string, PrCheckStatus>();
    const targets = [
      { repoFullName: 'example-org/alpha', prNumber: 1, subjectUrl: 'https://api.github.com/repos/example-org/alpha/pulls/1' },
      { repoFullName: 'example-org/alpha', prNumber: 2, subjectUrl: 'https://api.github.com/repos/example-org/alpha/pulls/2' },
    ];
    await expect(
      resolvePrCheckStatuses(db, targets, out, { accessForRepo: async () => ({ token: 't', host: 'github.com', id: 'me' }) }),
    ).rejects.toBeInstanceOf(GitHubRateLimitError);
    // the loop stopped: only the first PR was attempted
    expect(githubRequestMock).toHaveBeenCalledTimes(1);
    expect(out.has('example-org/alpha#1')).toBe(true);
    expect(out.has('example-org/alpha#2')).toBe(false);
  });

  it('marks PRs unknown when no account can access the repo', async () => {
    const out = new Map<string, PrCheckStatus>();
    await resolvePrCheckStatuses(
      db,
      [{ repoFullName: 'example-org/alpha', prNumber: 7, subjectUrl: 'https://api.github.com/repos/example-org/alpha/pulls/7' }],
      out,
      { accessForRepo: async () => null },
    );
    expect(out.get('example-org/alpha#7')!.source).toBe('none');
    expect(githubRequestMock).not.toHaveBeenCalled();
  });
});

describe('computeNotificationDigest', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    githubRequestMock.mockReset();
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });

  it('builds a digest from cached notifications with cache-sourced check lights', async () => {
    db.run(
      `INSERT INTO github_notifications (id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, subject_actor_login, reason, unread, updated_at, host)
       VALUES ('n1', 'example-org/alpha', 'example-org', 'PullRequest', 'Fix the launcher', 'https://api.github.com/repos/example-org/alpha/pulls/7', 'contributor-one', 'review_requested', 1, '2030-01-16T10:00:00Z', 'github.com')`,
    );
    db.run(
      `INSERT INTO github_notifications (id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, reason, unread, updated_at, host)
       VALUES ('n2', 'example-org/alpha', 'example-org', 'Issue', 'A bug', 'https://api.github.com/repos/example-org/alpha/issues/3', 'mention', 1, '2030-01-16T09:00:00Z', 'github.com')`,
    );
    db.run('INSERT INTO pr_readiness (repo_full_name, pr_number, head_sha, ready, checked_at) VALUES (?, 7, ?, 0, ?)', ['example-org/alpha', 'sha7', '2030-01-16T10:00:00Z']);
    db.run(
      `INSERT INTO github_workflow_runs (id, repo_full_name, workflow_name, head_branch, head_sha, status, conclusion, run_started_at)
       VALUES ('r1', 'example-org/alpha', 'CI', 'main', 'sha7', 'in_progress', NULL, '2030-01-16T10:30:00Z')`,
    );

    const digest = await computeNotificationDigest(db, { accessForRepo: async () => null });
    expect(digest.total).toBe(2);
    expect(digest.repoCount).toBe(1);
    expect(digest.prCount).toBe(1);
    expect(digest.rateLimited).toBe(false);
    const pr = digest.repos[0].prs[0];
    expect(pr.prNumber).toBe(7);
    expect(pr.checks.source).toBe('cache');
    expect(pr.checks.light).toBe('pending'); // run still in_progress
    expect(digest.repos[0].others[0].subjectType).toBe('Issue');
    expect(githubRequestMock).not.toHaveBeenCalled();
  });

  it('still returns a digest with rateLimited when the fan-out hits the rate limit', async () => {
    db.run(
      `INSERT INTO github_notifications (id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, reason, unread, updated_at, host)
       VALUES ('n1', 'example-org/alpha', 'example-org', 'PullRequest', 'PR one', 'https://api.github.com/repos/example-org/alpha/pulls/1', 'review_requested', 1, '2030-01-16T10:00:00Z', 'github.com')`,
    );
    db.run(
      `INSERT INTO github_notifications (id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, reason, unread, updated_at, host)
       VALUES ('n2', 'example-org/alpha', 'example-org', 'PullRequest', 'PR two', 'https://api.github.com/repos/example-org/alpha/pulls/2', 'review_requested', 1, '2030-01-16T10:01:00Z', 'github.com')`,
    );
    githubRequestMock.mockRejectedValue(new GitHubRateLimitError('https://api.github.com/x', null, 120_000));
    const digest = await computeNotificationDigest(db, { accessForRepo: async () => ({ token: 't', host: 'github.com', id: 'me' }) });
    expect(digest.rateLimited).toBe(true);
    expect(digest.prCount).toBe(2);
    for (const repo of digest.repos) {
      for (const pr of repo.prs) {
        expect(pr.checks.source).toBe('none');
        expect(pr.checks.light).toBe('pending');
      }
    }
  });

  it('cachedHeadShaForPr tolerates a missing pr_readiness table', async () => {
    const SQL = await initSqlJs();
    const bare = new SQL.Database();
    expect(cachedHeadShaForPr(bare, 'example-org/alpha', 7)).toBeNull();
    bare.close();
  });
});
