// ── PR review readiness ───────────────────────────────────────────────────────
// Decides whether a pull request is ready for a human reviewer:
//   1. every check on the head commit has completed (pass or fail), and
//   2. if a Copilot code review is attached to the PR, it has finished on the
//      head commit (a review of an older commit is "stale" → not ready).
//
// Batched GraphQL queries tell which PR each lookup means, and then the reviews and
// merge state of the open ones. Their checks come from the REST API (pr-checks.ts), or
// from GraphQL while the REST quota is used up.
// The pure evaluatePrReadiness() evaluates the result.

import type { CopilotReviewStatus, PrCheckDetail, PrReadiness, ReadinessStage } from '../plugins/types';
import { githubRequest } from './github-api';
import { GitHubRateLimitError } from './github-fetch';
import { ChecksRequestError, fetchCommitChecks } from './pr-checks';
import { blockedUntil } from './rate-limit-counters';

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql';
/** Lookups per summary query: 1 point each query. */
const SUMMARY_BATCH_SIZE = 50;
/** Open PRs per review query: 1 point each query. */
const REVIEW_BATCH_SIZE = 30;
/** Open PRs per query for reviews and checks together: 6 points each query. */
const REVIEW_AND_CHECK_BATCH_SIZE = 10;
/** Open PRs whose checks are read at the same time. */
const CHECKS_CONCURRENCY = 3;

/** Check-run name GitHub uses for the Copilot code review agent. */
export const COPILOT_REVIEW_CHECK_NAME = 'copilot-pull-request-reviewer';
const COPILOT_REVIEWER_LOGINS = new Set(['copilot-pull-request-reviewer', 'copilot-pull-request-reviewer[bot]', 'copilot']);

export function isCopilotReviewerLogin(login: string | null | undefined): boolean {
  return !!login && COPILOT_REVIEWER_LOGINS.has(login.toLowerCase());
}

/** What tells which PR a lookup means and whether it is still open. No connections, so it costs next to nothing. */
const PR_SUMMARY_FIELDS = `
  id number title url state isDraft headRefName headRefOid baseRefName baseRefOid updatedAt closedAt
  headRepositoryOwner { login }
  repository { nameWithOwner }
`;

// Team{…} is deliberately not selected — it requires read:org and fails otherwise.
// These stay on GraphQL: REST leaves a requested Copilot review out of
// `requested_reviewers`, and the rest comes along without extra points.
const REVIEW_FIELDS = `${PR_SUMMARY_FIELDS}
  mergeable
  reviewRequests(first: 20) {
    nodes { requestedReviewer { __typename ... on Bot { login } ... on User { login } } }
  }
  reviews(last: 30) {
    nodes { author { __typename login } state submittedAt commit { oid } }
  }
`;
const PR_REVIEW_FIELDS = `${REVIEW_FIELDS}
  commits(last: 1) { nodes { commit { oid committedDate } } }
`;

// Only for when the REST quota is used up. `checkSuites` makes this expensive, but
// `checkSuites(last: 5, filterBy: { checkName })` leaves out suites that do contain the
// Copilot review run (seen on 2026-12-31).
const PR_REVIEW_AND_CHECK_FIELDS = `${REVIEW_FIELDS}
  commits(last: 1) {
    nodes {
      commit {
        oid
        committedDate
        statusCheckRollup {
          state
          contexts(first: 100) {
            totalCount
            nodes {
              __typename
              ... on CheckRun {
                id name status conclusion detailsUrl url
                checkSuite {
                  workflowRun { databaseId runAttempt url file { path } }
                }
              }
              ... on StatusContext { id context state targetUrl }
            }
          }
        }
        checkSuites(first: 50) {
          nodes {
            checkRuns(first: 5, filterBy: { checkName: "${COPILOT_REVIEW_CHECK_NAME}" }) {
              nodes { name status conclusion startedAt completedAt }
            }
          }
        }
      }
    }
  }
`;

