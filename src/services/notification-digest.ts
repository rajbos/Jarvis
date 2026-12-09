// ── Notification digest ───────────────────────────────────────────────────────
// Groups the cached unread GitHub notifications by repo (and actor/reason) and,
// for every PullRequest notification, joins the PR's check status as a traffic
// light — the same classification the PR-readiness sweep uses:
//   green  — all checks finished, every conclusion success / neutral / skipped
//   red    — any check failed (failure, cancelled, timed_out, …)
//   pending— checks still running (or none reported yet)
//
// Check status is sourced from the cached workflow runs first (github_workflow_runs,
// matched via the pr_readiness head sha) and only fetched from GitHub when the
// cache has nothing, via githubRequest() with purpose 'notifications-digest:pr-checks'.
// The per-PR fan-out rethrows GitHubRateLimitError so the loop stops instead of
// burning the budget on remaining PRs.
//
// The grouping/classification/assembly functions are pure and unit-tested; only
// resolvePrCheckStatuses touches the network (through injected deps).

import type { Database as SqlJsDatabase } from 'sql.js';
import { logger } from './logger';
import { GitHubRateLimitError } from './github-fetch';
import { githubRequest } from './github-api';
import { currentApiBase, runWithHost } from './github-host';
import { PASSING_CONCLUSIONS } from './pr-readiness';
import type { StoredNotification } from '../plugins/types';

// ── Check classification (pure) ───────────────────────────────────────────────

export type CheckLight = 'green' | 'red' | 'pending';

/** One check run / workflow run / status context, normalised. */
export interface CheckEntry {
  name: string;
  status: string | null;
  conclusion: string | null;
}

export interface CheckClassification {
  light: CheckLight;
  total: number;
  passed: number;
  failed: number;
  pending: number;
  failedNames: string[];
  label: string;
  detail: string;
}

/**
 * Classify a set of checks into a traffic light. Mirrors the pr-readiness
 * rules: a finished check passes on success/neutral/skipped, fails on anything
 * else (failure, cancelled, timed_out, action_required, …); unfinished checks
 * are pending; no checks at all is pending ("waiting for checks").
 */
export function classifyChecks(entries: CheckEntry[]): CheckClassification {
  let passed = 0;
  let failed = 0;
  let pending = 0;
  const failedNames: string[] = [];
  for (const e of entries) {
    const status = (e.status ?? '').toLowerCase();
    const conclusion = (e.conclusion ?? '').toLowerCase();
    const finished = status === 'completed';
    if (!finished) {
      pending++;
      continue;
    }
    if (conclusion && PASSING_CONCLUSIONS.has(conclusion.toUpperCase())) {
      passed++;
    } else {
      failed++;
      failedNames.push(e.name || 'check');
    }
  }
  const total = entries.length;
  let light: CheckLight;
  let label: string;
  let detail: string;
  if (failed > 0) {
    light = 'red';
    label = `${failed} failed`;
    const names = failedNames.slice(0, 5).join(', ') + (failedNames.length > 5 ? ', …' : '');
    detail = `All checks finished; ${failed} failed: ${names}`;
  } else if (pending > 0 || total === 0) {
    light = 'pending';
    if (total === 0) {
      label = 'No checks yet';
      detail = 'No check runs reported for the head commit yet.';
    } else {
      label = `Running ${total - pending}/${total}`;
      detail = `Waiting on ${pending} check${pending === 1 ? '' : 's'}.`;
    }
  } else {
    light = 'green';
    label = 'Passed';
    detail = `All ${total} check${total === 1 ? '' : 's'} passed.`;
  }
  return { light, total, passed, failed, pending, failedNames, label, detail };
}

/** Classify cached workflow runs (one entry per run) the same way. */
export function classifyRuns(
  runs: Array<{ workflow_name?: string | null; status?: string | null; conclusion?: string | null }>,
): Omit<CheckClassification, never> {
  return classifyChecks(
    runs.map((r) => ({ name: r.workflow_name ?? 'workflow', status: r.status ?? null, conclusion: r.conclusion ?? null })),
  );
}

// ── Digest shapes ─────────────────────────────────────────────────────────────

export type PrCheckSource = 'cache' | 'api' | 'none';

export interface PrCheckStatus extends CheckClassification {
  source: PrCheckSource;
}

export function unknownCheckStatus(): PrCheckStatus {
  return {
    light: 'pending',
    total: 0, passed: 0, failed: 0, pending: 0, failedNames: [],
    label: 'Unknown',
    detail: 'Check status could not be determined.',
    source: 'none',
  };
}

export interface DigestPrRow {
  prKey: string;
  repoFullName: string;
  prNumber: number;
  title: string;
  subjectUrl: string | null;
  actor: string | null;
  reason: string;
  notificationIds: string[];
  updatedAt: string;
  checks: PrCheckStatus;
}

