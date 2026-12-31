import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { ChecksRequestError, fetchCommitChecks, type CommitChecks } from '../../src/services/pr-checks';
import { GitHubRateLimitError } from '../../src/services/github-fetch';
import { blockResource, resetCounters } from '../../src/services/rate-limit-counters';
import {
  COPILOT_REVIEW_CHECK_NAME,
  evaluatePrReadiness,
  fetchPullRequests,
  isCopilotReviewerLogin,
  prLookupKey,
  type RawPullRequest,
} from '../../src/services/pr-readiness';

const HEAD = 'abcdef1234567890';
const OLD = '0123456789abcdef';

type Ctx = NonNullable<RawPullRequest['commits']['nodes'][number]['commit']['statusCheckRollup']>['contexts']['nodes'][number];

interface PrOpts {
  state?: RawPullRequest['state'];
  isDraft?: boolean;
  contexts?: Ctx[];
  totalCount?: number;
  rollupState?: string;
  noRollup?: boolean;
  copilotRuns?: Array<{ status: string; conclusion: string | null; startedAt?: string }>;
  requested?: string[];
  reviews?: Array<{ login: string; oid: string; state?: string }>;
  committedDate?: string;
}

function makePr(opts: PrOpts = {}): RawPullRequest {
  const contexts = opts.contexts ?? [];
  return {
    id: 'PR_42',
    number: 42,
    title: 'Add feature',
    url: 'https://github.com/o/r/pull/42',
    state: opts.state ?? 'OPEN',
    isDraft: opts.isDraft ?? false,
    headRefName: 'feature',
    headRefOid: HEAD,
    headRepositoryOwner: { login: 'o' },
    repository: { nameWithOwner: 'o/r' },
    commits: {
      nodes: [{
        commit: {
          oid: HEAD,
          committedDate: opts.committedDate ?? '2026-01-01T00:00:00Z',
          statusCheckRollup: opts.noRollup ? null : {
            state: opts.rollupState ?? 'SUCCESS',
            contexts: { totalCount: opts.totalCount ?? contexts.length, nodes: contexts },
          },
          checkSuites: {
            nodes: [{
              checkRuns: {
                nodes: (opts.copilotRuns ?? []).map((r, i) => ({
                  name: COPILOT_REVIEW_CHECK_NAME,
                  status: r.status,
                  conclusion: r.conclusion,
                  startedAt: r.startedAt ?? `2026-01-01T00:0${i}:00Z`,
                  completedAt: null,
                })),
              },
            }],
          },
        },
      }],
    },
    reviewRequests: {
      nodes: (opts.requested ?? []).map((login) => ({ requestedReviewer: { __typename: 'Bot', login } })),
    },
    reviews: {
      nodes: (opts.reviews ?? []).map((r) => ({
        author: { __typename: 'Bot', login: r.login },
        state: r.state ?? 'COMMENTED',
        submittedAt: '2026-01-01T00:00:00Z',
        commit: { oid: r.oid },
      })),
    },
  };
}

const run = (name: string, status: string, conclusion: string | null = null): Ctx =>
  ({ __typename: 'CheckRun', name, status, conclusion });
const status = (context: string, state: string): Ctx => ({ __typename: 'StatusContext', context, state });

describe('isCopilotReviewerLogin', () => {
  it('matches the known Copilot reviewer logins case-insensitively', () => {
    expect(isCopilotReviewerLogin('copilot-pull-request-reviewer')).toBe(true);
    expect(isCopilotReviewerLogin('copilot-pull-request-reviewer[bot]')).toBe(true);
    expect(isCopilotReviewerLogin('Copilot')).toBe(true);
    expect(isCopilotReviewerLogin('octocat')).toBe(false);
    expect(isCopilotReviewerLogin(null)).toBe(false);
  });
});

