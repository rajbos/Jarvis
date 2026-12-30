// ── Active agent sessions collector ───────────────────────────────────────────
// Merges every session source (local Copilot CLI/app, local Claude Code,
// Copilot cloud agent tasks), links each session to its pull request and
// evaluates that PR's readiness for human review.

import type {
  ActiveAgentSession,
  ActiveSessionEntry,
  ActiveSessionSourceStatus,
  ActiveSessionsSnapshot,
  AgentActivity,
  PrReadiness,
  ReadinessStage,
} from '../plugins/types';
import { resolveGitContext } from './git-context';
import {
  discoverClaudeLocalSessions,
  discoverCopilotLocalSessions,
  type LocalSessionDiscoveryOptions,
} from './local-agent-sessions';
import { discoverMistralVibeLocalSessions } from './mistral-vibe-sessions';
import type { AoeDiscovery } from './aoe-sessions';
import { attachLocalSessionUsage, type AnalyzeSessionFile } from './local-session-usage';
import {
  cloudStateToActivity,
  fetchCopilotTaskSessions,
  fetchRepoFullNameById,
  type CloudTaskSession,
  isTaskRelevant,
  listCopilotAgentTasks,
  type CloudAgentTask,
} from './copilot-agent-tasks';
import { evaluatePrReadiness, fetchPullRequests, prLookupKey, type PrLookup, type PrLookupResult, type RawPullRequest } from './pr-readiness';
import { fetchNewComments } from './pr-comments';
import { logger } from './logger';
import { PhaseTimer } from './phase-timer';

/** A token for a repo and the account it belongs to. */
export interface RepoAccess {
  token: string;
  /** Account id, shown next to the PR so it is clear which account checked it. */
  account: string;
  /**
   * Other credentials to retry a failed lookup with — e.g. the GitHub CLI's
   * token, which can be SSO-authorized for an org the Jarvis sign-in or PAT is
   * not. Only called when a lookup with `token` fails.
   */
  fallbacks?: () => Promise<RepoAccess[]>;
}

export interface CollectActiveSessionsOptions extends LocalSessionDiscoveryOptions {
  /** Primary account's token, for the Copilot cloud agent tasks; without it cloud tasks are skipped. */
  accessToken: string | null;
  /** Account id behind `accessToken`. */
  accessAccount?: string | null;
  /**
   * Token for a repo's PR lookups — each repo uses the account assigned to it
   * (see github-repo-access.ts). Defaults to `accessToken` for every repo.
   */
  accessForRepo?: (repoFullName: string) => Promise<RepoAccess | null>;
  /** How long a finished cloud task with a PR stays listed. */
  cloudFinishedWindowMs?: number;
  /** Max per-task detail calls per refresh; keeps the sweep inside the rate limit. */
  cloudSessionDetailLimit?: number;
  /** Parser for local session usage; defaults to the ai-engineering-fluency package, null disables it. */
  analyzeSessionFile?: AnalyzeSessionFile | null;
  /** How often to re-list every agent task; in between only changed tasks are fetched. */
  cloudFullListIntervalMs?: number;
  /** Idle cloud tasks without a branch/PR older than this are marked stale. */
  cloudStaleAfterMs?: number;
  /** Reads the Agent of Empires sessions; without it that source is skipped. */
  discoverAoe?: (() => Promise<AoeDiscovery>) | null;
}

/** Branches that never carry an agent's PR — skip the lookup to save API calls. */
const DEFAULT_BRANCHES = new Set(['main', 'master', 'develop', 'trunk']);

export function describeAgentActivity(activity: AgentActivity): ReadinessStage {
  switch (activity) {
    case 'working': return { light: 'amber', label: 'Working', detail: 'The agent is actively working.', blocking: false };
    case 'queued': return { light: 'amber', label: 'Queued', detail: 'The agent task is queued and has not started yet.', blocking: false };
    case 'waiting_for_user': return { light: 'amber', label: 'Needs input', detail: 'The agent is waiting for your input or approval.', blocking: false };
    case 'idle': return { light: 'green', label: 'Idle', detail: 'The agent finished its turn and is idle.', blocking: false };
    case 'completed': return { light: 'green', label: 'Done', detail: 'The agent task completed.', blocking: false };
    case 'failed': return { light: 'red', label: 'Failed', detail: 'The agent task failed, timed out or was cancelled.', blocking: false };
    default: return { light: 'grey', label: 'Unknown', detail: 'Could not determine what the agent is doing.', blocking: false };
  }
}