export interface DigestOtherRow {
  id: string;
  subjectType: string;
  title: string;
  subjectUrl: string | null;
  actor: string | null;
  reason: string;
  updatedAt: string;
}

export interface DigestRepoGroup {
  repoFullName: string;
  host: string | null;
  total: number;
  byType: Record<string, number>;
  byReason: Record<string, number>;
  actors: Array<{ login: string; count: number }>;
  prs: DigestPrRow[];
  others: DigestOtherRow[];
}

export interface NotificationDigest {
  generatedAt: string;
  total: number;
  repoCount: number;
  prCount: number;
  /** True when the PR check fan-out hit the rate limit and some rows are unknown. */
  rateLimited: boolean;
  sources: Record<PrCheckSource, number>;
  repos: DigestRepoGroup[];
}

// ── Pure grouping / assembly ──────────────────────────────────────────────────

const PR_SUBJECT_URL_RE = /^https:\/\/api\.(?:github\.com|[a-z0-9-]+\.ghe\.com)\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/;

/** Parse a notification subject API URL into repo + PR number. */
export function parsePrSubjectUrl(subjectUrl: string | null | undefined): { repoFullName: string; prNumber: number } | null {
  if (!subjectUrl) return null;
  const m = PR_SUBJECT_URL_RE.exec(subjectUrl);
  if (!m) return null;
  return { repoFullName: `${m[1]}/${m[2]}`, prNumber: Number(m[3]) };
}

export function prKeyFor(repoFullName: string, prNumber: number): string {
  return `${repoFullName.toLowerCase()}#${prNumber}`;
}

