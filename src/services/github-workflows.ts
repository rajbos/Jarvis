// ── GitHub Actions workflow run fetching & caching ───────────────────────────
import type { Database as SqlJsDatabase } from 'sql.js';
import type { WorkflowRun, WorkflowJob, WorkflowRunSummary } from '../plugins/types';

import { currentApiBase } from './github-host';
import { githubRequest } from './github-api';
import { GitHubTimeoutError } from './github-fetch';
import { deleteOrphanedJobs } from './workflow-job-retention';

// Max log bytes to store per job — keeps the DB size manageable
const MAX_LOG_BYTES = 10000;
// Fallback split when the failing step's timestamp window can't be used:
// a short head for setup context, and a much larger tail since GitHub job
// logs put the actual error near the end, right before the job exits.
const HEAD_CONTEXT_BYTES = 1500;
const TAIL_CONTEXT_BYTES = MAX_LOG_BYTES - HEAD_CONTEXT_BYTES;
// ##[error] annotation lines are the highest-signal content in a log — stored
// separately so the agent context can lead with them.
const MAX_ERROR_HIGHLIGHT_BYTES = 3000;
// Only fetch logs for the most recent N failing runs per workflow
const MAX_FAILING_RUNS_FOR_LOGS = 5;

// GitHub job logs are timestamp-prefixed, e.g. "2026-09-08T10:14:10.1234567Z <text>".
const LOG_LINE_TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)\s/;

// ── GitHub API response shapes ────────────────────────────────────────────────

interface GitHubWorkflowRun {
  id: number;
  name: string;
  path: string;
  workflow_id: number;
  head_branch: string;
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_number: number;
  run_started_at: string;
  updated_at: string;
  html_url: string;
}

interface GitHubWorkflowJobStep {
  name: string;
  status: string;
  conclusion: string | null;
  number: number;
  started_at?: string | null;
  completed_at?: string | null;
}

interface GitHubWorkflowJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
  steps: GitHubWorkflowJobStep[];
}

export interface LogExtractionResult {
  excerpt: string;
  failingStepName: string | null;
  errorHighlights: string | null;
}

// ── Low-level GitHub API helpers ──────────────────────────────────────────────

async function githubGet<T>(url: string, accessToken: string): Promise<T> {
  const response = await githubRequest(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }, { purpose: 'workflows' });
  if (!response.ok) {
    throw new Error(`GitHub API error ${response.status}: ${url}`);
  }
  return response.json() as Promise<T>;
}

/**
 * Collect every GitHub `##[error]` annotation line — the highest-signal
 * lines available in a job log — into a short highlights block.
 */
function extractErrorHighlights(text: string): string | null {
  const lines = text.split('\n').filter((line) => line.includes('##[error]'));
  if (lines.length === 0) return null;
  const joined = lines.join('\n');
  return joined.length > MAX_ERROR_HIGHLIGHT_BYTES ? joined.slice(0, MAX_ERROR_HIGHLIGHT_BYTES) : joined;
}

/**
 * Slice the log down to just the lines that fall within the failing step's
 * timestamp window. Returns null when there is no failing step, or its
 * timestamps are missing/unusable/match nothing — callers should fall back
 * to a head+tail slice in that case.
 */
function extractFailingStepWindow(
  text: string,
  steps: GitHubWorkflowJobStep[],
): { excerpt: string; failingStepName: string } | null {
  const failingStep = steps.find((s) => s.conclusion === 'failure');
  if (!failingStep?.started_at || !failingStep?.completed_at) return null;

  const start = Date.parse(failingStep.started_at);
  const end = Date.parse(failingStep.completed_at);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;

  const matched: string[] = [];
  for (const line of text.split('\n')) {
    const m = LOG_LINE_TIMESTAMP.exec(line);
    if (!m) continue;
    const ts = Date.parse(m[1]);
    if (Number.isNaN(ts) || ts < start || ts > end) continue;
    matched.push(line);
  }
  if (matched.length === 0) return null;

  const windowed = matched.join('\n');
  return {
    excerpt: windowed.length > MAX_LOG_BYTES ? windowed.slice(0, MAX_LOG_BYTES) : windowed,
    failingStepName: failingStep.name,
  };
}

/**
 * Extract the region of a job log that actually contains the failure.
 * Prefers slicing to the failing step's timestamp window; falls back to a
 * head slice (setup context) plus a much larger tail slice (where the error
 * usually is) when step timestamps are missing or match no log lines.
 */
export function extractLogExcerpt(text: string, steps: GitHubWorkflowJobStep[]): LogExtractionResult {
  const errorHighlights = extractErrorHighlights(text);
  const windowed = extractFailingStepWindow(text, steps);
  if (windowed) {
    return { excerpt: windowed.excerpt, failingStepName: windowed.failingStepName, errorHighlights };
  }

  let excerpt: string;
  if (text.length <= MAX_LOG_BYTES) {
    excerpt = text;
  } else {
    const head = text.slice(0, HEAD_CONTEXT_BYTES);
    const tail = text.slice(-TAIL_CONTEXT_BYTES);
    excerpt = `${head}\n...[truncated]...\n${tail}`;
  }
  return { excerpt, failingStepName: null, errorHighlights };
}