// ── Raw shapes, as GraphQL names them ────────────────────────────────────────────────────────

export interface RawContext {
  __typename: 'CheckRun' | 'StatusContext' | string;
  id?: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  context?: string;
  state?: string;
  detailsUrl?: string | null;
  url?: string | null;
  targetUrl?: string | null;
  checkSuite?: {
    workflowRun: {
      databaseId: number | null;
      runAttempt: number;
      url: string;
      file: { path: string } | null;
    } | null;
  } | null;
}

export interface RawCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface RawPullRequest {
  /** Node id. Absent in older fixtures / cached payloads. */
  id?: string;
  number: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headRefName: string;
  headRefOid: string;
  /** Absent in older fixtures / cached payloads. */
  baseRefName?: string;
  baseRefOid?: string;
  /** GitHub computes this lazily; UNKNOWN right after a push. */
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  /** Absent in older fixtures / cached payloads. */
  updatedAt?: string;
  /** When the PR was merged or closed; null while open. Absent in older fixtures / cached payloads. */
  closedAt?: string | null;
  headRepositoryOwner: { login: string } | null;
  repository: { nameWithOwner: string };
  commits: {
    nodes: Array<{
      commit: {
        oid: string;
        /** Absent in older fixtures / cached payloads. */
        committedDate?: string | null;
        statusCheckRollup: {
          state: string;
          contexts: { totalCount: number; nodes: RawContext[] };
        } | null;
        checkSuites: { nodes: Array<{ checkRuns: { nodes: RawCheckRun[] } | null }> } | null;
      };
    }>;
  };
  reviewRequests: { nodes: Array<{ requestedReviewer: { __typename: string; login?: string } | null }> };
  reviews: { nodes: Array<{ author: { __typename: string; login: string } | null; state: string; submittedAt: string | null; commit: { oid: string } | null }> };
}

// ── Pure evaluation ───────────────────────────────────────────────────────────

/** Conclusions that count as a passing check (shared with the notification digest). */
export const PASSING_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
/** Checks can take a little while to register after a push — don't call the PR "check-free" too early. */
export const CHECKS_REGISTRATION_GRACE_MS = 5 * 60 * 1000;

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function describeCheck(c: RawContext): PrCheckDetail | null {
  if (c.__typename !== 'CheckRun' && c.__typename !== 'StatusContext') return null;
  const isRun = c.__typename === 'CheckRun';
  const workflow = isRun ? c.checkSuite?.workflowRun : null;
  const status = (isRun ? c.status : c.state) ?? 'UNKNOWN';
  const conclusion = isRun ? c.conclusion ?? null : c.state ?? null;
  let outcome: PrCheckDetail['outcome'] = 'unknown';
  if (isRun) {
    if (['QUEUED', 'IN_PROGRESS', 'PENDING', 'REQUESTED', 'WAITING'].includes(status)) outcome = 'pending';
    else if (status === 'COMPLETED' && conclusion) {
      if (PASSING_CONCLUSIONS.has(conclusion)) outcome = 'passed';
      else if (['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE'].includes(conclusion)) outcome = 'failed';
    }
  } else if (status === 'PENDING' || status === 'EXPECTED') outcome = 'pending';
  else if (status === 'SUCCESS') outcome = 'passed';
  else if (status === 'ERROR' || status === 'FAILURE') outcome = 'failed';
  return {
    id: c.id ?? null,
    name: (isRun ? c.name : c.context) ?? '',
    kind: isRun ? 'check_run' : 'status',
    status,
    conclusion,
    outcome,
    url: isRun ? c.detailsUrl ?? c.url ?? null : c.targetUrl ?? null,
    workflowPath: workflow?.file?.path ?? null,
    runId: workflow?.databaseId ?? null,
    runAttempt: workflow?.runAttempt ?? null,
    runUrl: workflow?.url ?? null,
  };
}

