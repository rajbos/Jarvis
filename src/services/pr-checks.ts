// ── Checks of a commit, from the REST API ─────────────────────────────────────
// Check runs, commit statuses and the workflow runs behind them, in the shape that
// evaluatePrReadiness() takes. REST rather than GraphQL because githubRequest()
// repeats these with an ETag, and an unchanged answer (304) costs no quota.
//
// Each URL is asked one after another, and the caller limits how many PRs run at once:
// GitHub has a secondary limit on bursts.

import { githubHeaders, githubRequest } from './github-api';
import { apiBaseForHost, DEFAULT_HOST } from './github-host';
import type { RawCheckRun, RawContext } from './pr-readiness';

const PER_PAGE = 100;
/** GitHub reports at most 1,000 check runs for a commit. */
const MAX_PAGES = 10;
// GitHub leaves the checks of these workflow runs out of a PR's own list of checks
// (`statusCheckRollup`), but REST returns them. Compared on 2026-12-31; other events count.
const EVENTS_NOT_IN_PR = new Set(['workflow_dispatch', 'workflow_run', 'schedule', 'issues', 'issue_comment']);
/** The same for GitHub's own workflows; others, such as CodeQL, do count. */
const DYNAMIC_PATHS_NOT_IN_PR = ['dynamic/agents/', 'dynamic/copilot-swe-agent/', 'dynamic/dependabot/', 'dynamic/codespaces/'];
/** A longer wait for the rate limit is left to the next sweep. */
const MAX_WAIT_MS = 5_000;

export interface CommitChecks {
  contexts: { totalCount: number; nodes: RawContext[] };
  /** Runs of the check `separateName`, which are not in `contexts`. */
  separate: RawCheckRun[];
}

/** GitHub answered with an error status. */
export class ChecksRequestError extends Error {
  constructor(public readonly status: number, url: string) {
    super(`GitHub API error ${status} for ${new URL(url).pathname}`);
    this.name = 'ChecksRequestError';
  }
}

interface RestCheckRun {
  id: number;
  node_id: string;
  name: string;
  status: string;
  conclusion: string | null;
  details_url: string | null;
  html_url: string | null;
  started_at: string | null;
  completed_at: string | null;
  check_suite: { id: number } | null;
  app: { slug?: string } | null;
}

interface RestStatus {
  id: number;
  node_id: string;
  context: string;
  state: string;
  target_url: string | null;
}

interface RestWorkflowRun {
  id: number;
  check_suite_id: number;
  run_attempt?: number;
  html_url: string;
  path: string;
  event: string;
}

/** All pages of a list. An item that moved to the next page while reading is kept once. */
async function getAll<T extends { id: number }>(token: string, url: string, listKey: string): Promise<{ total: number; items: T[] }> {
  const items = new Map<number, T>();
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const pageUrl = page === 1 ? url : `${url}&page=${page}`;
    const response = await githubRequest(pageUrl, { headers: githubHeaders(token) }, { purpose: 'active-sessions:pr-checks', maxWaitMs: MAX_WAIT_MS });
    if (!response.ok) throw new ChecksRequestError(response.status, pageUrl);
    const body = (await response.json()) as { total_count: number } & Record<string, T[] | number>;
    const list = body[listKey] as T[];
    total = body.total_count;
    for (const item of list) items.set(item.id, item);
    if (list.length < PER_PAGE || items.size >= total) break;
  }
  return { total: Math.max(total, items.size), items: [...items.values()] };
}

/** Workflow run per check suite; none when the token may not read Actions. */
async function workflowRunsBySuite(token: string, repoUrl: string, sha: string): Promise<Map<number, RestWorkflowRun>> {
  try {
    const { items } = await getAll<RestWorkflowRun>(token, `${repoUrl}/actions/runs?head_sha=${sha}&per_page=${PER_PAGE}`, 'workflow_runs');
    return new Map(items.map((run) => [run.check_suite_id, run]));
  } catch (err) {
    if (err instanceof ChecksRequestError && (err.status === 403 || err.status === 404)) return new Map();
    throw err;
  }
}

function countsForPr(run: RestWorkflowRun): boolean {
  return !EVENTS_NOT_IN_PR.has(run.event) && !DYNAMIC_PATHS_NOT_IN_PR.some((prefix) => run.path.startsWith(prefix));
}

/**
 * The latest run of every check that counts for a PR, and the commit statuses. Runs of
 * `separateName` are returned apart. Throws `ChecksRequestError` when GitHub refuses,
 * `GitHubRateLimitError` when a quota is used up.
 */
export async function fetchCommitChecks(token: string, repoFullName: string, sha: string, separateName: string): Promise<CommitChecks> {
  const repoUrl = `${apiBaseForHost(DEFAULT_HOST)}/repos/${repoFullName}`;
  // The notification digest asks for the same URL, so both use one cached answer.
  const runs = await getAll<RestCheckRun>(token, `${repoUrl}/commits/${sha}/check-runs?per_page=${PER_PAGE}`, 'check_runs');
  const statuses = await getAll<RestStatus>(token, `${repoUrl}/commits/${sha}/status?per_page=${PER_PAGE}`, 'statuses');
  const isSeparate = (run: RestCheckRun): boolean => run.name === separateName;
  const others = runs.items.filter((run) => !isSeparate(run));
  // A check run does not say which workflow it belongs to. One list tells it for all of them.
  const workflows = others.some((run) => run.app?.slug === 'github-actions')
    ? await workflowRunsBySuite(token, repoUrl, sha)
    : new Map<number, RestWorkflowRun>();
  const workflowOf = (run: RestCheckRun): RestWorkflowRun | undefined => (run.check_suite ? workflows.get(run.check_suite.id) : undefined);
  const checks = others.filter((run) => {
    const workflow = workflowOf(run);
    return !workflow || countsForPr(workflow);
  });

  const nodes: RawContext[] = checks.map((run) => {
    const workflow = workflowOf(run);
    return {
      __typename: 'CheckRun',
      id: run.node_id,
      name: run.name,
      status: run.status.toUpperCase(),
      conclusion: run.conclusion?.toUpperCase() ?? null,
      detailsUrl: run.details_url,
      url: run.html_url,
      checkSuite: {
        workflowRun: workflow
          ? {
              databaseId: workflow.id,
              runAttempt: workflow.run_attempt ?? 1,
              url: workflow.html_url,
              // `dynamic/…` (CodeQL default setup, Copilot) is not a file in the repo.
              file: workflow.path.startsWith('dynamic/') ? null : { path: workflow.path },
            }
          : null,
      },
    };
  });
  for (const status of statuses.items) {
    nodes.push({ __typename: 'StatusContext', id: status.node_id, context: status.context, state: status.state.toUpperCase(), targetUrl: status.target_url });
  }
  return {
    contexts: { totalCount: runs.total - (runs.items.length - checks.length) + statuses.total, nodes },
    separate: runs.items.filter(isSeparate).map((run) => ({
      name: run.name,
      status: run.status.toUpperCase(),
      conclusion: run.conclusion?.toUpperCase() ?? null,
      startedAt: run.started_at,
      completedAt: run.completed_at,
    })),
  };
}