/** Job logs can run to tens of MB, so they get longer than a normal API call. */
const JOB_LOG_TIMEOUT_MS = 2 * 60_000;

/**
 * Fetch a job's log file and extract the region that contains the failure.
 * GitHub redirects to a pre-signed URL; we follow it and read the stream.
 */
async function fetchJobLogExcerpt(
  accessToken: string,
  repoFullName: string,
  job: GitHubWorkflowJob,
): Promise<LogExtractionResult | null> {
  const logUrl = `${currentApiBase()}/repos/${repoFullName}/actions/jobs/${job.id}/logs`;
  const response = await githubRequest(logUrl, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'follow',
  }, { purpose: 'workflows:job-log', timeoutMs: JOB_LOG_TIMEOUT_MS });
  if (!response.ok) return null;
  const text = await response.text();
  if (!text) return null;
  return extractLogExcerpt(text, job.steps ?? []);
}

// ── Public fetch functions ────────────────────────────────────────────────────

/**
 * Fetch workflow runs for a repo created since `since` (ISO 8601 string).
 * Fetches up to 2 pages (100 runs) — sufficient for a 7-day window.
 */
export async function fetchWorkflowRuns(
  accessToken: string,
  repoFullName: string,
  since: string,
): Promise<GitHubWorkflowRun[]> {
  const runs: GitHubWorkflowRun[] = [];
  let url: string | null =
    `${currentApiBase()}/repos/${repoFullName}/actions/runs?per_page=50&created=>${since}`;
  let pages = 0;

  while (url !== null && pages < 2) {
    const currentUrl: string = url;
    const data = await githubGet<{ workflow_runs: GitHubWorkflowRun[]; total_count: number }>(
      currentUrl,
      accessToken,
    );
    runs.push(...data.workflow_runs);
    pages++;
    // Advance page if we got a full page, otherwise stop
    if (data.workflow_runs.length === 50) {
      url = currentUrl.includes('page=')
        ? currentUrl.replace(/page=\d+/, (m) => `page=${parseInt(m.split('=')[1]) + 1}`)
        : `${currentUrl}&page=2`;
    } else {
      url = null;
    }
  }

  return runs;
}

/**
 * Fetch failed jobs for a specific workflow run.
 */
export async function fetchWorkflowRunJobs(
  accessToken: string,
  repoFullName: string,
  runId: string,
): Promise<GitHubWorkflowJob[]> {
  const url = `${currentApiBase()}/repos/${repoFullName}/actions/runs/${runId}/jobs?per_page=30&filter=all`;
  const data = await githubGet<{ jobs: GitHubWorkflowJob[] }>(url, accessToken);
  // Return ALL jobs so the LLM can see which steps passed vs failed in each run
  return data.jobs;
}

// ── DB persistence ────────────────────────────────────────────────────────────

