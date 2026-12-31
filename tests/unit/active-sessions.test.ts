import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ActiveAgentSession } from '../../src/plugins/types';
import type { RawPullRequest } from '../../src/services/pr-readiness';

vi.mock('../../src/services/local-agent-sessions', () => ({
  discoverCopilotLocalSessions: vi.fn(),
  discoverClaudeLocalSessions: vi.fn(),
}));

vi.mock('../../src/services/mistral-vibe-sessions', () => ({
  discoverMistralVibeLocalSessions: vi.fn(async () => []),
}));

vi.mock('../../src/services/git-context', () => ({
  resolveGitContext: vi.fn(),
}));

vi.mock('../../src/services/copilot-agent-tasks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/copilot-agent-tasks')>();
  return { ...actual, listCopilotAgentTasks: vi.fn(), fetchRepoFullNameById: vi.fn(), fetchCopilotTaskSessions: vi.fn() };
});

vi.mock('../../src/services/pr-readiness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/pr-readiness')>();
  return { ...actual, fetchPullRequests: vi.fn() };
});

vi.mock('../../src/services/pr-comments', () => ({ fetchNewComments: vi.fn() }));

import { fetchNewComments } from '../../src/services/pr-comments';
import { collectActiveSessions, describeAgentActivity, resetActiveSessionCaches } from '../../src/services/active-sessions';
import { discoverClaudeLocalSessions, discoverCopilotLocalSessions } from '../../src/services/local-agent-sessions';
import { resolveGitContext, type GitContext } from '../../src/services/git-context';
import { fetchCopilotTaskSessions, fetchRepoFullNameById, listCopilotAgentTasks } from '../../src/services/copilot-agent-tasks';
import { fetchPullRequests, prLookupKey, type PrLookup, type PrLookupResult } from '../../src/services/pr-readiness';

const NOW = Date.parse('2026-03-01T12:00:00Z');

function localSession(overrides: Partial<ActiveAgentSession>): ActiveAgentSession {
  return {
    key: 'local:copilot:s1',
    provider: 'copilot',
    origin: 'local',
    client: 'Copilot app',
    sessionId: 's1',
    title: 'Session',
    cwd: 'C:\\src\\repo',
    repoFullName: null,
    branch: null,
    activity: 'working',
    startedAt: null,
    updatedAt: '2026-03-01T11:00:00Z',
    cloudTaskId: null,
    pid: 1,
    ...overrides,
  };
}

function rawPr(overrides: Partial<RawPullRequest> & { pending?: boolean } = {}): RawPullRequest {
  const { pending, ...rest } = overrides;
  return {
    number: 5,
    title: 'PR title',
    url: 'https://github.com/me/repo/pull/5',
    state: 'OPEN',
    isDraft: false,
    headRefName: 'feature',
    headRefOid: 'sha1',
    headRepositoryOwner: { login: 'me' },
    repository: { nameWithOwner: 'me/repo' },
    commits: {
      nodes: [{
        commit: {
          oid: 'sha1',
          statusCheckRollup: {
            state: pending ? 'PENDING' : 'SUCCESS',
            contexts: {
              totalCount: 1,
              nodes: [{ __typename: 'CheckRun', name: 'ci', status: pending ? 'IN_PROGRESS' : 'COMPLETED', conclusion: pending ? null : 'SUCCESS' }],
            },
          },
          checkSuites: { nodes: [] },
        },
      }],
    },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    ...rest,
  };
}

const gitCtx = (branch: string, candidates = ['me/repo']): GitContext => ({
  repoRoot: 'C:\\src\\repo',
  branch,
  upstreamBranch: null,
  upstreamRemote: null,
  repoFullName: candidates[0],
  repoCandidates: candidates,
  branchPushed: true,
});

function stubPrResults(entries: Array<[PrLookup, PrLookupResult]>) {
  vi.mocked(fetchPullRequests).mockImplementation(async () => new Map(entries.map(([l, r]) => [prLookupKey(l), r])));
}