const OFFLINE_STAGE: ReadinessStage = {
  light: 'grey',
  label: 'Not connected',
  detail: 'The machine this agent runs on did not answer: it is off or the VPN is down. This is the last known session.',
  blocking: false,
};

function verdictFor(pr: PrReadiness | null): Pick<ActiveSessionEntry, 'verdict' | 'verdictLabel'> {
  if (!pr) return { verdict: 'no_pr', verdictLabel: 'No PR yet' };
  if (pr.state === 'MERGED') return { verdict: 'merged', verdictLabel: 'Merged' };
  if (pr.state !== 'OPEN') return { verdict: 'closed', verdictLabel: 'Closed' };
  if (pr.ready) return { verdict: 'ready', verdictLabel: pr.isDraft ? 'Ready for review (draft)' : 'Ready for review' };
  const parts = pr.waitingOn.map((w) => (w === 'checks' ? 'checks' : 'Copilot review'));
  return { verdict: 'waiting', verdictLabel: `Waiting on ${parts.join(' + ')}` };
}

const VERDICT_ORDER: Record<ActiveSessionEntry['verdict'], number> = { ready: 0, waiting: 1, no_pr: 2, stale: 3, merged: 4, closed: 5 };

const DEFAULT_CLOUD_STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * A cloud task that sat idle (or finished) without ever producing a branch or
 * PR, and has not changed for a while, has nothing left to track — typically
 * a chat-style Copilot session that was never closed.
 */
function staleDescription(session: ActiveAgentSession, hasPrLookup: boolean, now: number, staleAfterMs: number): string | null {
  if (session.origin !== 'cloud' || hasPrLookup || session.branch) return null;
  if (session.activity !== 'idle' && session.activity !== 'completed') return null;
  const updated = session.updatedAt ? Date.parse(session.updatedAt) : NaN;
  if (!Number.isFinite(updated) || now - updated < staleAfterMs) return null;
  const days = Math.floor((now - updated) / (24 * 60 * 60 * 1000));
  return `Stale · no PR, idle ${days}d`;
}

function sortEntries(entries: ActiveSessionEntry[]): ActiveSessionEntry[] {
  return entries.sort((a, b) => {
    const byVerdict = VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict];
    if (byVerdict !== 0) return byVerdict;
    return (Date.parse(b.session.updatedAt ?? '') || 0) - (Date.parse(a.session.updatedAt ?? '') || 0);
  });
}

function cloudTaskToSession(task: CloudAgentTask): ActiveAgentSession {
  return {
    key: `cloud:copilot:${task.id}`,
    provider: 'copilot',
    origin: 'cloud',
    client: 'Copilot cloud agent',
    sessionId: task.id,
    title: task.name,
    cwd: null,
    repoFullName: null,
    branch: task.headRef,
    activity: cloudStateToActivity(task.state),
    startedAt: task.createdAt,
    updatedAt: task.updatedAt,
    cloudTaskId: task.id,
    pid: null,
  };
}

// ── Agent tasks cache ─────────────────────────────────────────────────────────
// The agent tasks API has a 60 requests/hour budget and the sweep runs every
// few minutes. A full paged listing runs every `cloudFullListIntervalMs`; the
// sweeps in between fetch only tasks updated since the previous fetch and
// merge them in. Task details are re-fetched only when a task changes.

const DEFAULT_FULL_LIST_INTERVAL_MS = 15 * 60 * 1000;
/** Overlap for incremental fetches, so clock skew can't drop an update. */
const INCREMENTAL_OVERLAP_MS = 5 * 60 * 1000;

interface CloudTaskCache {
  token: string;
  tasks: Map<string, CloudAgentTask>;
  fullListedAt: number;
  fetchedAt: number;
  details: Map<string, { updatedAt: string | null; sessions: CloudTaskSession[] }>;
}

let cloudCache: CloudTaskCache | null = null;

/** Exposed for tests. */
export function resetCloudTaskCache(): void {
  cloudCache = null;
  repoNameCache.clear();
}