describe('evaluatePrReadiness — checks', () => {
  it('preserves structured check/run identity and legacy status links for MCP consumers', () => {
    const raw = makePr({
      contexts: [
        {
          ...run('build', 'COMPLETED', 'FAILURE'), id: 'check-1',
          detailsUrl: 'https://github.com/example-org/widget/actions/runs/12/job/34',
          checkSuite: { workflowRun: {
            databaseId: 12, runAttempt: 2, url: 'https://github.com/example-org/widget/actions/runs/12',
            file: { path: '.github/workflows/ci.yml' },
          } },
        },
        { ...status('external-ci', 'ERROR'), id: 'status-1', targetUrl: 'https://ci.example.test/run/1' },
      ],
    });
    raw.baseRefOid = 'base-sha';
    const result = evaluatePrReadiness(raw);
    expect(result.baseSha).toBe('base-sha');
    expect(result.checks.detailsComplete).toBe(true);
    expect(result.checks.details).toMatchObject([
      { id: 'check-1', name: 'build', outcome: 'failed', workflowPath: '.github/workflows/ci.yml', runId: 12, runAttempt: 2 },
      { id: 'status-1', name: 'external-ci', kind: 'status', outcome: 'failed', url: 'https://ci.example.test/run/1', runId: null },
    ]);
  });

  it('marks truncated, mismatched and unrecognised check data incomplete without changing dashboard readiness', () => {
    const truncated = evaluatePrReadiness(makePr({ contexts: [run('build', 'COMPLETED', 'SUCCESS')], totalCount: 101 }));
    expect(truncated.ready).toBe(true);
    expect(truncated.checks.detailsComplete).toBe(false);
    const mismatch = makePr({ contexts: [run('build', 'COMPLETED', 'FAILURE')] });
    mismatch.commits.nodes[0].commit.oid = OLD;
    expect(evaluatePrReadiness(mismatch).checks.detailsComplete).toBe(false);
    const unknown = evaluatePrReadiness(makePr({ contexts: [run('build', 'COMPLETED', 'FUTURE_CONCLUSION')] }));
    expect(unknown.checks.detailsComplete).toBe(false);
    expect(unknown.checks.details?.[0].outcome).toBe('unknown');
  });

  it('is not ready while any check is still running', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('build', 'COMPLETED', 'SUCCESS'), run('test', 'IN_PROGRESS'), status('ci/legacy', 'PENDING')],
    }));
    expect(r.checks.light).toBe('amber');
    expect(r.checks.blocking).toBe(true);
    expect(r.checks.pending).toBe(2);
    expect(r.checks.label).toBe('Running 1/3');
    expect(r.ready).toBe(false);
    expect(r.waitingOn).toEqual(['checks']);
  });

  it('is ready when all checks completed even if some failed (red but non-blocking)', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('build', 'COMPLETED', 'SUCCESS'), run('lint', 'COMPLETED', 'FAILURE'), status('ci/x', 'ERROR')],
    }));
    expect(r.checks.light).toBe('red');
    expect(r.checks.blocking).toBe(false);
    expect(r.checks.failed).toBe(2);
    expect(r.ready).toBe(true);
  });

  it('shows green when every check passed (neutral/skipped count as passing)', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('a', 'COMPLETED', 'SUCCESS'), run('b', 'COMPLETED', 'SKIPPED'), run('c', 'COMPLETED', 'NEUTRAL')],
    }));
    expect(r.checks.light).toBe('green');
    expect(r.checks.passed).toBe(3);
    expect(r.ready).toBe(true);
  });

  it('treats a PR without checks as grey and non-blocking', () => {
    const r = evaluatePrReadiness(makePr({ noRollup: true }));
    expect(r.checks.light).toBe('grey');
    expect(r.checks.blocking).toBe(false);
    expect(r.ready).toBe(true);
  });

  it('waits for checks to register on a freshly pushed commit without checks', () => {
    const checkedAt = '2026-03-01T12:00:00Z';
    const fresh = evaluatePrReadiness(makePr({ noRollup: true, committedDate: '2026-03-01T11:58:00Z' }), checkedAt);
    expect(fresh.checks).toMatchObject({ light: 'amber', label: 'Waiting for checks', blocking: true });
    expect(fresh.ready).toBe(false);
    expect(fresh.waitingOn).toEqual(['checks']);

    const settled = evaluatePrReadiness(makePr({ noRollup: true, committedDate: '2026-03-01T11:50:00Z' }), checkedAt);
    expect(settled.checks).toMatchObject({ light: 'grey', label: 'No checks', blocking: false });
    expect(settled.ready).toBe(true);
  });

  it('excludes the Copilot reviewer check run from the checks light', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('build', 'COMPLETED', 'SUCCESS'), run(COPILOT_REVIEW_CHECK_NAME, 'IN_PROGRESS')],
    }));
    expect(r.checks.total).toBe(1);
    expect(r.checks.light).toBe('green');
  });

  it('falls back to the rollup state for contexts beyond the first page', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('a', 'COMPLETED', 'SUCCESS')],
      totalCount: 150,
      rollupState: 'PENDING',
    }));
    expect(r.checks.blocking).toBe(true);
    expect(r.checks.pending).toBe(149);
  });
});