/** The checks and reviews are only fetched for open PRs. */
function detailsNotRead(pr: RawPullRequest): ReadinessStage | null {
  if (pr.state === 'OPEN' || pr.commits.nodes.length > 0) return null;
  return { light: 'grey', label: 'Not read', detail: `This PR is ${pr.state.toLowerCase()}; checks and reviews are only read for open PRs.`, blocking: false };
}

function evaluateChecks(pr: RawPullRequest, nowMs: number): PrReadiness['checks'] {
  const notRead = detailsNotRead(pr);
  if (notRead) return { ...notRead, total: 0, pending: 0, failed: 0, passed: 0, details: [], detailsComplete: false };
  const commit = pr.commits.nodes[0]?.commit;
  const rollup = commit?.statusCheckRollup ?? null;
  const rawContexts = rollup?.contexts.nodes ?? [];
  const contexts = rawContexts.filter(
    (c) => !(c.__typename === 'CheckRun' && c.name === COPILOT_REVIEW_CHECK_NAME),
  );
  const excluded = rawContexts.length - contexts.length;
  const details = contexts.flatMap((c) => {
    const detail = describeCheck(c);
    return detail ? [detail] : [];
  });
  const metadata = {
    details,
    detailsComplete: commit?.oid === pr.headRefOid &&
      (rollup?.contexts.totalCount ?? 0) === rawContexts.length &&
      details.length === contexts.length && details.every((c) => c.name !== '' && c.outcome !== 'unknown'),
  };

  let pending = 0;
  let failed = 0;
  let passed = 0;
  const pendingNames: string[] = [];
  const failedNames: string[] = [];
  for (const c of contexts) {
    if (c.__typename === 'CheckRun') {
      if (c.status !== 'COMPLETED') {
        pending++;
        pendingNames.push(c.name ?? 'check');
      } else if (c.conclusion && PASSING_CONCLUSIONS.has(c.conclusion)) {
        passed++;
      } else {
        failed++;
        failedNames.push(c.name ?? 'check');
      }
    } else if (c.__typename === 'StatusContext') {
      if (c.state === 'PENDING' || c.state === 'EXPECTED') {
        pending++;
        pendingNames.push(c.context ?? 'status');
      } else if (c.state === 'SUCCESS') {
        passed++;
      } else {
        failed++;
        failedNames.push(c.context ?? 'status');
      }
    }
  }

  // More than 100 contexts: trust the rollup for the ones we didn't page through.
  const total = Math.max((rollup?.contexts.totalCount ?? 0) - excluded, contexts.length);
  if (total > contexts.length && pending === 0 && (rollup?.state === 'PENDING' || rollup?.state === 'EXPECTED')) {
    pending = total - contexts.length;
  }

  const list = (names: string[]) => names.slice(0, 5).join(', ') + (names.length > 5 ? ', …' : '');
  if (pending > 0) {
    return {
      light: 'amber', label: `Running ${total - pending}/${total}`, blocking: true,
      detail: `Waiting on ${pending} check${pending === 1 ? '' : 's'}${pendingNames.length ? `: ${list(pendingNames)}` : ''}`,
      total, pending, failed, passed, ...metadata,
    };
  }
  if (total === 0) {
    const committedAt = Date.parse(commit?.committedDate ?? '');
    if (Number.isFinite(committedAt) && nowMs - committedAt < CHECKS_REGISTRATION_GRACE_MS) {
      return {
        light: 'amber', label: 'Waiting for checks', blocking: true,
        detail: `${shortSha(pr.headRefOid)} was just pushed — waiting for checks to register.`,
        total, pending, failed, passed, ...metadata,
      };
    }
    return {
      light: 'grey', label: 'No checks', blocking: false,
      detail: `No checks reported on ${shortSha(pr.headRefOid)}.`,
      total, pending, failed, passed, ...metadata,
    };
  }
  if (failed > 0) {
    return {
      light: 'red', label: `${failed} failed`, blocking: false,
      detail: `All checks finished; ${failed} failed: ${list(failedNames)}`,
      total, pending, failed, passed, failedNames, ...metadata,
    };
  }
  return {
    light: 'green', label: 'Passed', blocking: false,
    detail: `All ${total} check${total === 1 ? '' : 's'} passed on ${shortSha(pr.headRefOid)}.`,
    total, pending, failed, passed, ...metadata,
  };
}

