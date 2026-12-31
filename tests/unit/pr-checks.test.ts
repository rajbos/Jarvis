import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCommitChecks } from '../../src/services/pr-checks';
import { evaluatePrReadiness, type RawPullRequest } from '../../src/services/pr-readiness';
import { getGitHubApiStats, resetGitHubApiStats } from '../../src/services/github-api';
import { GitHubRateLimitError } from '../../src/services/github-fetch';

const COPILOT = 'copilot-pull-request-reviewer';
const REPO = 'https://api.github.com/repos/acme/rocket';
const RUNS = `${REPO}/commits/sha/check-runs?per_page=100`;
const STATUS = `${REPO}/commits/sha/status?per_page=100`;
const WORKFLOWS = `${REPO}/actions/runs?head_sha=sha&per_page=100`;

const checkRun = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, node_id: `CR_${id}`, name: `check ${id}`, status: 'completed', conclusion: 'success',
  details_url: `https://ci/${id}`, html_url: `https://github.com/runs/${id}`, started_at: '2030-01-01T00:00:00Z', completed_at: null,
  check_suite: { id: 7 }, app: { slug: 'some-ci' }, ...overrides,
});
const actionsRun = (id: number, overrides = {}) => checkRun(id, { app: { slug: 'github-actions' }, ...overrides });
const workflowRun = (suite: number, path: string, run_attempt = 1, event = 'pull_request') => ({ event, id: suite * 10, check_suite_id: suite, run_attempt, html_url: `https://github.com/run/${suite}`, path });
const list = (key: string, items: unknown[], total = items.length) => ({ total_count: total, [key]: items });

/** Serves these URLs; a repeat with the ETag gets a 304. Returns the requested URLs with the status. */
function serve(routes: Record<string, unknown>): string[] {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const route = routes[url];
    const status = typeof route === 'number' ? route : new Headers(init.headers).get('if-none-match') ? 304 : 200;
    calls.push(`${status} ${url}`);
    return new Response(status === 200 ? JSON.stringify(route) : status === 304 ? null : '{}', { status, headers: { etag: `"${url}"` } });
  }));
  return calls;
}
const fetchChecks = () => fetchCommitChecks('tok', 'acme/rocket', 'sha', COPILOT);

function evaluate({ contexts, separate }: Awaited<ReturnType<typeof fetchChecks>>) {
  const pr = {
    number: 1, title: '', url: '', state: 'OPEN', isDraft: false, headRefName: 'f', headRefOid: 'sha', headRepositoryOwner: null,
    repository: { nameWithOwner: 'acme/rocket' }, reviewRequests: { nodes: [] }, reviews: { nodes: [] },
    commits: { nodes: [{ commit: { oid: 'sha', statusCheckRollup: { state: '', contexts }, checkSuites: { nodes: [{ checkRuns: { nodes: separate } }] } } }] },
  } satisfies RawPullRequest;
  return evaluatePrReadiness(pr);
}

beforeEach(() => resetGitHubApiStats());
afterEach(() => vi.unstubAllGlobals());