function bump(map: Record<string, number>, key: string | null | undefined): void {
  if (!key) return;
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * Group unread notifications by repo; inside a repo, PullRequest notifications
 * are merged per PR (by subject URL), everything else lands in `others`.
 * Pure — the check statuses are attached later by buildNotificationDigest.
 */
export function groupNotificationsForDigest(
  notifications: StoredNotification[],
): Array<Omit<DigestRepoGroup, 'prs'> & { prs: Array<Omit<DigestPrRow, 'checks'> & { checks?: PrCheckStatus }> }> {
  const byRepo = new Map<string, {
    host: string | null;
    items: StoredNotification[];
  }>();
  for (const n of notifications) {
    const entry = byRepo.get(n.repo_full_name) ?? { host: n.host ?? null, items: [] };
    entry.items.push(n);
    if (n.host) entry.host = n.host;
    byRepo.set(n.repo_full_name, entry);
  }

  const groups: Array<Omit<DigestRepoGroup, 'prs'> & { prs: Array<Omit<DigestPrRow, 'checks'> & { checks?: PrCheckStatus }> }> = [];
  for (const [repoFullName, { host, items }] of byRepo) {
    const byType: Record<string, number> = {};
    const byReason: Record<string, number> = {};
    const actorCounts = new Map<string, number>();
    for (const n of items) {
      bump(byType, n.subject_type);
      bump(byReason, n.reason);
      if (n.subject_actor_login) actorCounts.set(n.subject_actor_login, (actorCounts.get(n.subject_actor_login) ?? 0) + 1);
    }
    const prByUrl = new Map<string, StoredNotification[]>();
    const others: DigestOtherRow[] = [];
    for (const n of items) {
      if (n.subject_type === 'PullRequest' && n.subject_url) {
        const list = prByUrl.get(n.subject_url) ?? [];
        list.push(n);
        prByUrl.set(n.subject_url, list);
      } else {
        others.push({
          id: n.id,
          subjectType: n.subject_type,
          title: n.subject_title,
          subjectUrl: n.subject_url,
          actor: n.subject_actor_login,
          reason: n.reason,
          updatedAt: n.updated_at,
        });
      }
    }
    const prs = [...prByUrl.entries()].map(([subjectUrl, list]) => {
      const parsed = parsePrSubjectUrl(subjectUrl);
      const first = list[0];
      return {
        prKey: prKeyFor(parsed?.repoFullName ?? repoFullName, parsed?.prNumber ?? 0),
        repoFullName,
        prNumber: parsed?.prNumber ?? 0,
        title: first.subject_title,
        subjectUrl,
        actor: first.subject_actor_login,
        reason: first.reason,
        notificationIds: list.map((n) => n.id),
        updatedAt: list.reduce((max, n) => (n.updated_at > max ? n.updated_at : max), list[0].updated_at),
      };
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    others.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    groups.push({
      repoFullName,
      host,
      total: items.length,
      byType,
      byReason,
      actors: [...actorCounts.entries()]
        .map(([login, count]) => ({ login, count }))
        .sort((a, b) => b.count - a.count || a.login.localeCompare(b.login)),
      prs,
      others,
    });
  }
  groups.sort((a, b) => b.total - a.total || a.repoFullName.localeCompare(b.repoFullName));
  return groups;
}

/** Attach resolved check statuses and produce the final digest. Pure. */
export function buildNotificationDigest(
  notifications: StoredNotification[],
  checks: Map<string, PrCheckStatus>,
  opts: { generatedAt?: string; rateLimited?: boolean } = {},
): NotificationDigest {
  const groups = groupNotificationsForDigest(notifications);
  const sources: Record<PrCheckSource, number> = { cache: 0, api: 0, none: 0 };
  let prCount = 0;
  const repos: DigestRepoGroup[] = groups.map((g) => ({
    repoFullName: g.repoFullName,
    host: g.host,
    total: g.total,
    byType: g.byType,
    byReason: g.byReason,
    actors: g.actors,
    prs: g.prs.map((p) => {
      const status = checks.get(p.prKey) ?? unknownCheckStatus();
      sources[status.source]++;
      prCount++;
      return { ...p, checks: status };
    }),
    others: g.others,
  }));
  return {
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    total: notifications.length,
    repoCount: repos.length,
    prCount,
    rateLimited: opts.rateLimited ?? false,
    sources,
    repos,
  };
}

// ── DB reads ──────────────────────────────────────────────────────────────────

/** All unread notifications across every account, newest first per repo. */
export function listAllUnreadNotifications(db: SqlJsDatabase): StoredNotification[] {
  const stmt = db.prepare(
    `SELECT id, repo_full_name, repo_owner, subject_type, subject_title, subject_url, subject_actor_login, subject_actor_type, reason, unread, updated_at, fetched_at, host
     FROM github_notifications
     WHERE unread = 1
     ORDER BY repo_full_name, updated_at DESC`,
  );
  const rows: StoredNotification[] = [];
  try {
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as StoredNotification);
  } finally {
    stmt.free();
  }
  return rows;
}

interface CachedRunRow {
  head_sha: string | null;
  head_branch: string | null;
  workflow_name: string | null;
  status: string | null;
  conclusion: string | null;
  run_started_at: string | null;
}

/** Cached workflow runs for a repo (github_workflow_runs), newest first. */
export function cachedRunsForRepo(db: SqlJsDatabase, repoFullName: string): CachedRunRow[] {
  try {
    const stmt = db.prepare(
      `SELECT head_sha, head_branch, workflow_name, status, conclusion, run_started_at
       FROM github_workflow_runs WHERE repo_full_name = ? ORDER BY run_started_at DESC`,
    );
    stmt.bind([repoFullName]);
    const rows: CachedRunRow[] = [];
    try {
      while (stmt.step()) rows.push(stmt.getAsObject() as unknown as CachedRunRow);
    } finally {
      stmt.free();
    }
    return rows;
  } catch {
    return []; // table missing on very old databases
  }
}

/** Head sha cached by the active-sessions PR-readiness sweep, if any. */
export function cachedHeadShaForPr(db: SqlJsDatabase, repoFullName: string, prNumber: number): string | null {
  try {
    const res = db.exec('SELECT head_sha FROM pr_readiness WHERE repo_full_name = ? AND pr_number = ?', [repoFullName, prNumber]);
    const v = res[0]?.values[0]?.[0];
    return typeof v === 'string' && v.length > 0 ? v : null;
  } catch {
    return null;
  }
}

// ── PR check fan-out (cache first, GitHub only when missing) ──────────────────

export interface PrCheckTarget {
  repoFullName: string;
  prNumber: number;
  subjectUrl: string | null;
  host?: string | null;
}

export interface PrCheckDeps {
  /** Resolve the account/token to call GitHub as for a repo. */
  accessForRepo?: (repoFullName: string, host?: string) => Promise<{ token: string; host: string; id: string } | null>;
}

interface PrApiPayload {
  head?: { sha?: string | null; ref?: string | null } | null;
  html_url?: string | null;
  state?: string | null;
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * Resolve the check status of every PR in `targets` into `out` (keyed by
 * prKeyFor). Cached workflow runs win; GitHub is called only when the cache has
 * nothing for the PR's head sha. A GitHubRateLimitError is rethrown so the
 * fan-out stops instead of draining the budget on the remaining PRs.
 */
export async function resolvePrCheckStatuses(
  db: SqlJsDatabase,
  targets: PrCheckTarget[],
  out: Map<string, PrCheckStatus>,
  deps: PrCheckDeps = {},
): Promise<void> {
  const runsByRepo = new Map<string, CachedRunRow[]>();
  const runsFor = (repo: string): CachedRunRow[] => {
    if (!runsByRepo.has(repo)) runsByRepo.set(repo, cachedRunsForRepo(db, repo));
    return runsByRepo.get(repo)!;
  };
  /** Latest run per workflow on a head sha, classified from the cache. */
  const fromCache = (repo: string, sha: string): PrCheckStatus | null => {
    const latestByWorkflow = new Map<string, CachedRunRow>();
    for (const r of runsFor(repo)) {
      if (r.head_sha !== sha) continue;
      const key = r.workflow_name ?? r.head_branch ?? 'run';
      const prev = latestByWorkflow.get(key);
      if (!prev || (r.run_started_at ?? '') > (prev.run_started_at ?? '')) latestByWorkflow.set(key, r);
    }
    if (latestByWorkflow.size === 0) return null;
    const c = classifyRuns([...latestByWorkflow.values()]);
    return { ...c, source: 'cache' };
  };

  for (const pr of targets) {
    const key = prKeyFor(pr.repoFullName, pr.prNumber);
    try {
      // 1. Cache: head sha from the pr_readiness cache → workflow runs on it.
      const cachedSha = cachedHeadShaForPr(db, pr.repoFullName, pr.prNumber);
      if (cachedSha) {
        const cached = fromCache(pr.repoFullName, cachedSha);
        if (cached) {
          out.set(key, cached);
          continue;
        }
      }
      // 2. API: fetch the PR head, re-check the cache by sha, then check-runs.
      const access = deps.accessForRepo ? await deps.accessForRepo(pr.repoFullName, pr.host ?? undefined) : null;
      if (!access || !pr.subjectUrl) {
        out.set(key, unknownCheckStatus());
        continue;
      }
      await runWithHost(access.host, async () => {
        const headers = authHeaders(access.token);
        const prRes = await githubRequest(pr.subjectUrl!, { headers }, { purpose: 'notifications-digest:pr-checks' });
        if (!prRes.ok) {
          out.set(key, unknownCheckStatus());
          return;
        }
        const prData = (await prRes.json()) as PrApiPayload;
        const sha = prData.head?.sha ?? null;
        if (sha) {
          const cached = fromCache(pr.repoFullName, sha);
          if (cached) {
            out.set(key, cached);
            return;
          }
        }
        if (!sha) {
          out.set(key, unknownCheckStatus());
          return;
        }
        const [owner, repo] = pr.repoFullName.split('/');
        const checkRes = await githubRequest(
          `${currentApiBase()}/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`,
          { headers },
          { purpose: 'notifications-digest:pr-checks' },
        );
        if (!checkRes.ok) {
          out.set(key, unknownCheckStatus());
          return;
        }
        const data = (await checkRes.json()) as { check_runs?: Array<{ name?: string; status?: string; conclusion?: string | null }> };
        const entries: CheckEntry[] = (data.check_runs ?? []).map((c) => ({
          name: c.name ?? 'check',
          status: c.status ?? null,
          conclusion: c.conclusion ?? null,
        }));
        out.set(key, { ...classifyChecks(entries), source: 'api' });
      }, access.id);
    } catch (err) {
      if (err instanceof GitHubRateLimitError) {
        out.set(key, { ...unknownCheckStatus(), label: 'Rate limited', detail: 'GitHub rate limit hit while fetching PR checks.' });
        throw err; // stop the fan-out; the caller fills the rest as unknown
      }
      logger.warn('[NotificationDigest] Could not resolve checks for', key, err instanceof Error ? err.message : String(err));
      out.set(key, unknownCheckStatus());
    }
  }
}

/**
 * Compute the full digest from the cached notifications. PR check statuses come
 * from the cache first and GitHub only when missing; when the rate limit stops
 * the fan-out, the remaining PRs are marked unknown and `rateLimited` is set.
 */
export async function computeNotificationDigest(
  db: SqlJsDatabase,
  deps: PrCheckDeps = {},
): Promise<NotificationDigest> {
  const notifications = listAllUnreadNotifications(db);
  const groups = groupNotificationsForDigest(notifications);
  const targets: PrCheckTarget[] = groups.flatMap((g) =>
    g.prs.map((p) => ({
      repoFullName: g.repoFullName,
      prNumber: p.prNumber,
      subjectUrl: p.subjectUrl,
      host: g.host,
    })),
  );
  const checks = new Map<string, PrCheckStatus>();
  let rateLimited = false;
  try {
    await resolvePrCheckStatuses(db, targets, checks, deps);
  } catch (err) {
    if (err instanceof GitHubRateLimitError) {
      rateLimited = true;
      logger.warn('[NotificationDigest] Rate limited while fetching PR checks; remaining PRs marked unknown');
    } else {
      throw err;
    }
  }
  for (const t of targets) {
    const key = prKeyFor(t.repoFullName, t.prNumber);
    if (!checks.has(key)) checks.set(key, unknownCheckStatus());
  }
  return buildNotificationDigest(notifications, checks, { rateLimited });
}