function evaluateCopilotReview(pr: RawPullRequest): PrReadiness['copilotReview'] {
  const notRead = detailsNotRead(pr);
  if (notRead) return { ...notRead, status: 'not_requested' };
  const head = pr.headRefOid;
  const commit = pr.commits.nodes[0]?.commit;

  const runs = (commit?.checkSuites?.nodes ?? [])
    .flatMap((s) => s.checkRuns?.nodes ?? [])
    .filter((r) => r.name === COPILOT_REVIEW_CHECK_NAME)
    .sort((a, b) => (Date.parse(b.startedAt ?? '') || 0) - (Date.parse(a.startedAt ?? '') || 0));
  const latestRun = runs[0] ?? null;

  const requested = pr.reviewRequests.nodes.some((n) => isCopilotReviewerLogin(n.requestedReviewer?.login));
  const copilotReviews = pr.reviews.nodes.filter((r) => isCopilotReviewerLogin(r.author?.login));
  const reviewedHead = copilotReviews.some((r) => r.commit?.oid === head);

  const stage = (status: CopilotReviewStatus, light: ReadinessStage['light'], label: string, detail: string, blocking: boolean) =>
    ({ status, light, label, detail, blocking });

  if (latestRun && latestRun.status !== 'COMPLETED') {
    return stage('in_progress', 'amber', 'Reviewing', `Copilot is reviewing ${shortSha(head)}.`, true);
  }
  if (requested && !reviewedHead) {
    return stage('requested', 'amber', 'Requested', 'Copilot review requested — waiting for it to start.', true);
  }
  if (latestRun && latestRun.conclusion && !PASSING_CONCLUSIONS.has(latestRun.conclusion) && !reviewedHead) {
    return stage('errored', 'red', 'Errored', `Copilot review run on ${shortSha(head)} ended with ${latestRun.conclusion.toLowerCase()}.`, false);
  }
  if (reviewedHead || latestRun) {
    return stage('completed', 'green', 'Reviewed', `Copilot reviewed the latest commit ${shortSha(head)}.`, false);
  }
  if (copilotReviews.length > 0) {
    const last = copilotReviews[copilotReviews.length - 1];
    const on = last.commit?.oid ? ` (last reviewed ${shortSha(last.commit.oid)})` : '';
    return stage('stale', 'amber', 'Stale', `Latest commit ${shortSha(head)} has not been reviewed by Copilot${on}. Re-request the Copilot review.`, true);
  }
  return stage('not_requested', 'grey', 'Not attached', 'No Copilot code review attached to this PR.', false);
}

export function evaluatePrReadiness(pr: RawPullRequest, checkedAt: string = new Date().toISOString()): PrReadiness {
  const checks = evaluateChecks(pr, Date.parse(checkedAt) || Date.now());
  const copilotReview = evaluateCopilotReview(pr);
  const waitingOn: PrReadiness['waitingOn'] = [];
  if (checks.blocking) waitingOn.push('checks');
  if (copilotReview.blocking) waitingOn.push('copilot_review');
  return {
    repoFullName: pr.repository.nameWithOwner,
    prNumber: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    headSha: pr.headRefOid,
    headRef: pr.headRefName,
    baseRef: pr.baseRefName ?? null,
    baseSha: pr.baseRefOid ?? null,
    mergeable: pr.mergeable ?? 'UNKNOWN',
    checks,
    copilotReview,
    ready: pr.state === 'OPEN' && waitingOn.length === 0,
    waitingOn,
    checkedAt,
  };
}