/** Repository id → `owner/repo` for cloud tasks; ids are stable, so names are fetched once (renames show after a restart). */
const repoNameCache = new Map<number, string>();

async function listCloudTasks(
  token: string,
  now: number,
  fullListIntervalMs: number,
): Promise<{ ok: true; tasks: CloudAgentTask[] } | { ok: false; error: string }> {
  const cache = cloudCache?.token === token ? cloudCache : null;
  if (cache && now - cache.fullListedAt < fullListIntervalMs) {
    const since = new Date(cache.fetchedAt - INCREMENTAL_OVERLAP_MS).toISOString();
    const listed = await listCopilotAgentTasks(token, { since });
    if (!listed.ok) return { ok: false, error: listed.error };
    for (const task of listed.tasks) cache.tasks.set(task.id, task);
    cache.fetchedAt = now;
    return { ok: true, tasks: [...cache.tasks.values()] };
  }

  const listed = await listCopilotAgentTasks(token);
  if (!listed.ok) return { ok: false, error: listed.error };
  cloudCache = {
    token,
    tasks: new Map(listed.tasks.map((t) => [t.id, t])),
    fullListedAt: now,
    fetchedAt: now,
    details: cache?.details ?? new Map(),
  };
  return { ok: true, tasks: listed.tasks };
}

interface PendingLink {
  session: ActiveAgentSession;
  /** Lookups to try in order; the first that finds a PR wins. */
  lookups: PrLookup[];
  /** Label to show when there is nothing to look up. */
  noLookupLabel?: string;
}

function noLookupLabel(git: ReturnType<typeof resolveGitContext>): string {
  if (!git) return 'Not a git repo';
  if (!git.repoFullName) return 'No GitHub remote';
  if (!git.branch) return 'No PR (detached HEAD)';
  if (DEFAULT_BRANCHES.has(git.branch)) return `No PR (on ${git.branch})`;
  return 'No PR yet';
}

/**
 * Resolve PR lookups, each with the token of the account serving its repo
 * (cloud task node ids use the cloud token). One batched fetch per account.
 */
async function fetchWithAccounts(
  lookups: PrLookup[],
  cloud: RepoAccess | null,
  accessForRepo: (repoFullName: string) => Promise<RepoAccess | null>,
  timer: PhaseTimer,
): Promise<{ results: Map<string, PrLookupResult>; accountOf: Map<string, string>; tokenOf: Map<string, string> }> {
  const byRepo = new Map<string, Promise<RepoAccess | null>>();
  const groups = new Map<string, { access: RepoAccess; lookups: PrLookup[] }>();
  const accountOf = new Map<string, string>();
  const tokenOf = new Map<string, string>();
  for (const lookup of lookups) {
    let access: RepoAccess | null;
    if (lookup.kind === 'node') {
      access = cloud;
    } else {
      const repo = lookup.repoFullName.toLowerCase();
      if (!byRepo.has(repo)) byRepo.set(repo, timer.time(`access:${repo}`, () => accessForRepo(lookup.repoFullName)).catch(() => null));
      access = await byRepo.get(repo)!;
    }
    if (!access) continue;
    accountOf.set(prLookupKey(lookup), access.account);
    tokenOf.set(prLookupKey(lookup), access.token);
    const group = groups.get(access.token) ?? { access, lookups: [] };
    group.lookups.push(lookup);
    groups.set(access.token, group);
  }
  const results = new Map<string, PrLookupResult>();
  for (const { access, lookups: batch } of groups.values()) {
    const prs = await timer.time(`prs:${access.account || 'cloud'}`, () => fetchPullRequests(access.token, batch));
    for (const [key, result] of prs) results.set(key, result);

    // Retry what this token could not see with the fallback credentials, in order.
    let failed = batch.filter((l) => results.get(prLookupKey(l))?.ok === false);
    if (failed.length === 0 || !access.fallbacks) continue;
    const fallbacks = await access.fallbacks().catch(() => [] as RepoAccess[]);
    for (const fallback of fallbacks) {
      if (failed.length === 0) break;
      if (fallback.token === access.token) continue;
      const retried = await timer.time(`prs:${fallback.account}`, () => fetchPullRequests(fallback.token, failed));
      failed = failed.filter((lookup) => {
        const key = prLookupKey(lookup);
        const result = retried.get(key);
        if (!result?.ok) return true;
        results.set(key, result);
        accountOf.set(key, fallback.account);
        tokenOf.set(key, fallback.token);
        return false;
      });
    }
  }
  return { results, accountOf, tokenOf };
}