describe('evaluatePrReadiness — Copilot review', () => {
  it('is not attached when Copilot was never involved', () => {
    const r = evaluatePrReadiness(makePr());
    expect(r.copilotReview.status).toBe('not_requested');
    expect(r.copilotReview.blocking).toBe(false);
    expect(r.ready).toBe(true);
  });

  it('blocks while the Copilot review check run is in progress', () => {
    const r = evaluatePrReadiness(makePr({ copilotRuns: [{ status: 'IN_PROGRESS', conclusion: null }] }));
    expect(r.copilotReview.status).toBe('in_progress');
    expect(r.copilotReview.blocking).toBe(true);
    expect(r.ready).toBe(false);
    expect(r.waitingOn).toEqual(['copilot_review']);
  });

  it('blocks while a Copilot review is requested but has not reviewed the head commit', () => {
    const r = evaluatePrReadiness(makePr({ requested: ['copilot-pull-request-reviewer'] }));
    expect(r.copilotReview.status).toBe('requested');
    expect(r.ready).toBe(false);
  });

  it('is completed when Copilot reviewed the head commit', () => {
    const r = evaluatePrReadiness(makePr({ reviews: [{ login: 'copilot-pull-request-reviewer', oid: HEAD }] }));
    expect(r.copilotReview.status).toBe('completed');
    expect(r.copilotReview.light).toBe('green');
    expect(r.ready).toBe(true);
  });

  it('is completed when the review check run finished on the head commit', () => {
    const r = evaluatePrReadiness(makePr({ copilotRuns: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] }));
    expect(r.copilotReview.status).toBe('completed');
    expect(r.ready).toBe(true);
  });

  it('is stale (blocking) when Copilot only reviewed an older commit', () => {
    const r = evaluatePrReadiness(makePr({ reviews: [{ login: 'Copilot', oid: OLD }] }));
    expect(r.copilotReview.status).toBe('stale');
    expect(r.copilotReview.blocking).toBe(true);
    expect(r.ready).toBe(false);
  });

  it('is errored (red, non-blocking) when the review run failed without a review', () => {
    const r = evaluatePrReadiness(makePr({ copilotRuns: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }));
    expect(r.copilotReview.status).toBe('errored');
    expect(r.copilotReview.light).toBe('red');
    expect(r.ready).toBe(true);
  });

  it('uses the most recent review run when several exist', () => {
    const r = evaluatePrReadiness(makePr({
      copilotRuns: [
        { status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-01-01T00:00:00Z' },
        { status: 'QUEUED', conclusion: null, startedAt: '2026-01-02T00:00:00Z' },
      ],
    }));
    expect(r.copilotReview.status).toBe('in_progress');
  });

  it('ignores reviews from non-Copilot authors', () => {
    const r = evaluatePrReadiness(makePr({ reviews: [{ login: 'octocat', oid: OLD }] }));
    expect(r.copilotReview.status).toBe('not_requested');
  });
});

describe('evaluatePrReadiness — combined', () => {
  it('waits on both stages at once', () => {
    const r = evaluatePrReadiness(makePr({
      contexts: [run('test', 'QUEUED')],
      copilotRuns: [{ status: 'IN_PROGRESS', conclusion: null }],
    }));
    expect(r.waitingOn).toEqual(['checks', 'copilot_review']);
    expect(r.ready).toBe(false);
  });

  it('never marks a closed or merged PR ready', () => {
    expect(evaluatePrReadiness(makePr({ state: 'MERGED' })).ready).toBe(false);
    expect(evaluatePrReadiness(makePr({ state: 'CLOSED' })).ready).toBe(false);
  });

  it('keeps draft PRs eligible and carries the draft flag', () => {
    const r = evaluatePrReadiness(makePr({ isDraft: true }));
    expect(r.ready).toBe(true);
    expect(r.isDraft).toBe(true);
  });

  it('maps identity fields from the raw PR', () => {
    const r = evaluatePrReadiness(makePr(), '2026-02-02T00:00:00Z');
    expect(r).toMatchObject({
      repoFullName: 'o/r', prNumber: 42, headSha: HEAD, headRef: 'feature', checkedAt: '2026-02-02T00:00:00Z',
    });
  });
});