// ── Batched fetching ──────────────────────────────────────────────────────────

export type PrLookup =
  | { kind: 'number'; repoFullName: string; number: number }
  | { kind: 'branch'; repoFullName: string; branch: string; headOwner?: string }
  | { kind: 'node'; nodeId: string };

export function prLookupKey(lookup: PrLookup): string {
  switch (lookup.kind) {
    case 'number': return `n:${lookup.repoFullName.toLowerCase()}#${lookup.number}`;
    case 'branch': return `b:${lookup.repoFullName.toLowerCase()}@${lookup.branch}@${(lookup.headOwner ?? '').toLowerCase()}`;
    case 'node': return `id:${lookup.nodeId}`;
  }
}

export type PrLookupResult =
  | { ok: true; pr: RawPullRequest | null }
  | {
      ok: false;
      error: string;
      /**
       * Set when GitHub gave no answer about this PR, so what was known before still
       * stands. Without it, GitHub did answer: this token cannot see the PR.
       */
      noAnswer?: 'rate_limited' | 'failed';
    };
type FailedLookup = Extract<PrLookupResult, { ok: false }>;

interface GraphQLError {
  message: string;
  type?: string;
  path?: Array<string | number>;
}

interface GraphQLResponse {
  data?: Record<string, unknown> | null;
  errors?: GraphQLError[];
}

function buildBatchQuery(lookups: PrLookup[], prFields: string): { query: string; variables: Record<string, unknown> } {
  const varDefs: string[] = [];
  const fields: string[] = [];
  const variables: Record<string, unknown> = {};

  lookups.forEach((lookup, i) => {
    const alias = `q${i}`;
    if (lookup.kind === 'node') {
      varDefs.push(`$id${i}: ID!`);
      variables[`id${i}`] = lookup.nodeId;
      fields.push(`${alias}: node(id: $id${i}) { ... on PullRequest { ${prFields} } }`);
      return;
    }
    const [owner, name] = lookup.repoFullName.split('/');
    varDefs.push(`$o${i}: String!`, `$r${i}: String!`);
    variables[`o${i}`] = owner;
    variables[`r${i}`] = name;
    if (lookup.kind === 'number') {
      varDefs.push(`$n${i}: Int!`);
      variables[`n${i}`] = lookup.number;
      fields.push(`${alias}: repository(owner: $o${i}, name: $r${i}) { pullRequest(number: $n${i}) { ${prFields} } }`);
    } else {
      varDefs.push(`$b${i}: String!`);
      variables[`b${i}`] = lookup.branch;
      fields.push(
        `${alias}: repository(owner: $o${i}, name: $r${i}) { pullRequests(headRefName: $b${i}, states: [OPEN, MERGED, CLOSED], first: 10, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${prFields} } } }`,
      );
    }
  });

  return { query: `query(${varDefs.join(', ')}) {\n${fields.join('\n')}\n}`, variables };
}

function extractPr(lookup: PrLookup, value: unknown): RawPullRequest | null {
  if (!value || typeof value !== 'object') return null;
  if (lookup.kind === 'node') {
    const pr = value as Partial<RawPullRequest>;
    return typeof pr.number === 'number' ? (pr as RawPullRequest) : null;
  }
  if (lookup.kind === 'number') {
    return ((value as { pullRequest?: RawPullRequest | null }).pullRequest) ?? null;
  }
  const nodes = ((value as { pullRequests?: { nodes?: Array<RawPullRequest | null> } }).pullRequests?.nodes ?? []).filter((n) => n !== null);
  const owner = lookup.headOwner?.toLowerCase();
  const matching = nodes.filter((n) => !owner || n.headRepositoryOwner?.login.toLowerCase() === owner);
  // Prefer a live PR; otherwise the most recently updated merged/closed one (nodes are UPDATED_AT desc).
  return matching.find((n) => n.state === 'OPEN') ?? matching[0] ?? null;
}