describe('fetchCommitChecks', () => {
  it('combines check runs and commit statuses, and adds the workflow behind each run', async () => {
    const calls = serve({
      [RUNS]: list('check_runs', [
        actionsRun(1, { name: 'build', conclusion: 'failure', check_suite: { id: 1 } }),
        actionsRun(2, { name: 'test', status: 'in_progress', conclusion: null, check_suite: { id: 1 } }),
        actionsRun(3, { name: 'codeql', check_suite: { id: 2 } }),
        checkRun(4, { name: 'license', conclusion: 'neutral' }),
      ]),
      [STATUS]: list('statuses', [
        { id: 1, node_id: 'SC_1', context: 'coverage', state: 'success', target_url: null },
        { id: 2, node_id: 'SC_2', context: 'deploy', state: 'pending', target_url: 'https://deploy' },
      ]),
      [WORKFLOWS]: list('workflow_runs', [workflowRun(1, '.github/workflows/ci.yml', 3), workflowRun(2, 'dynamic/github-code-scanning/codeql')]),
    });
    const { checks } = evaluate(await fetchChecks());

    expect(calls).toHaveLength(3);
    expect(checks).toMatchObject({ total: 6, pending: 2, failed: 1, passed: 3, detailsComplete: true });
    expect(checks.details?.[0]).toEqual({
      id: 'CR_1', name: 'build', kind: 'check_run', status: 'COMPLETED', conclusion: 'FAILURE', outcome: 'failed', url: 'https://ci/1',
      workflowPath: '.github/workflows/ci.yml', runId: 10, runAttempt: 3, runUrl: 'https://github.com/run/1',
    });
    // A dynamic workflow has a run, but no file in the repository.
    expect(checks.details?.[2]).toMatchObject({ workflowPath: null, runId: 20 });
    expect(checks.details?.[3]).toMatchObject({ workflowPath: null, runId: null });
    expect(checks.details?.[5]).toMatchObject({ id: 'SC_2', name: 'deploy', kind: 'status', outcome: 'pending', url: 'https://deploy' });
  });

  it.each(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure'])('knows conclusion %s', async (conclusion) => {
    serve({ [RUNS]: list('check_runs', [checkRun(1, { conclusion })]), [STATUS]: list('statuses', []) });
    expect(evaluate(await fetchChecks()).checks.details?.[0].outcome).toBe(['success', 'neutral', 'skipped'].includes(conclusion) ? 'passed' : 'failed');
  });

  it.each(['queued', 'in_progress', 'waiting', 'requested', 'pending'])('knows status %s', async (status) => {
    serve({ [RUNS]: list('check_runs', [checkRun(1, { status, conclusion: null })]), [STATUS]: list('statuses', []) });
    expect(evaluate(await fetchChecks()).checks).toMatchObject({ pending: 1, details: [{ outcome: 'pending' }] });
  });

  it('keeps the Copilot review run apart from the checks', async () => {
    serve({ [RUNS]: list('check_runs', [actionsRun(1, { name: COPILOT, status: 'in_progress', conclusion: null }), checkRun(2)]), [STATUS]: list('statuses', []) });
    expect(evaluate(await fetchChecks())).toMatchObject({ checks: { total: 1, passed: 1, detailsComplete: true }, copilotReview: { status: 'in_progress' } });
  });

  it.each([
    ['workflow_dispatch', '.github/workflows/ci.yml', false],
    ['workflow_run', '.github/workflows/ci.yml', false],
    ['schedule', '.github/workflows/ci.yml', false],
    ['issues', '.github/workflows/ci.yml', false],
    ['issue_comment', '.github/workflows/ci.yml', false],
    ['dynamic', 'dynamic/agents/github-advanced-security', false],
    ['dynamic', 'dynamic/copilot-swe-agent/copilot', false],
    ['dynamic', 'dynamic/dependabot/dependabot-updates', false],
    ['dynamic', 'dynamic/codespaces/create_codespaces_prebuilds', false],
    ['dynamic', 'dynamic/github-code-scanning/codeql', true],
    ['dynamic', 'dynamic/github-code-quality/codeql', true],
    ['dynamic', 'dynamic/dependency-graph/auto-submission', true],
    ['pull_request_target', '.github/workflows/ci.yml', true],
    ['push', '.github/workflows/ci.yml', true],
    ['merge_group', '.github/workflows/ci.yml', true],
  ])('counts a %s run of %s like the list of checks on the PR: %s', async (event, path, counts) => {
    serve({
      [RUNS]: list('check_runs', [checkRun(1), actionsRun(2, { status: 'in_progress', conclusion: null, check_suite: { id: 2 } })]),
      [STATUS]: list('statuses', []),
      [WORKFLOWS]: list('workflow_runs', [workflowRun(2, path, 1, event)]),
    });
    expect(evaluate(await fetchChecks()).checks).toMatchObject({ total: counts ? 2 : 1, pending: counts ? 1 : 0, detailsComplete: true });
  });

  it('asks for the workflow runs only when GitHub Actions made a check', async () => {
    const calls = serve({ [RUNS]: list('check_runs', [checkRun(1)]), [STATUS]: list('statuses', []) });
    await fetchChecks();
    expect(calls).toEqual([`200 ${RUNS}`, `200 ${STATUS}`]);
  });

  it('reads every page, counting a run that moved to the next page once', async () => {
    const runs = Array.from({ length: 130 }, (_, i) => checkRun(i));
    serve({ [RUNS]: list('check_runs', runs.slice(0, 100), 130), [`${RUNS}&page=2`]: list('check_runs', runs.slice(99), 130), [STATUS]: list('statuses', []) });
    expect(evaluate(await fetchChecks()).checks).toMatchObject({ total: 130, passed: 130, detailsComplete: true });
  });

  it('is incomplete when GitHub lists fewer checks than it counts', async () => {
    serve({ [RUNS]: list('check_runs', [checkRun(1)], 5), [STATUS]: list('statuses', []) });
    expect(evaluate(await fetchChecks()).checks).toMatchObject({ total: 5, detailsComplete: false });
  });

  it('repeats every request with its ETag', async () => {
    const calls = serve({ [RUNS]: list('check_runs', [actionsRun(1)]), [STATUS]: list('statuses', []), [WORKFLOWS]: list('workflow_runs', []) });
    const first = await fetchChecks();
    expect(await fetchChecks()).toEqual(first);
    expect(calls.slice(3)).toEqual([`304 ${RUNS}`, `304 ${STATUS}`, `304 ${WORKFLOWS}`]);
    expect(getGitHubApiStats().byPurpose).toEqual([{ purpose: 'active-sessions:pr-checks', count: 6 }]);
  });

  it('goes without workflows when the token may not read Actions, but fails on other errors', async () => {
    const routes = { [RUNS]: list('check_runs', [actionsRun(1)]), [STATUS]: list('statuses', []) };
    serve({ ...routes, [WORKFLOWS]: 403 });
    expect(evaluate(await fetchChecks()).checks.details?.[0]).toMatchObject({ outcome: 'passed', workflowPath: null });
    resetGitHubApiStats();
    serve({ ...routes, [WORKFLOWS]: 502 });
    await expect(fetchChecks()).rejects.toMatchObject({ status: 502 });
    resetGitHubApiStats();
    serve({ ...routes, [STATUS]: 404 });
    await expect(fetchChecks()).rejects.toMatchObject({ status: 404 });
  });

  it('does not wait for a rate limit', async () => {
    const fetchMock = vi.fn(async () => new Response('{"message":"You have exceeded a secondary rate limit"}', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchChecks()).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