vi.mock('../../src/services/pr-checks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/pr-checks')>()),
  fetchCommitChecks: vi.fn(),
}));

const NO_CHECKS: CommitChecks = { contexts: { totalCount: 0, nodes: [] }, separate: [] };
const checksOf = (...nodes: Ctx[]): CommitChecks => ({ contexts: { totalCount: nodes.length, nodes }, separate: [] });

describe('fetchPullRequests', () => {
  beforeEach(() => {
    vi.mocked(fetchCommitChecks).mockReset().mockResolvedValue(NO_CHECKS);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCounters();
  });

  function stubFetch(handler: (body: { query: string; variables: Record<string, unknown> }) => unknown, status = 200) {
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
      const json = handler(body);
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => json,
        text: async () => JSON.stringify(json),
      } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /** Answers the details query for these PRs; undefined for the summary query. */
  const detailsOf = (body: { query: string; variables: Record<string, unknown> }, prs: RawPullRequest[]) =>
    body.query.includes('reviewRequests')
      ? { data: Object.fromEntries(Object.entries(body.variables).map(([k, id]) => [k.replace('id', 'q'), prs.find((p) => p.id === id) ?? null])) }
      : undefined;

  it('resolves number, branch and node lookups in one aliased request, then the details of the open PRs', async () => {
    const pr = makePr();
    const fork = { ...makePr(), id: 'PR_7', number: 7, headRepositoryOwner: { login: 'forker' } };
    const other = { ...makePr(), id: 'PR_node', number: 99 };
    const fetchMock = stubFetch((body) => {
      const details = detailsOf(body, [pr, fork, other]);
      if (details) return details;
      expect(body.query).toContain('q0: repository(owner: $o0, name: $r0) { pullRequest(number: $n0)');
      expect(body.query).toContain('q1: repository(owner: $o1, name: $r1) { pullRequests(headRefName: $b1');
      expect(body.query).toContain('q2: node(id: $id2) { ... on PullRequest');
      expect(body.variables).toMatchObject({ o0: 'o', r0: 'r', n0: 42, b1: 'feature', id2: 'PR_node' });
      return {
        data: {
          q0: { pullRequest: pr },
          q1: { pullRequests: { nodes: [pr, fork] } },
          q2: other,
        },
      };
    });

    const lookups = [
      { kind: 'number' as const, repoFullName: 'o/r', number: 42 },
      { kind: 'branch' as const, repoFullName: 'o/r', branch: 'feature', headOwner: 'forker' },
      { kind: 'node' as const, nodeId: 'PR_node' },
    ];
    const results = await fetchPullRequests('token', lookups);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://api.github.com/graphql');
    expect(init.headers.Authorization).toBe('Bearer token');

    expect(results.get(prLookupKey(lookups[0]))).toMatchObject({ ok: true, pr: { number: 42 } });
    // headOwner filter picks the fork's PR, not the same-named upstream branch
    expect(results.get(prLookupKey(lookups[1]))).toMatchObject({ ok: true, pr: { number: 7 } });
    expect(results.get(prLookupKey(lookups[2]))).toMatchObject({ ok: true, pr: { number: 99 } });
  });

  it('returns pr: null when a branch has no open PR', async () => {
    stubFetch(() => ({ data: { q0: { pullRequests: { nodes: [] } } } }));
    const lookup = { kind: 'branch' as const, repoFullName: 'o/r', branch: 'nothing' };
    const results = await fetchPullRequests('token', [lookup]);
    expect(results.get(prLookupKey(lookup))).toEqual({ ok: true, pr: null });
  });

  it('maps per-alias GraphQL errors without failing the rest of the batch', async () => {
    const pr = makePr();
    stubFetch((body) => detailsOf(body, [pr]) ?? ({
      data: { q0: null, q1: { pullRequest: pr } },
      errors: [{ message: "Could not resolve to a Repository with the name 'x/private'.", path: ['q0'] }],
    }));
    const bad = { kind: 'number' as const, repoFullName: 'x/private', number: 1 };
    const good = { kind: 'number' as const, repoFullName: 'o/r', number: 42 };
    const results = await fetchPullRequests('token', [bad, good]);
    expect(results.get(prLookupKey(bad))).toEqual({ ok: false, error: expect.stringContaining('Could not resolve') });
    expect(results.get(prLookupKey(good))).toMatchObject({ ok: true, pr: { number: 42 } });
  });

  it('marks the whole batch failed on an HTTP error', async () => {
    stubFetch(() => ({ message: 'Bad credentials' }), 401);
    const lookup = { kind: 'number' as const, repoFullName: 'o/r', number: 1 };
    const results = await fetchPullRequests('token', [lookup]);
    expect(results.get(prLookupKey(lookup))).toEqual({ ok: false, error: expect.stringContaining('401'), noAnswer: 'failed' });
  });

  it('marks the batch failed when the query itself is rejected', async () => {
    stubFetch(() => ({ errors: [{ message: 'Field does not exist' }] }));
    const lookup = { kind: 'number' as const, repoFullName: 'o/r', number: 1 };
    const results = await fetchPullRequests('token', [lookup]);
    expect(results.get(prLookupKey(lookup))).toEqual({ ok: false, error: 'Field does not exist', noAnswer: 'failed' });
  });

  it('dedupes lookups and splits them into batches of 50', async () => {
    const fetchMock = stubFetch((body) => {
      const aliases = Object.keys(body.variables).filter((k) => k.startsWith('n'));
      return { data: Object.fromEntries(aliases.map((k) => [`q${k.slice(1)}`, { pullRequest: null }])) };
    });
    const lookups = Array.from({ length: 52 }, (_, i) => ({ kind: 'number' as const, repoFullName: 'o/r', number: i }));
    const results = await fetchPullRequests('token', [...lookups, ...lookups]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results.size).toBe(52);
    for (const l of lookups) expect(results.get(prLookupKey(l))).toEqual({ ok: true, pr: null });
  });

  it('asks once for the details of an open PR, and never for those of merged and closed ones', async () => {
    const open = makePr();
    vi.mocked(fetchCommitChecks).mockResolvedValue(checksOf(run('ci', 'IN_PROGRESS')));
    const merged = { ...makePr({ state: 'MERGED' }), id: 'PR_merged' };
    const summaries = [{ pullRequest: open }, { pullRequests: { nodes: [open] } }, { pullRequest: merged }];
    const fetchMock = stubFetch((body) => detailsOf(body, [open]) ?? { data: Object.fromEntries(summaries.map((s, i) => [`q${i}`, s])) });
    const lookups = [
      { kind: 'number' as const, repoFullName: 'o/r', number: 42 },
      { kind: 'branch' as const, repoFullName: 'o/r', branch: 'feature' },
      { kind: 'number' as const, repoFullName: 'o/r', number: 41 },
    ];
    const results = await fetchPullRequests('token', lookups);

    const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body) as { query: string; variables: unknown });
    expect(bodies).toHaveLength(2);
    expect(bodies[0].query).not.toMatch(/statusCheckRollup|reviews|checkSuites/);
    expect(bodies[1].variables).toEqual({ id0: 'PR_42' });
    // Checks come from REST: in GraphQL they are what makes the query expensive.
    expect(bodies[1].query).not.toMatch(/statusCheckRollup|checkSuites/);
    expect(vi.mocked(fetchCommitChecks).mock.calls).toEqual([['token', 'o/r', HEAD, COPILOT_REVIEW_CHECK_NAME]]);
    for (const l of lookups.slice(0, 2)) {
      const { pr } = results.get(prLookupKey(l)) as { pr: RawPullRequest };
      expect(evaluatePrReadiness(pr)).toMatchObject({ state: 'OPEN', ready: false, checks: { label: 'Running 0/1' } });
    }
    const last = results.get(prLookupKey(lookups[2]));
    const readiness = evaluatePrReadiness((last as { pr: RawPullRequest }).pr);
    expect(readiness).toMatchObject({ state: 'MERGED', ready: false, checks: { label: 'Not read', detailsComplete: false }, copilotReview: { label: 'Not read' } });
  });

  it('reports an open PR without its details as failed, never as a PR without checks', async () => {
    const pr = makePr();
    const lookup = { kind: 'number' as const, repoFullName: 'o/r', number: 42 };
    stubFetch((body) => (body.query.includes('reviewRequests') ? { data: { q0: null } } : { data: { q0: { pullRequest: pr } } }));
    expect((await fetchPullRequests('token', [lookup])).get(prLookupKey(lookup))).toMatchObject({ ok: false, noAnswer: 'failed' });
  });

  describe('checks of open PRs', () => {
    /** `count` open PRs, looked up by number. */
    const openPrs = (count: number, overrides: Partial<RawPullRequest> = {}) => {
      const prs = Array.from({ length: count }, (_, i) => ({ ...makePr(), id: `PR_${i}`, number: i, headRefOid: `sha${i}` }));
      stubFetch((body) => detailsOf(body, prs.map((p) => ({ ...p, ...overrides })))
        ?? { data: Object.fromEntries(prs.map((p, i) => [`q${i}`, { pullRequest: p }])) });
      return prs.map((p) => ({ kind: 'number' as const, repoFullName: 'o/r', number: p.number }));
    };

    it('takes the Copilot review run from the checks, apart from the others', async () => {
      const lookups = openPrs(1);
      vi.mocked(fetchCommitChecks).mockResolvedValue({
        ...checksOf(run('ci', 'COMPLETED', 'SUCCESS')),
        separate: [{ name: COPILOT_REVIEW_CHECK_NAME, status: 'IN_PROGRESS', conclusion: null, startedAt: null, completedAt: null }],
      });
      const { pr } = (await fetchPullRequests('token', lookups)).get(prLookupKey(lookups[0])) as { pr: RawPullRequest };
      expect(evaluatePrReadiness(pr)).toMatchObject({ checks: { total: 1, label: 'Passed', detailsComplete: true }, copilotReview: { status: 'in_progress' }, waitingOn: ['copilot_review'] });
    });

    it('does not read the checks of a PR that was merged in between', async () => {
      const lookups = openPrs(1, { state: 'MERGED' });
      const result = (await fetchPullRequests('token', lookups)).get(prLookupKey(lookups[0]));
      expect(fetchCommitChecks).not.toHaveBeenCalled();
      expect(evaluatePrReadiness((result as { pr: RawPullRequest }).pr)).toMatchObject({ state: 'MERGED', checks: { label: 'Not read' } });
    });

    it('reads at most three PRs at a time', async () => {
      const lookups = openPrs(10);
      let running = 0;
      let most = 0;
      vi.mocked(fetchCommitChecks).mockImplementation(async () => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 1));
        running--;
        return NO_CHECKS;
      });
      const results = await fetchPullRequests('token', lookups);
      expect(most).toBe(3);
      expect([...results.values()].every((r) => r.ok)).toBe(true);
    });

    describe('while the REST quota is used up', () => {
      const isFallback = (body: { query: string }) => body.query.includes('statusCheckRollup');
      const limit = () => vi.mocked(fetchCommitChecks).mockRejectedValue(new GitHubRateLimitError('https://api.github.com/x', null, 600_000));
      const lookups = Array.from({ length: 12 }, (_, number) => ({ kind: 'number' as const, repoFullName: 'o/r', number }));
      const prs = lookups.map((l) => ({ ...makePr({ contexts: [run('ci', 'IN_PROGRESS')] }), id: `PR_${l.number}`, number: l.number }));
      const answer = (fallback?: unknown) => stubFetch((body) => (isFallback(body) && fallback) || detailsOf(body, prs)
        || { data: Object.fromEntries(prs.map((p, i) => [`q${i}`, { pullRequest: p }])) });
      const fallbacks = (mock: ReturnType<typeof answer>) => mock.mock.calls.filter(([, init]) => isFallback(JSON.parse(init.body) as { query: string }));

      it('stops asking REST and reads the checks with GraphQL', async () => {
        limit();
        const fetchMock = answer();
        const results = await fetchPullRequests('token', lookups);
        expect(vi.mocked(fetchCommitChecks).mock.calls.length).toBeLessThanOrEqual(3);
        expect(fallbacks(fetchMock)).toHaveLength(2);
        for (const l of lookups) {
          const { pr } = results.get(prLookupKey(l)) as { pr: RawPullRequest };
          expect(evaluatePrReadiness(pr)).toMatchObject({ prNumber: l.number, ready: false, checks: { label: 'Running 0/1' } });
        }
      });

      it('does not try REST again before the reset', async () => {
        blockResource('token', 'core', Date.now() + 60_000);
        const fetchMock = answer();
        await fetchPullRequests('token', lookups);
        expect(fetchCommitChecks).not.toHaveBeenCalled();
        expect(fallbacks(fetchMock)).toHaveLength(2);
      });

      it('reports an error when GraphQL gives no answer either', async () => {
        limit();
        answer({ data: null, errors: [{ message: 'boom' }] });
        const results = await fetchPullRequests('token', lookups);
        for (const l of lookups) expect(results.get(prLookupKey(l))).toEqual({ ok: false, error: 'boom', noAnswer: 'failed' });
      });
    });

    it('uses GraphQL for checks only then', async () => {
      const lookups = openPrs(1);
      await fetchPullRequests('token', lookups);
      const queries = vi.mocked(fetch).mock.calls.map(([, init]) => String(init?.body));
      expect(queries.some((q) => q.includes('statusCheckRollup'))).toBe(false);
    });

    it.each([
      [403, undefined],
      [404, undefined],
      [502, 'failed'],
    ])('never reports a PR without checks on HTTP %i', async (status, noAnswer) => {
      const lookups = openPrs(1);
      vi.mocked(fetchCommitChecks).mockRejectedValue(new ChecksRequestError(status, 'https://api.github.com/x'));
      const result = (await fetchPullRequests('token', lookups)).get(prLookupKey(lookups[0]));
      expect(result).toEqual({ ok: false, error: `GitHub API error ${status} for /x`, ...(noAnswer ? { noAnswer } : {}) });
    });
  });

  it('leaves out the details when the caller does not need them', async () => {
    const pr = makePr();
    const fetchMock = stubFetch(() => ({ data: { q0: { pullRequest: pr } } }));
    const lookup = { kind: 'number' as const, repoFullName: 'o/r', number: 42 };
    const results = await fetchPullRequests('token', [lookup], { details: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.get(prLookupKey(lookup))).toMatchObject({ ok: true, pr: { number: 42, state: 'OPEN' } });
  });

  it('stops asking once GitHub refuses a batch for the rate limit', async () => {
    const reset = Math.floor(Date.now() / 1000) + 1800;
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ errors: [{ type: 'RATE_LIMIT', code: 'graphql_rate_limit', message: 'API rate limit already exceeded for user ID 1.' }] }),
      { status: 200, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const lookups = Array.from({ length: 120 }, (_, i) => ({ kind: 'number' as const, repoFullName: 'o/r', number: i }));
    const results = await fetchPullRequests('token', lookups);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(results.size).toBe(120);
    for (const l of lookups) expect(results.get(prLookupKey(l))).toMatchObject({ ok: false, noAnswer: 'rate_limited' });
  });

  it('tells an answer about a PR apart from an error on the way', async () => {
    stubFetch(() => ({
      data: { q0: null, q1: null },
      errors: [{ type: 'NOT_FOUND', message: 'gone', path: ['q0'] }, { type: 'INTERNAL', message: 'timeout', path: ['q1'] }],
    }));
    const lookups = [1, 2].map((number) => ({ kind: 'number' as const, repoFullName: 'o/r', number }));
    const results = await fetchPullRequests('token', lookups);
    expect(lookups.map((l) => results.get(prLookupKey(l)))).toEqual([
      { ok: false, error: 'gone' },
      { ok: false, error: 'timeout', noAnswer: 'failed' },
    ]);
  });

  it('makes no request when there is nothing to look up', async () => {
    const fetchMock = stubFetch(() => ({}));
    const results = await fetchPullRequests('token', []);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(results.size).toBe(0);
  });
});