/** An error about one lookup. Only these types are an answer; GitHub also reports timeouts per field. */
function lookupError({ message, type }: GraphQLError): FailedLookup {
  const answered = type === undefined || type === 'NOT_FOUND' || type === 'FORBIDDEN';
  return { ok: false, error: message, ...(answered ? {} : { noAnswer: 'failed' as const }) };
}

/** Run the lookups in batches. Once GitHub refuses a batch for the rate limit, the rest is not asked. */
async function runLookups(accessToken: string, lookups: PrLookup[], prFields: string, batchSize: number): Promise<Map<string, PrLookupResult>> {
  const results = new Map<string, PrLookupResult>();
  for (let start = 0; start < lookups.length; start += batchSize) {
    const batch = lookups.slice(start, start + batchSize);
    const { query, variables } = buildBatchQuery(batch, prFields);
    let body: GraphQLResponse;
    try {
      const response = await githubRequest(GITHUB_GRAPHQL_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query, variables }),
      }, { purpose: 'active-sessions:pr-readiness' });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`GitHub GraphQL API error ${response.status}: ${text.slice(0, 200)}`);
      }
      body = (await response.json()) as GraphQLResponse;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      if (err instanceof GitHubRateLimitError) {
        for (const l of lookups.slice(start)) results.set(prLookupKey(l), { ok: false, error, noAnswer: 'rate_limited' });
        break;
      }
      for (const l of batch) results.set(prLookupKey(l), { ok: false, error, noAnswer: 'failed' });
      continue;
    }

    const errorsByAlias = new Map<string, FailedLookup>();
    for (const e of body.errors ?? []) {
      if (typeof e.path?.[0] === 'string') errorsByAlias.set(e.path[0], lookupError(e));
      else errorsByAlias.set('*', { ok: false, error: e.message, noAnswer: 'failed' });
    }

    batch.forEach((lookup, i) => {
      const alias = `q${i}`;
      const value = body.data?.[alias];
      const error = errorsByAlias.get(alias) ?? (body.data ? undefined : errorsByAlias.get('*'));
      results.set(prLookupKey(lookup), error && !value ? error : { ok: true, pr: extractPr(lookup, value) });
    });
  }
  return results;
}

type PrWithReviews = Omit<RawPullRequest, 'commits'> & { commits: { nodes: Array<{ commit: { oid: string; committedDate?: string | null } }> } };

/** Add the checks of the head commit. GitHub's rate-limit errors are thrown, others become the result. */
async function withChecks(accessToken: string, pr: PrWithReviews): Promise<PrLookupResult> {
  try {
    const { contexts, separate } = await fetchCommitChecks(accessToken, pr.repository.nameWithOwner, pr.headRefOid, COPILOT_REVIEW_CHECK_NAME);
    const commit = {
      oid: pr.headRefOid,
      committedDate: pr.commits.nodes[0]?.commit.committedDate,
      statusCheckRollup: contexts.totalCount > 0 ? { state: rollupState(contexts.nodes), contexts } : null,
      checkSuites: { nodes: [{ checkRuns: { nodes: separate } }] },
    };
    return { ok: true, pr: { ...pr, commits: { nodes: [{ commit }] } } };
  } catch (err) {
    if (err instanceof GitHubRateLimitError) throw err;
    const error = err instanceof Error ? err.message : String(err);
    // Refused for this token: another one may be allowed to read the checks.
    const refused = err instanceof ChecksRequestError && (err.status === 403 || err.status === 404);
    return { ok: false, error, ...(refused ? {} : { noAnswer: 'failed' as const }) };
  }
}

/** Only used when GitHub has more checks than it lists. */
function rollupState(contexts: RawContext[]): string {
  const pending = contexts.some((c) => (c.__typename === 'CheckRun' ? c.status !== 'COMPLETED' : c.state === 'PENDING'));
  return pending ? 'PENDING' : 'SUCCESS';
}