/** Marks the PRs that got review comments after their last push. Without an answer from GitHub they stay unmarked. */
async function addNewComments(prs: Array<{ id: string; token: string; pr: PrReadiness }>, timer: PhaseTimer): Promise<void> {
  for (const token of new Set(prs.map((p) => p.token))) {
    const mine = prs.filter((p) => p.token === token);
    try {
      const found = await timer.time('prComments', () => fetchNewComments(token, mine.map((p) => p.id)));
      for (const { id, pr } of mine) {
        const comments = found.get(id);
        if (comments) pr.newComments = comments;
      }
    } catch (err) {
      logger.warn('[ActiveSessions] could not read review comments:', err instanceof Error ? err.message : String(err));
    }
  }
}

/**
 * A local session started on a branch whose PR was already merged or closed is
 * new work that merely sits on an old branch — that PR is not this session's,
 * so it must not mark the session as merged (and hide it). Only applies to
 * PRs matched by branch name; a PR the session reported itself is always its own.
 */
function finishedBeforeSession(pr: RawPullRequest, session: ActiveAgentSession): boolean {
  if (session.origin === 'cloud' || pr.state === 'OPEN' || !pr.closedAt || !session.startedAt) return false;
  const closedAt = Date.parse(pr.closedAt);
  const startedAt = Date.parse(session.startedAt);
  return Number.isFinite(closedAt) && Number.isFinite(startedAt) && startedAt > closedAt;
}