export function storeWorkflowRuns(
  db: SqlJsDatabase,
  repoFullName: string,
  runs: GitHubWorkflowRun[],
): void {
  // Remove stale cached runs for this repo before inserting fresh data
  db.run('DELETE FROM github_workflow_runs WHERE repo_full_name = ?', [repoFullName]);

  for (const r of runs) {
    db.run(
      `INSERT OR REPLACE INTO github_workflow_runs
        (id, repo_full_name, workflow_name, workflow_id, workflow_path, head_branch, head_sha, event,
         status, conclusion, run_number, run_started_at, updated_at, html_url, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      [
        String(r.id),
        repoFullName,
        r.name ?? null,
        String(r.workflow_id),
        r.path ?? null,
        r.head_branch ?? null,
        r.head_sha ?? null,
        r.event ?? null,
        r.status ?? null,
        r.conclusion ?? null,
        r.run_number ?? null,
        r.run_started_at ?? null,
        r.updated_at ?? null,
        r.html_url ?? null,
      ],
    );
  }

  deleteOrphanedJobs(db, repoFullName);
}

export function storeWorkflowJobs(
  db: SqlJsDatabase,
  repoFullName: string,
  runId: string,
  jobs: GitHubWorkflowJob[],
  logExcerpts: Map<string, LogExtractionResult>,
): void {
  for (const j of jobs) {
    const extracted = logExcerpts.get(String(j.id));
    db.run(
      `INSERT OR REPLACE INTO github_workflow_jobs
        (id, run_id, repo_full_name, name, status, conclusion,
         started_at, completed_at, log_excerpt, failing_step_name, error_highlights, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
      [
        String(j.id),
        runId,
        repoFullName,
        j.name ?? null,
        j.status ?? null,
        j.conclusion ?? null,
        j.started_at ?? null,
        j.completed_at ?? null,
        extracted?.excerpt ?? null,
        extracted?.failingStepName ?? null,
        extracted?.errorHighlights ?? null,
      ],
    );
  }
}

// ── High-level fetch + store ──────────────────────────────────────────────────

/**
 * Fetch and cache workflow runs + job details for a repo.
 * Fetches runs from the last 7 days, then for failing runs fetches job details
 * and log excerpts (capped at MAX_FAILING_RUNS_FOR_LOGS per workflow).
 */
export async function fetchAndStoreWorkflowData(
  db: SqlJsDatabase,
  accessToken: string,
  repoFullName: string,
): Promise<{ runsStored: number }> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const runs = await fetchWorkflowRuns(accessToken, repoFullName, since);
  storeWorkflowRuns(db, repoFullName, runs);

  // Group failing runs by workflow_id to limit log fetches
  const failingByWorkflow = new Map<string, GitHubWorkflowRun[]>();
  for (const r of runs) {
    if (r.conclusion === 'failure') {
      const key = String(r.workflow_id);
      if (!failingByWorkflow.has(key)) failingByWorkflow.set(key, []);
      failingByWorkflow.get(key)!.push(r);
    }
  }

  for (const [, failingRuns] of failingByWorkflow) {
    const toFetch = failingRuns.slice(0, MAX_FAILING_RUNS_FOR_LOGS);
    for (const run of toFetch) {
      const runId = String(run.id);
      const jobs = await fetchWorkflowRunJobs(accessToken, repoFullName, runId);
      const logExcerpts = new Map<string, LogExtractionResult>();

      for (const job of jobs) {
        if (job.conclusion === 'failure') {
          try {
            const result = await fetchJobLogExcerpt(accessToken, repoFullName, job);
            if (result) logExcerpts.set(String(job.id), result);
          } catch (err) {
            // One slow log must not cost the other runs and jobs.
            if (!(err instanceof GitHubTimeoutError)) throw err;
          }
        }
      }

      storeWorkflowJobs(db, repoFullName, runId, jobs, logExcerpts);
    }
  }

  return { runsStored: runs.length };
}

// ── Query helpers ─────────────────────────────────────────────────────────────

/**
 * Returns a structured workflow run summary for use in agent context assembly.
 * Shows the last 7 days of runs with associated failed job details.
 */
export function getWorkflowSummaryForRepo(
  db: SqlJsDatabase,
  repoFullName: string,
): WorkflowRunSummary {
  const runStmt = db.prepare(`
    SELECT id, repo_full_name, workflow_name, workflow_id, head_branch, head_sha,
           event, status, conclusion, run_number, run_started_at, updated_at, html_url, workflow_path, fetched_at
    FROM github_workflow_runs
    WHERE repo_full_name = ?
    ORDER BY run_started_at DESC
    LIMIT 50
  `);
  runStmt.bind([repoFullName]);

  const recentRuns: WorkflowRun[] = [];
  while (runStmt.step()) {
    recentRuns.push(runStmt.getAsObject() as unknown as WorkflowRun);
  }
  runStmt.free();

  const jobStmt = db.prepare(`
    SELECT id, run_id, repo_full_name, name, status, conclusion,
           started_at, completed_at, log_excerpt, failing_step_name, error_highlights, fetched_at
    FROM github_workflow_jobs
    WHERE repo_full_name = ?
    ORDER BY started_at ASC
  `);
  jobStmt.bind([repoFullName]);

  const jobsByRun: Record<string, WorkflowJob[]> = {};
  while (jobStmt.step()) {
    const job = jobStmt.getAsObject() as unknown as WorkflowJob;
    const key = job.run_id;
    if (!jobsByRun[key]) jobsByRun[key] = [];
    jobsByRun[key].push(job);
  }
  jobStmt.free();

  return {
    repo_full_name: repoFullName,
    total_runs: recentRuns.length,
    recent_runs: recentRuns,
    jobs_by_run: jobsByRun,
  };
}

/**
 * Create a GitHub issue in the given repo.
 * Returns the created issue's URL, number, and GraphQL node ID on success —
 * the node ID is needed by callers that go on to assign the Copilot coding
 * agent to the issue via the GraphQL API.
 */
export async function createGitHubIssue(
  accessToken: string,
  repoFullName: string,
  title: string,
  body: string,
  labels: string[],
): Promise<{ url: string; number: number; node_id: string }> {
  const response = await githubRequest(`${currentApiBase()}/repos/${repoFullName}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ title, body, labels }),
  }, { purpose: 'workflows:create-issue' });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Failed to create issue: HTTP ${response.status} — ${text.slice(0, 200)}`);
  }
  const data = (await response.json()) as { html_url: string; number: number; node_id: string };
  return { url: data.html_url, number: data.number, node_id: data.node_id };
}