/** The checks of these open PRs, a few at a time. Once a quota is used up, the rest is not asked. */
async function addChecks(accessToken: string, prs: Map<string, PrWithReviews>): Promise<Map<string, PrLookupResult>> {
  const results = new Map<string, PrLookupResult>();
  const queue = [...prs];
  const until = blockedUntil(accessToken, 'core');
  let refusal = until === null ? null : new GitHubRateLimitError('https://api.github.com', null, until - Date.now());
  const work = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [key, pr] = next;
      if (!refusal) {
        try {
          results.set(key, await withChecks(accessToken, pr));
          continue;
        } catch (err) {
          if (!(err instanceof GitHubRateLimitError)) throw err;
          refusal = err;
        }
      }
      results.set(key, { ok: false, error: refusal.message, noAnswer: 'rate_limited' });
    }
  };
  await Promise.all(Array.from({ length: CHECKS_CONCURRENCY }, work));
  return results;
}

/**
 * Resolve many PR lookups with as few GraphQL points as possible. Results are
 * keyed by {@link prLookupKey}. A lookup that GitHub rejects (e.g. repo not
 * accessible) yields `{ ok: false }` without failing the rest of the batch.
 *
 * Merged and closed PRs come without checks and reviews; so do open ones with
 * `details: false`, for callers that only need to know which PR it is.
 */
export async function fetchPullRequests(
  accessToken: string,
  lookups: PrLookup[],
  { details = true }: { details?: boolean } = {},
): Promise<Map<string, PrLookupResult>> {
  const unique = new Map<string, PrLookup>();
  for (const l of lookups) unique.set(prLookupKey(l), l);
  const results = await runLookups(accessToken, [...unique.values()], PR_SUMMARY_FIELDS, SUMMARY_BATCH_SIZE);

  // Several lookups can mean the same PR: ask for its details once.
  const open = new Map<string, PrLookup>();
  for (const [key, result] of results) {
    if (!result.ok || !result.pr) continue;
    const pr = result.pr;
    results.set(key, { ok: true, pr: { ...pr, commits: { nodes: [] }, reviewRequests: { nodes: [] }, reviews: { nodes: [] } } });
    if (details && pr.state === 'OPEN' && pr.id) open.set(pr.id, { kind: 'node', nodeId: pr.id });
  }
  if (open.size === 0) return results;

  const reviewed = await runLookups(accessToken, [...open.values()], PR_REVIEW_FIELDS, REVIEW_BATCH_SIZE);
  const stillOpen = new Map<string, PrWithReviews>();
  for (const [key, result] of reviewed) {
    // Merged or closed since the first query: its checks are not needed.
    if (result.ok && result.pr) {
      if (result.pr.state === 'OPEN') stillOpen.set(key, result.pr);
      else reviewed.set(key, { ok: true, pr: { ...result.pr, commits: { nodes: [] } } });
    }
  }
  const checked = await addChecks(accessToken, stillOpen);
  const refused = [...open.values()].filter((l) => {
    const result = checked.get(prLookupKey(l));
    return result?.ok === false && result.noAnswer === 'rate_limited';
  });
  for (const [key, result] of await runLookups(accessToken, refused, PR_REVIEW_AND_CHECK_FIELDS, REVIEW_AND_CHECK_BATCH_SIZE)) checked.set(key, result);
  for (const [key, result] of results) {
    const lookup = result.ok && result.pr?.id ? open.get(result.pr.id) : undefined;
    if (!lookup) continue;
    const found = checked.get(prLookupKey(lookup)) ?? reviewed.get(prLookupKey(lookup));
    // Without its checks an open PR would look ready, so it needs them or an error.
    results.set(key, found && (!found.ok || found.pr) ? found : { ok: false, error: 'GitHub returned no details for the PR', noAnswer: 'failed' });
  }
  return results;
}