beforeEach(() => {
  vi.resetAllMocks();
  resetActiveSessionCaches();
  vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [], mirroredTasks: new Map() });
  vi.mocked(discoverClaudeLocalSessions).mockResolvedValue([]);
  vi.mocked(listCopilotAgentTasks).mockResolvedValue({ ok: true, tasks: [] });
  vi.mocked(fetchCopilotTaskSessions).mockResolvedValue({ ok: true, sessions: [] });
  vi.mocked(fetchPullRequests).mockResolvedValue(new Map());
  vi.mocked(resolveGitContext).mockReturnValue(null);
});

describe('describeAgentActivity', () => {
  it('never blocks readiness', () => {
    for (const a of ['working', 'queued', 'waiting_for_user', 'idle', 'completed', 'failed', 'unknown'] as const) {
      expect(describeAgentActivity(a).blocking).toBe(false);
    }
  });
});

describe('collectActiveSessions', () => {
  it('lists local sessions without PR data and skips the cloud when not signed in', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));

    const snap = await collectActiveSessions({ accessToken: null, now: () => NOW });

    expect(listCopilotAgentTasks).not.toHaveBeenCalled();
    expect(fetchPullRequests).not.toHaveBeenCalled();
    expect(snap.sources.copilotCloud).toMatchObject({ skipped: true });
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0].session).toMatchObject({ repoFullName: 'me/repo', branch: 'feature' });
    expect(snap.entries[0].verdictLabel).toBe('Add a GitHub account to check PR');
  });

  it('links a local session to the open PR on its branch and evaluates readiness', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    stubPrResults([[{ kind: 'branch', repoFullName: 'me/repo', branch: 'feature' }, { ok: true, pr: rawPr() }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.entries[0].pr).toMatchObject({ prNumber: 5, ready: true });
    expect(snap.entries[0].verdict).toBe('ready');
    expect(snap.readyCount).toBe(1);
  });

  it('does not hide a session started on a branch whose PR was already merged', async () => {
    const branchLookup: PrLookup = { kind: 'branch', repoFullName: 'me/repo', branch: 'feature', headOwner: undefined };
    const merged = rawPr({ state: 'MERGED', closedAt: '2026-02-20T10:00:00Z' });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    stubPrResults([[branchLookup, { ok: true, pr: merged }]]);
    const collect = async (session: Partial<ActiveAgentSession>) => {
      resetActiveSessionCaches();
      vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession(session)], mirroredTasks: new Map() });
      return (await collectActiveSessions({ accessToken: 'tok', now: () => NOW })).entries[0];
    };

    // New work on an old branch: the merged PR is not this session's.
    expect(await collect({ startedAt: '2026-03-01T09:00:00Z' })).toMatchObject({ pr: null, verdict: 'no_pr', verdictLabel: 'No PR yet' });
    // The session that produced the PR keeps its merged verdict.
    expect(await collect({ startedAt: '2026-02-19T09:00:00Z' })).toMatchObject({ pr: { prNumber: 5 }, verdict: 'merged' });
    // Without a start time (or a close time) there is nothing to compare — keep the PR.
    expect(await collect({ startedAt: null })).toMatchObject({ verdict: 'merged' });
    stubPrResults([[branchLookup, { ok: true, pr: rawPr({ state: 'MERGED' }) }]]);
    expect(await collect({ startedAt: '2026-03-01T09:00:00Z' })).toMatchObject({ verdict: 'merged' });
  });

  it('keeps a merged PR the session reported itself, whenever the session started', async () => {
    const numberLookup: PrLookup = { kind: 'number', repoFullName: 'me/repo', number: 5 };
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({
      sessions: [localSession({ startedAt: '2026-03-01T09:00:00Z', linkedPr: { repoFullName: 'me/repo', number: 5 } })],
      mirroredTasks: new Map(),
    });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('main'));
    stubPrResults([[numberLookup, { ok: true, pr: rawPr({ state: 'MERGED', closedAt: '2026-02-20T10:00:00Z' }) }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.entries[0]).toMatchObject({ pr: { prNumber: 5 }, verdict: 'merged' });
  });

  it('tries the upstream repo with a head-owner filter for fork branches', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature', ['me/repo', 'org/repo']));
    const upstreamLookup: PrLookup = { kind: 'branch', repoFullName: 'org/repo', branch: 'feature', headOwner: 'me' };
    stubPrResults([
      [{ kind: 'branch', repoFullName: 'me/repo', branch: 'feature' }, { ok: true, pr: null }],
      [upstreamLookup, { ok: true, pr: rawPr({ repository: { nameWithOwner: 'org/repo' }, pending: true }) }],
    ]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    const lookups = vi.mocked(fetchPullRequests).mock.calls[0][1];
    expect(lookups).toContainEqual(upstreamLookup);
    expect(snap.entries[0].session.repoFullName).toBe('org/repo');
    expect(snap.entries[0].verdict).toBe('waiting');
    expect(snap.entries[0].verdictLabel).toBe('Waiting on checks');
  });

  it('does not look up PRs for sessions on a default branch', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('main'));

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(fetchPullRequests).not.toHaveBeenCalled();
    expect(snap.entries[0].verdictLabel).toBe('No PR (on main)');
  });

  it('says why there is nothing to look up for a folder without a GitHub remote', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue({ ...gitCtx('feature'), repoFullName: null, repoCandidates: [] });

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.entries[0].verdictLabel).toBe('No GitHub remote');
  });

  it('looks up each repo with the account that serves it and reports that account', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({
      sessions: [localSession({}), localSession({ key: 'local:copilot:s2', sessionId: 's2', cwd: 'C:\src\org' })],
      mirroredTasks: new Map(),
    });
    vi.mocked(resolveGitContext).mockImplementation((cwd) => (cwd.endsWith('org') ? gitCtx('feature', ['org/app']) : gitCtx('feature')));
    const accessForRepo = vi.fn(async (repo: string) => (repo.startsWith('org/')
      ? { token: 'tok-org', account: 'me-org' }
      : { token: 'tok', account: 'me' }));
    vi.mocked(fetchPullRequests).mockImplementation(async (token, lookups) => new Map(lookups.map((l) => [
      prLookupKey(l),
      token === 'tok-org'
        ? { ok: false as const, error: 'Could not resolve to a Repository' }
        : { ok: true as const, pr: rawPr() },
    ])));

    const snap = await collectActiveSessions({ accessToken: 'tok', accessAccount: 'me', accessForRepo, now: () => NOW });

    expect(vi.mocked(fetchPullRequests).mock.calls.map((c) => c[0]).sort()).toEqual(['tok', 'tok-org']);
    const mine = snap.entries.find((e) => e.session.key === 'local:copilot:s1')!;
    const org = snap.entries.find((e) => e.session.key === 'local:copilot:s2')!;
    expect(mine).toMatchObject({ prAccount: 'me', verdict: 'ready' });
    expect(org).toMatchObject({ prAccount: 'me-org', prError: 'Could not resolve to a Repository (checked as @me-org)' });
  });

  it('marks open PRs with new comments, read with the token that found the PR, and survives a failure', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({
      sessions: [localSession({}), localSession({ key: 'local:copilot:s2', sessionId: 's2', cwd: 'C:\\src\\done' })], mirroredTasks: new Map(),
    });
    vi.mocked(resolveGitContext).mockImplementation((cwd) => gitCtx(cwd.endsWith('done') ? 'done' : 'feature'));
    vi.mocked(fetchPullRequests).mockImplementation(async (token, lookups) => new Map(lookups.map((l) => [
      prLookupKey(l),
      token === 'tok'
        ? { ok: false as const, error: 'no access' }
        : { ok: true as const, pr: rawPr(l.kind === 'branch' && l.branch === 'done' ? { id: 'PR_done', state: 'MERGED' } : { id: 'PR_open' }) },
    ])));
    const comments = { count: 2, authors: ['reviewer'], url: 'https://github.com/me/repo/pull/5#r1' };
    vi.mocked(fetchNewComments).mockResolvedValueOnce(new Map([['PR_open', comments]])).mockRejectedValueOnce(new Error('boom'));
    let now = NOW;
    const sweep = () => collectActiveSessions({
      accessToken: null, now: () => now,
      accessForRepo: async () => ({ token: 'tok', account: 'me', fallbacks: async () => [{ token: 'tok-cli', account: 'me' }] }),
    });
    const find = (snap: Awaited<ReturnType<typeof sweep>>) => snap.entries.find((e) => e.session.key === 'local:copilot:s1');

    expect(find(await sweep())?.pr?.newComments).toEqual(comments);
    expect(vi.mocked(fetchNewComments).mock.calls).toEqual([['tok-cli', ['PR_open']]]);
    // Nothing changed on the PR: the comments are not read again.
    now += 2 * 60_000;
    expect(find(await sweep())?.pr?.newComments).toEqual(comments);
    expect(fetchNewComments).toHaveBeenCalledTimes(1);
    // Read again after a while; that fails, so what was known stays.
    now += 10 * 60_000;
    const failed = find(await sweep());
    expect(fetchNewComments).toHaveBeenCalledTimes(2);
    expect(failed).toMatchObject({ verdict: 'ready', prError: null, pr: { newComments: comments } });
  });

  it('reads the comments again when the PR changed', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    vi.mocked(fetchNewComments).mockResolvedValue(new Map());
    const lookup: PrLookup = { kind: 'branch', repoFullName: 'me/repo', branch: 'feature' };
    for (const updatedAt of ['2026-03-01T11:00:00Z', '2026-03-01T11:00:00Z', '2026-03-01T11:59:00Z']) {
      stubPrResults([[lookup, { ok: true, pr: rawPr({ id: 'PR_open', updatedAt }) }]]);
      await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    }
    expect(fetchNewComments).toHaveBeenCalledTimes(2);
  });

  it('keeps the last known PR, with the time it was read, while GitHub gives no answer', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    const lookup: PrLookup = { kind: 'branch', repoFullName: 'me/repo', branch: 'feature' };
    stubPrResults([[lookup, { ok: true, pr: rawPr() }]]);
    await collectActiveSessions({ accessToken: 'tok', accessAccount: 'me', now: () => NOW });

    stubPrResults([[lookup, { ok: false, error: 'rate limit exceeded', noAnswer: 'rate_limited' }]]);
    const snap = await collectActiveSessions({ accessToken: 'tok', accessAccount: 'me', now: () => NOW + 120_000 });

    // The error makes MCP consumers defer; the old `checkedAt` shows how old the data is.
    expect(snap.entries[0]).toMatchObject({
      verdict: 'ready', prError: 'rate limit exceeded (checked as @me)', pr: { prNumber: 5, checkedAt: '2026-03-01T12:00:00.000Z' },
    });
    expect(snap.refreshedAt).toBe('2026-03-01T12:02:00.000Z');
  });

  it('looks up the PR of an active session on every sweep, and of an idle one less often', async () => {
    const sessions = [
      localSession({ activity: 'working' }),
      localSession({ key: 'local:copilot:s2', sessionId: 's2', cwd: 'idle', activity: 'idle' }),
      localSession({ key: 'local:copilot:s3', sessionId: 's3', cwd: 'stopped', activity: 'idle', updatedAt: '2026-03-01T11:59:00Z' }),
    ];
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions, mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockImplementation((cwd) => gitCtx(cwd === 'idle' || cwd === 'stopped' ? cwd : 'working'));
    vi.mocked(fetchPullRequests).mockImplementation(async (_token, lookups) => new Map(lookups.map((l) => [prLookupKey(l), { ok: true as const, pr: null }])));
    const branches = async (options: Partial<Parameters<typeof collectActiveSessions>[0]> = {}) => {
      vi.mocked(fetchPullRequests).mockClear();
      await collectActiveSessions({ accessToken: 'tok', now: () => NOW + 120_000, ...options });
      return vi.mocked(fetchPullRequests).mock.calls.flatMap(([, lookups]) => lookups.map((l) => (l as { branch: string }).branch));
    };

    expect(await branches({ now: () => NOW })).toEqual(['working', 'idle', 'stopped']);
    // A session that stopped a moment ago may just have opened its PR.
    expect(await branches()).toEqual(['working', 'stopped']);
    expect(await branches({ forcePrLookups: true })).toEqual(['working', 'idle', 'stopped']);
  });

  it('retries a lookup the account token cannot see with the fallback credentials', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature', ['org/app']));
    const fallbacks = vi.fn(async () => [
      { token: 'tok', account: 'me' },
      { token: 'tok-other', account: 'other' },
      { token: 'tok-cli', account: 'me' },
    ]);
    vi.mocked(fetchPullRequests).mockImplementation(async (token, lookups) => new Map(lookups.map((l) => [
      prLookupKey(l),
      token === 'tok-cli'
        ? { ok: true as const, pr: rawPr() }
        : { ok: false as const, error: 'Could not resolve to a Repository' },
    ])));

    const snap = await collectActiveSessions({
      accessToken: null,
      accessForRepo: async () => ({ token: 'tok', account: 'me', fallbacks }),
      now: () => NOW,
    });

    // The token already tried is skipped; the fallbacks run in order until one works.
    expect(vi.mocked(fetchPullRequests).mock.calls.map((c) => c[0])).toEqual(['tok', 'tok-other', 'tok-cli']);
    expect(snap.entries[0]).toMatchObject({ prAccount: 'me', prError: null, verdict: 'ready' });
  });

  it('does not ask for fallbacks when every lookup succeeds', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    vi.mocked(fetchPullRequests).mockImplementation(async (_token, lookups) => new Map(lookups.map((l) => [prLookupKey(l), { ok: true as const, pr: rawPr() }])));
    const fallbacks = vi.fn(async () => []);

    await collectActiveSessions({ accessToken: null, accessForRepo: async () => ({ token: 'tok', account: 'me', fallbacks }), now: () => NOW });

    expect(fallbacks).not.toHaveBeenCalled();
  });

  it('matches the PR on the local branch name, not the tracked upstream branch', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    // A worktree created from origin/main tracks main as its upstream.
    vi.mocked(resolveGitContext).mockReturnValue({ ...gitCtx('feat'), upstreamBranch: 'main', upstreamRemote: 'origin' });

    await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(vi.mocked(fetchPullRequests).mock.calls[0][1]).toEqual([{ kind: 'branch', repoFullName: 'me/repo', branch: 'feat', headOwner: undefined }]);
  });

  it('adds cloud tasks, skipping ones mirrored from running local sessions and resolving repo ids', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({
      sessions: [localSession({ cloudTaskId: 'mirrored', cwd: null })],
      mirroredTasks: new Map([['mirrored', 'Copilot app']]),
    });
    vi.mocked(fetchRepoFullNameById).mockResolvedValue('me/repo');
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [
        { id: 'mirrored', name: 'Local app session', state: 'in_progress', createdAt: null, updatedAt: null, repositoryId: 1, pullRequestNodeIds: [], headRef: null, baseRef: null },
        { id: 'cloud-1', name: 'Cloud work', state: 'in_progress', createdAt: null, updatedAt: '2026-03-01T11:30:00Z', repositoryId: 1, pullRequestNodeIds: ['PR_1'], headRef: 'copilot/x', baseRef: 'main' },
        { id: 'cloud-2', name: 'Branch only', state: 'queued', createdAt: null, updatedAt: null, repositoryId: 1, pullRequestNodeIds: [], headRef: 'copilot/y', baseRef: 'main' },
        { id: 'old', name: 'Old', state: 'completed', createdAt: null, updatedAt: '2026-01-01T00:00:00Z', repositoryId: 1, pullRequestNodeIds: ['PR_old'], headRef: null, baseRef: null },
      ],
    });
    stubPrResults([[{ kind: 'node', nodeId: 'PR_1' }, { ok: true, pr: rawPr({ number: 11 }) }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.sources.copilotCloud).toEqual({ ok: true, count: 2 });
    expect(fetchRepoFullNameById).toHaveBeenCalledTimes(1);
    const keys = snap.entries.filter((e) => e.session.origin === 'cloud').map((e) => e.session.key);
    expect(keys).toEqual(['cloud:copilot:cloud-1', 'cloud:copilot:cloud-2']);
    expect(snap.entries[0]).toMatchObject({ verdict: 'ready', session: { origin: 'cloud', repoFullName: 'me/repo' } });
    const lookups = vi.mocked(fetchPullRequests).mock.calls[0][1];
    expect(lookups).toContainEqual({ kind: 'branch', repoFullName: 'me/repo', branch: 'copilot/y' });
  });

  it('resolves each cloud repo id once across sweeps, retrying ids that did not resolve', async () => {
    vi.mocked(fetchRepoFullNameById).mockImplementation(async (_token, id) => (id === 1 ? 'me/repo' : null));
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [
        { id: 'a', name: 'A', state: 'in_progress', createdAt: null, updatedAt: null, repositoryId: 1, pullRequestNodeIds: [], headRef: 'copilot/a', baseRef: 'main' },
        { id: 'b', name: 'B', state: 'in_progress', createdAt: null, updatedAt: null, repositoryId: 2, pullRequestNodeIds: [], headRef: 'copilot/b', baseRef: 'main' },
      ],
    });

    await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    const second = await collectActiveSessions({ accessToken: 'tok', now: () => NOW + 120_000 });

    expect(vi.mocked(fetchRepoFullNameById).mock.calls.map(([, id]) => id)).toEqual([1, 2, 2]);
    expect(second.entries.find((e) => e.session.sessionId === 'a')?.session.repoFullName).toBe('me/repo');
  });

  it('lists mirrored app sessions whose local process is gone as idle app sessions, without detail calls', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [], mirroredTasks: new Map([['app-1', 'Copilot app']]) });
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [
        { id: 'app-1', name: 'App session', state: 'idle', createdAt: null, updatedAt: '2026-02-28T11:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
        { id: 'cloud-old', name: 'Waiting for a week', state: 'idle', createdAt: null, updatedAt: '2026-02-20T11:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
      ],
    });

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.entries.map((e) => [e.session.sessionId, e.session.client])).toEqual([
      ['app-1', 'Copilot app (idle)'],
      ['cloud-old', 'Copilot cloud agent'],
    ]);
    expect(fetchCopilotTaskSessions).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchCopilotTaskSessions).mock.calls[0][1]).toBe('cloud-old');
  });

  it('lists fully on the first sweep, then incrementally merges changed tasks and reuses cached details', async () => {
    vi.mocked(listCopilotAgentTasks)
      .mockResolvedValueOnce({ ok: true, tasks: [{ id: 'a', name: 'A', state: 'idle', createdAt: null, updatedAt: '2026-02-20T11:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null }] })
      .mockResolvedValueOnce({ ok: true, tasks: [{ id: 'b', name: 'B', state: 'in_progress', createdAt: null, updatedAt: '2026-03-01T12:01:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null }] })
      .mockResolvedValueOnce({ ok: true, tasks: [] });

    await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    expect(vi.mocked(listCopilotAgentTasks).mock.calls[0][1]).toBeUndefined();
    expect(fetchCopilotTaskSessions).toHaveBeenCalledTimes(1);

    const later = NOW + 2 * 60 * 1000;
    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => later });
    expect(vi.mocked(listCopilotAgentTasks).mock.calls[1][1]).toEqual({ since: new Date(NOW - 5 * 60 * 1000).toISOString() });
    expect(snap.entries.map((e) => e.session.sessionId).sort()).toEqual(['a', 'b']);
    // Only the new task needs a detail call; 'a' is unchanged.
    expect(fetchCopilotTaskSessions).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchCopilotTaskSessions).mock.calls[1][1]).toBe('b');

    // After the full-list interval a complete listing runs again.
    await collectActiveSessions({ accessToken: 'tok', now: () => NOW + 16 * 60 * 1000 });
    expect(vi.mocked(listCopilotAgentTasks).mock.calls[2][1]).toBeUndefined();
  });

  it('attaches cloud sessions to cloud tasks and caps detail calls', async () => {
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [
        { id: 'cloud-1', name: 'Cloud work', state: 'in_progress', createdAt: null, updatedAt: '2026-03-01T11:30:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
        { id: 'cloud-2', name: 'No details', state: 'queued', createdAt: null, updatedAt: '2026-03-01T11:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
      ],
    });
    vi.mocked(fetchCopilotTaskSessions).mockImplementation(async (token: string, taskId: string) =>
      taskId === 'cloud-1'
        ? { ok: true, sessions: [{ model: 'sweagent-capi:claude-sonnet-4', usage: { kind: 'ai_credits', amount: 1.5 } }] }
        : { ok: false, status: 404, error: 'Agent task detail API 404' },
    );
    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW, cloudSessionDetailLimit: 1 });
    expect(fetchCopilotTaskSessions).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchCopilotTaskSessions).mock.calls[0][1]).toBe('cloud-1');
    expect(snap.entries[0].session.cloudSessions).toEqual([
      { model: 'sweagent-capi:claude-sonnet-4', usage: { kind: 'ai_credits', amount: 1.5 } },
    ]);
    expect(snap.entries[1].session.cloudSessions).toBeUndefined();
  });

  it('keeps finished cloud tasks whose PR is merged, with a merged verdict', async () => {
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [{ id: 'done', name: 'Done', state: 'completed', createdAt: null, updatedAt: '2026-03-01T11:00:00Z', repositoryId: null, pullRequestNodeIds: ['PR_m'], headRef: null, baseRef: null }],
    });
    stubPrResults([[{ kind: 'node', nodeId: 'PR_m' }, { ok: true, pr: rawPr({ state: 'MERGED' }) }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0].verdict).toBe('merged');
    expect(snap.entries[0].verdictLabel).toBe('Merged');
    expect(snap.sources.copilotCloud).toEqual({ ok: true, count: 1 });
  });

  it('marks old idle cloud tasks without a branch or PR as stale, but not recent or PR-backed ones', async () => {
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [
        { id: 'old', name: 'Old chat', state: 'idle', createdAt: null, updatedAt: '2026-02-20T12:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
        { id: 'recent', name: 'Recent chat', state: 'idle', createdAt: null, updatedAt: '2026-03-01T11:00:00Z', repositoryId: null, pullRequestNodeIds: [], headRef: null, baseRef: null },
        { id: 'with-pr', name: 'Old with PR', state: 'idle', createdAt: null, updatedAt: '2026-02-20T12:00:00Z', repositoryId: null, pullRequestNodeIds: ['PR_o'], headRef: null, baseRef: null },
      ],
    });
    stubPrResults([[{ kind: 'node', nodeId: 'PR_o' }, { ok: true, pr: rawPr() }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    const verdicts = Object.fromEntries(snap.entries.map((e) => [e.session.sessionId, e.verdict]));
    expect(verdicts.old).toBe('stale');
    expect(verdicts.recent).toBe('no_pr');
    expect(verdicts['with-pr']).not.toBe('stale');
    expect(snap.entries.find((e) => e.session.sessionId === 'old')?.verdictLabel).toMatch(/^Stale · no PR, idle \d+d$/);
  });

  it('drops finished cloud tasks whose PR was closed without merging', async () => {
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({
      ok: true,
      tasks: [{ id: 'done', name: 'Done', state: 'completed', createdAt: null, updatedAt: '2026-03-01T11:00:00Z', repositoryId: null, pullRequestNodeIds: ['PR_c'], headRef: null, baseRef: null }],
    });
    stubPrResults([[{ kind: 'node', nodeId: 'PR_c' }, { ok: true, pr: rawPr({ state: 'CLOSED' }) }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    expect(snap.entries).toEqual([]);
    expect(snap.sources.copilotCloud).toEqual({ ok: true, count: 0, hidden: 1 });
  });

  it('reports PR lookup errors per session and cloud source errors per source', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [localSession({})], mirroredTasks: new Map() });
    vi.mocked(resolveGitContext).mockReturnValue(gitCtx('feature'));
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({ ok: false, status: 403, error: 'Agent tasks API 403' });
    stubPrResults([[{ kind: 'branch', repoFullName: 'me/repo', branch: 'feature' }, { ok: false, error: 'Not accessible' }]]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });

    expect(snap.sources.copilotCloud).toEqual({ ok: false, count: 0, error: 'Agent tasks API 403' });
    expect(snap.entries[0]).toMatchObject({ prError: 'Not accessible', verdict: 'no_pr' });
  });

  it('keeps going when a local source throws', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockImplementation(() => { throw new Error('EACCES'); });
    vi.mocked(discoverClaudeLocalSessions).mockResolvedValue([localSession({ key: 'local:claude:c', provider: 'claude', client: 'Claude Code', cwd: null })]);

    const snap = await collectActiveSessions({ accessToken: null, now: () => NOW });

    expect(snap.sources.copilotLocal).toEqual({ ok: false, count: 0, error: 'EACCES' });
    expect(snap.entries.map((e) => e.session.provider)).toEqual(['claude']);
  });

  it('sorts ready first, then waiting, then sessions without a PR', async () => {
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({
      sessions: [
        localSession({ key: 'a', sessionId: 'a', cwd: 'A' }),
        localSession({ key: 'b', sessionId: 'b', cwd: 'B' }),
        localSession({ key: 'c', sessionId: 'c', cwd: 'C' }),
      ],
      mirroredTasks: new Map(),
    });
    vi.mocked(resolveGitContext).mockImplementation((cwd: string) => gitCtx(`branch-${cwd}`));
    stubPrResults([
      [{ kind: 'branch', repoFullName: 'me/repo', branch: 'branch-B' }, { ok: true, pr: rawPr({ number: 2, pending: true }) }],
      [{ kind: 'branch', repoFullName: 'me/repo', branch: 'branch-C' }, { ok: true, pr: rawPr({ number: 3 }) }],
    ]);

    const snap = await collectActiveSessions({ accessToken: 'tok', now: () => NOW });
    expect(snap.entries.map((e) => e.session.key)).toEqual(['c', 'b', 'a']);
  });
});