describe('merge state', () => {
  it('surfaces the base branch and mergeable state, defaulting to UNKNOWN', () => {
    const pr = makePr({ contexts: [{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' }] });
    const withState = { ...pr, baseRefName: 'main', mergeable: 'CONFLICTING' as const };
    const readiness = evaluatePrReadiness(withState, '2026-01-01T01:00:00Z');
    expect(readiness.baseRef).toBe('main');
    expect(readiness.mergeable).toBe('CONFLICTING');
    expect(readiness.checks.failedNames).toEqual(['build']);
    // Conflicts don't gate "ready for review" — the checks did finish.
    expect(readiness.ready).toBe(true);

    const legacy = evaluatePrReadiness(pr, '2026-01-01T01:00:00Z');
    expect(legacy.baseRef).toBeNull();
    expect(legacy.mergeable).toBe('UNKNOWN');
  });

  it('asks GitHub for the merge state with the details', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { q0: { pullRequest: makePr() } } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchPullRequests('token', [{ kind: 'number', repoFullName: 'o/r', number: 1 }]);
    const body = JSON.parse((fetchMock.mock.calls[1] as unknown as [string, { body: string }])[1].body) as { query: string };
    expect(body.query).toMatch(/\bmergeable\b/);
    vi.unstubAllGlobals();
  });
});