export async function collectActiveSessions(options: CollectActiveSessionsOptions): Promise<ActiveSessionsSnapshot> {
  const now = options.now?.() ?? Date.now();
  const token = options.accessToken;
  const timer = options.timer ?? new PhaseTimer();

  const sources: ActiveSessionsSnapshot['sources'] = {
    copilotLocal: { ok: true, count: 0 },
    claudeLocal: { ok: true, count: 0 },
    mistralVibeLocal: { ok: true, count: 0 },
    copilotCloud: { ok: true, count: 0 },
    aoe: { ok: true, count: 0, skipped: true },
  };
  const fail = (err: unknown): ActiveSessionSourceStatus => ({ ok: false, count: 0, error: err instanceof Error ? err.message : String(err) });

  // ── Local sessions ──────────────────────────────────────────────────────────
  let mirroredTasks = new Map<string, string>();
  const localSessions: ActiveAgentSession[] = [];
  const discovery = { ...options, timer };
  const [copilotResult, claudeResult, vibeResult] = await Promise.allSettled([
    timer.time('copilotLocal', async () => discoverCopilotLocalSessions(discovery)),
    timer.time('claudeLocal', async () => discoverClaudeLocalSessions(discovery)),
    timer.time('mistralVibeLocal', async () => discoverMistralVibeLocalSessions(discovery)),
  ]);
  if (vibeResult.status === 'fulfilled') {
    localSessions.push(...vibeResult.value);
    sources.mistralVibeLocal = { ok: true, count: vibeResult.value.length };
  } else {
    sources.mistralVibeLocal = fail(vibeResult.reason);
  }
  if (copilotResult.status === 'fulfilled') {
    mirroredTasks = copilotResult.value.mirroredTasks;
    localSessions.push(...copilotResult.value.sessions);
    sources.copilotLocal = { ok: true, count: copilotResult.value.sessions.length };
  } else {
    sources.copilotLocal = fail(copilotResult.reason);
  }
  if (claudeResult.status === 'fulfilled') {
    localSessions.push(...claudeResult.value);
    sources.claudeLocal = { ok: true, count: claudeResult.value.length };
  } else {
    sources.claudeLocal = fail(claudeResult.reason);
  }
  await timer.time('usage', () => attachLocalSessionUsage(localSessions, options.analyzeSessionFile));

  const links: PendingLink[] = [];
  for (const session of localSessions) {
    const cwd = session.cwd;
    const git = cwd ? timer.sync('git', () => resolveGitContext(cwd)) : null;
    session.repoFullName = git?.repoFullName ?? null;
    session.branch = git?.branch ?? null;
    session.branchPushed = git?.branchPushed ?? null;
    const lookups: PrLookup[] = [];
    // A PR the agent reported itself is the most reliable link.
    if (session.linkedPr) {
      lookups.push({ kind: 'number', repoFullName: session.linkedPr.repoFullName, number: session.linkedPr.number });
    }
    // Match on the local branch name: a worktree created from origin/main tracks
    // `main` as its upstream, and stacked branches track their parent branch.
    const branch = git?.branch ?? null;
    if (git && branch && !DEFAULT_BRANCHES.has(branch)) {
      const pushOwner = git.repoFullName?.split('/')[0];
      for (const repo of git.repoCandidates) {
        const isPushRepo = repo === git.repoFullName;
        lookups.push({ kind: 'branch', repoFullName: repo, branch, headOwner: isPushRepo ? undefined : pushOwner });
      }
    }
    links.push({ session, lookups, noLookupLabel: noLookupLabel(git) });
  }

  // ── Agent of Empires sessions ───────────────────────────────────────────────
  // Their folders are on another machine, which reports the repository and branch itself.
  if (options.discoverAoe) {
    const discover = options.discoverAoe;
    try {
      const found = await timer.time('aoe', discover);
      sources.aoe = found.status;
      for (const session of found.sessions) {
        const { repoFullName, branch, linkedPr } = session;
        const lookups: PrLookup[] = [];
        if (linkedPr) lookups.push({ kind: 'number', repoFullName: linkedPr.repoFullName, number: linkedPr.number });
        if (repoFullName && branch && !DEFAULT_BRANCHES.has(branch)) lookups.push({ kind: 'branch', repoFullName, branch });
        links.push({ session, lookups });
      }
    } catch (err) {
      sources.aoe = fail(err);
    }
  }

  // ── Cloud sessions ──────────────────────────────────────────────────────────
  if (!token) {
    sources.copilotCloud = { ok: true, count: 0, skipped: true, error: 'Not signed in to GitHub' };
  } else {
    const listed = await timer.time('cloudList', () => listCloudTasks(token, now, options.cloudFullListIntervalMs ?? DEFAULT_FULL_LIST_INTERVAL_MS));
    if (!listed.ok) {
      sources.copilotCloud = { ok: false, count: 0, error: listed.error };
    } else {
      // Tasks mirrored from a local session that is still running are already
      // listed as local rows. Mirrored sessions whose process is gone stay
      // visible (GitHub still lists them and they can be resumed there).
      const liveTaskIds = new Set(localSessions.flatMap((s) => (s.cloudTaskId ? [s.cloudTaskId] : [])));
      const tasks = listed.tasks.filter(
        (t) => !liveTaskIds.has(t.id) && isTaskRelevant(t, now, options.cloudFinishedWindowMs),
      );
      sources.copilotCloud = { ok: true, count: tasks.length };

      // ── Per-task cloud sessions (model + credits) ──
      // One detail call per task that changed since its last fetch, most
      // recently updated first, capped to keep the sweep inside the API rate
      // limit. Failures degrade to no sessions and are retried next sweep.
      const details = cloudCache?.details ?? new Map<string, { updatedAt: string | null; sessions: CloudTaskSession[] }>();
      const detailLimit = options.cloudSessionDetailLimit ?? 20;
      const stale = tasks
        .filter((t) => !mirroredTasks.has(t.id) && details.get(t.id)?.updatedAt !== t.updatedAt)
        .sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));
      const detailResults = await timer.time('cloudDetails', () => Promise.all(
        stale.slice(0, detailLimit).map(async (task) => ({
          task,
          result: await fetchCopilotTaskSessions(token, task.id),
        })),
      ));
      for (const { task, result } of detailResults) {
        if (result.ok) details.set(task.id, { updatedAt: task.updatedAt, sessions: result.sessions });
      }

      const repoNames = new Map<number, string | null>();
      for (const task of tasks) {
        const session = cloudTaskToSession(task);
        const mirroredClient = mirroredTasks.get(task.id);
        if (mirroredClient) session.client = `${mirroredClient} (idle)`;
        const cloudSessions = details.get(task.id)?.sessions;
        if (cloudSessions && cloudSessions.length > 0) session.cloudSessions = cloudSessions;
        const lookups: PrLookup[] = task.pullRequestNodeIds.map((nodeId) => ({ kind: 'node', nodeId }));
        if (task.repositoryId !== null) {
          if (!repoNames.has(task.repositoryId)) {
            const repositoryId = task.repositoryId;
            let name = repoNameCache.get(repositoryId) ?? null;
            if (!name) {
              name = await timer.time('cloudRepoNames', () => fetchRepoFullNameById(token, repositoryId));
              if (name) repoNameCache.set(repositoryId, name);
            }
            repoNames.set(repositoryId, name);
          }
          session.repoFullName = repoNames.get(task.repositoryId) ?? null;
          if (lookups.length === 0 && session.repoFullName && task.headRef) {
            lookups.push({ kind: 'branch', repoFullName: session.repoFullName, branch: task.headRef });
          }
        }
        links.push({ session, lookups });
      }
    }
  }

  // ── PR linking + readiness ──────────────────────────────────────────────────
  const cloudAccess: RepoAccess | null = token ? { token, account: options.accessAccount ?? '' } : null;
  const { results, accountOf, tokenOf } = await fetchWithAccounts(
    links.flatMap((l) => l.lookups),
    cloudAccess,
    options.accessForRepo ?? (async () => cloudAccess),
    timer,
  );
  const checkedAt = new Date(now).toISOString();

  const entries: ActiveSessionEntry[] = [];
  const openPrs: Array<{ id: string; token: string; pr: PrReadiness }> = [];
  let hiddenCloud = 0;
  for (const { session, lookups, noLookupLabel: emptyLabel } of links) {
    let pr: PrReadiness | null = null;
    let prError: string | null = null;
    let prAccount: string | null = null;
    let checked = false;
    for (const lookup of lookups) {
      const key = prLookupKey(lookup);
      const result = results.get(key);
      if (!result) continue;
      checked = true;
      prAccount ??= accountOf.get(key) || null;
      if (!result.ok) {
        const account = accountOf.get(key);
        prError = account ? `${result.error} (checked as @${account})` : result.error;
        continue;
      }
      if (result.pr) {
        const found = result.pr;
        if (lookup.kind === 'branch' && finishedBeforeSession(found, session)) continue;
        pr = timer.sync('readiness', () => evaluatePrReadiness(found, checkedAt));
        prAccount = accountOf.get(key) || null;
        prError = null;
        const prToken = tokenOf.get(key);
        if (pr.state === 'OPEN' && found.id && prToken) openPrs.push({ id: found.id, token: prToken, pr });
        break;
      }
    }
    if (pr) {
      session.repoFullName = pr.repoFullName;
      session.branch = session.branch ?? pr.headRef;
    }

    // A finished cloud task whose PR was closed unmerged isn't active any more.
    // Merged ones stay in the snapshot; the panel hides them unless asked.
    if (session.origin === 'cloud' && pr && pr.state !== 'OPEN' && pr.state !== 'MERGED' && (session.activity === 'completed' || session.activity === 'failed')) {
      hiddenCloud++;
      continue;
    }

    const stale = pr ? null : staleDescription(session, lookups.length > 0, now, options.cloudStaleAfterMs ?? DEFAULT_CLOUD_STALE_AFTER_MS);
    entries.push({
      session,
      agent: session.offline ? OFFLINE_STAGE : describeAgentActivity(session.activity),
      pr,
      prError,
      prAccount,
      ...(stale
        ? { verdict: 'stale' as const, verdictLabel: stale }
        : lookups.length > 0 && !checked
          ? { verdict: 'no_pr' as const, verdictLabel: 'Add a GitHub account to check PR' }
          : lookups.length === 0 && emptyLabel
            ? { verdict: 'no_pr' as const, verdictLabel: emptyLabel }
            : verdictFor(pr)),
    });
  }

  await addNewComments(openPrs, timer);

  // Report what is actually listed, so the source counts match the rows.
  if (sources.copilotCloud.ok && !sources.copilotCloud.skipped) {
    sources.copilotCloud = {
      ok: true,
      count: entries.filter((e) => e.session.origin === 'cloud').length,
      ...(hiddenCloud > 0 ? { hidden: hiddenCloud } : {}),
    };
  }

  sortEntries(entries);
  return {
    entries,
    sources,
    readyCount: entries.filter((e) => e.verdict === 'ready').length,
    refreshedAt: checkedAt,
  };
}