describe('Agent of Empires sessions', () => {
  const session = (overrides: Partial<ActiveAgentSession> = {}): ActiveAgentSession => localSession({
    key: 'aoe:0123456789abcdef', provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude', sessionId: '0123456789abcdef',
    cwd: '/home/dev/code/widget', repoFullName: 'example-org/widget', branch: 'fix/brakes', activity: 'idle', ...overrides,
  });
  const collect = (found: ActiveAgentSession[]) => {
    vi.mocked(discoverClaudeLocalSessions).mockResolvedValue([]);
    vi.mocked(discoverCopilotLocalSessions).mockResolvedValue({ sessions: [], mirroredTasks: new Map() });
    vi.mocked(listCopilotAgentTasks).mockResolvedValue({ ok: true, tasks: [] });
    vi.mocked(fetchPullRequests).mockReset().mockResolvedValue(new Map());
    return collectActiveSessions({
      accessToken: 'token', now: () => NOW, analyzeSessionFile: null,
      discoverAoe: async () => ({ sessions: found, status: { ok: true, count: found.length } }),
    });
  };
  const lookups = (): PrLookup[] => vi.mocked(fetchPullRequests).mock.calls.flatMap(([, l]) => l);

  it('looks the PR up by the reported number and branch, without reading the remote folder here', async () => {
    vi.mocked(resolveGitContext).mockClear();
    const snapshot = await collect([session({ linkedPr: { repoFullName: 'example-org/widget', number: 7 } })]);
    expect(lookups()).toEqual([
      { kind: 'number', repoFullName: 'example-org/widget', number: 7 },
      { kind: 'branch', repoFullName: 'example-org/widget', branch: 'fix/brakes' },
    ]);
    expect(resolveGitContext).not.toHaveBeenCalled();
    expect(snapshot.sources.aoe).toEqual({ ok: true, count: 1 });
  });

  it('skips the lookup on a default branch', async () => {
    const snapshot = await collect([session({ branch: 'main' })]);
    expect(lookups()).toEqual([]);
    expect(snapshot.entries).toHaveLength(1);
  });

  it('shows an offline session as not connected', async () => {
    const snapshot = await collect([session({ offline: true, activity: 'unknown' })]);
    expect(snapshot.entries[0].agent).toMatchObject({ light: 'grey', label: 'Not connected' });
  });

  it('is skipped when it is not configured', async () => {
    const snapshot = await collectActiveSessions({ accessToken: null, now: () => NOW, analyzeSessionFile: null });
    expect(snapshot.sources.aoe).toEqual({ ok: true, count: 0, skipped: true });
  });
});
