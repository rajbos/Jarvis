// ── Shared types used across plugins and the renderer shell ─────────────────

// This is the single source of truth for domain types.
// ── IPC error contract ───────────────────────────────────────────────────────
// The single failure shape used by IPC handlers that surface a distinguishable
// error to the renderer (as opposed to a success payload). Success payloads are
// NOT wrapped — a channel that succeeds still returns its data directly; only
// the failure path uses this shape.
export interface IpcErrorResponse {
  ok: false;
  error: string;
}
export function isIpcError(value: unknown): value is IpcErrorResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { error?: unknown }).error === 'string'
  );
}

export interface OAuthResult {

  error?: string;

  login?: string;

  name?: string;

  avatarUrl?: string;

  userCode?: string;

  verificationUri?: string;

  /** The main process already put `userCode` on the clipboard. */
  copied?: boolean;

}

export interface DiscoveryProgress {

  phase: string;

  orgsFound: number;

  reposFound: number;

  currentOrg?: string;

}

export interface OAuthStatus {

  authenticated: boolean;

  login?: string;

  avatarUrl?: string;

  /** Not authenticated: the stored sign-in whose token can't be decrypted any more. */
  unreadableLogin?: string | null;

  /** Not authenticated: the credential single-account features use instead. */
  fallback?: { login: string; source: 'oauth' | 'pat' | 'gh-cli' } | null;

}

export interface PatStatus {

  hasPat: boolean;

  /** true when GitHub rejected the stored token (401) — expired or revoked */

  expired?: boolean;

  login?: string;

  name?: string;

  avatarUrl?: string;

}

export interface OllamaModel {

  name: string;

  model: string;

  size: number;

  modified_at: string;

  details?: {

    family?: string;

    parameter_size?: string;

    quantization_level?: string;

  };

}

export interface OllamaStatus {

  available: boolean;

  baseUrl: string;

  models: OllamaModel[];

  error?: string;

}

export interface Org {

  login: string;

  repoCount: number;

  discoveryEnabled: boolean;

  /** More than 500 repos: skipped by discovery until approved. */
  largeOrg?: boolean;

  largeOrgApproved?: boolean;

  /** Explicit secrets scan choice; null = automatic (orgs up to 200 repos). */
  secretScanSetting?: boolean | null;

  /** Whether the org's repos are secrets-scanned, after applying the automatic rule. */
  secretScanEnabled?: boolean;

}

export interface OrgListResult {

  orgs: Org[];

  directRepoCount: number;

  starredRepoCount: number;

}

export interface NotificationCounts {

  perOrg: Record<string, number>;   // orgLogin → unread count

  perRepo: Record<string, number>;  // full_name → unread count

  total: number;

  starredTotal: number;

  fetchedAt: string | null;

  error?: string;

}

export interface StoredNotification {

  id: string;

  repo_full_name: string;

  repo_owner: string;

  subject_type: string;

  subject_title: string;

  subject_url: string | null;

  subject_actor_login: string | null;

  subject_actor_type: string | null;

  /** Web host the notification came from; absent or `github.com` for github.com. */
  host?: string;

  reason: string;

  unread: number;

  updated_at: string;

}

export interface Repo {

  name: string;

  full_name: string;

  description?: string;

  language?: string;

  private: boolean;

  fork: boolean;

  archived: boolean;

  default_branch?: string;

  last_pushed_at?: string;

  parent_full_name?: string;

  collaboration_reason?: string;

  /** Web host the repo lives on; absent or `github.com` for github.com. */
  host?: string;

}

export interface LocalRemote {

  name: string;

  url: string;

  githubRepoId?: number | null;

}

export type PruneReason = 'pr-merged' | 'pr-closed' | 'upstream-gone';

/** One thing the user can prune: a local branch, plus the idle worktree it is checked out in (if any). */
export interface PruneCandidate {
  /** Stable id: `<branch>@<sha>`. A branch that moved gets a new id and is no longer offered. */
  id: string;
  branch: string;
  sha: string;
  committedAt: string | null;
  reason: PruneReason;
  /** Human-readable explanation, e.g. "PR #12 merged". */
  detail: string;
  prNumber: number | null;
  prUrl: string | null;
  /** Linked worktree that will be removed together with the branch; null when only the branch is deleted. */
  worktreePath: string | null;
}

export interface PruneSkipped {
  branch: string;
  reason: string;
}

export interface PruneCandidates {
  repoPath: string;
  candidates: PruneCandidate[];
  /** Branches that were looked at but are kept, with the reason they are not offered. */
  skipped: PruneSkipped[];
  /** Whether PR state could be looked up on GitHub. Without it only "upstream gone" branches can be offered. */
  prLookup: 'ok' | 'partial' | 'unavailable' | 'no-github-remote';
  generatedAt: string;
}

export interface PruneResultItem {
  id: string;
  branch: string;
  sha: string;
  ok: boolean;
  error?: string;
  worktreeRemoved: boolean;
}

export interface PruneRequestItem {
  branch: string;
  sha: string;
}

export interface LocalRepo {

  id: number;

  localPath: string;

  name: string;

  remotes: LocalRemote[];

  discoveredAt: string;

  lastScanned: string | null;

  linkedGithubRepoId: number | null;

}

export interface ScanFolder {

  id: number;

  path: string;

  addedAt: string;

  repoCount?: number;

}

export interface RepoSecret {

  full_name: string;

  secret_name: string;

  scanned_at: string;

  /** GitHub timestamps; null/absent for rows scanned before age tracking. */
  created_at?: string | null;

  updated_at?: string | null;

  /** 1 when the repo is archived. */
  archived?: number | null;

}

export interface SecretFavorite {

  id: number;

  target_type: 'org' | 'repo';

  target_name: string;

  added_at: string;

}

export interface SecretsScanProgress {

  done: number;

  total: number;

  secretsFound: number;

}

export interface SecretsScanResult {

  scanned?: number;

  secretsFound?: number;

  errors?: string[];

  /** Repos in scope for secrets scanning. */
  eligible?: number;

  /** Repos still waiting for a (re)scan; the background task picks them up. */
  pending?: number;

  stoppedReason?: 'rate-limit' | 'done';

  error?: string;

}

/** Progress of the local file content index (jarvis-index.db) build. */
export interface LocalIndexProgress {
  phase: 'indexing' | 'embedding' | 'done';
  reposDone: number;
  reposTotal: number;
  filesIndexed: number;
  filesSkipped: number;
  currentRepo?: string;
  /** Embedding progress within the current repo (present while phase === 'embedding'). */
  embedding?: { done: number; total: number };
}
/** Ready-to-paste MCP client configuration for connecting to this Jarvis instance. */
export interface McpClientConfig {
  claudeDesktop: string;
  vscode: string;
  claudeCode: string;
  generic: { command: string; serverScriptPath: string; env: Record<string, string> };
  packaged: boolean;
  serverScriptExists: boolean;
  dbPath: string | null;
  indexPath: string | null;
  indexExists: boolean;
}
export interface LocalIndexStatus {
  running: boolean;
  progress: LocalIndexProgress | null;
  error: string | null;
  indexPath: string | null;
  status: {
    schemaVersion: number;
    repoCount: number;
    fileCount: number;
    contentCount: number;
    lastRunAt: string | null;
    embeddings: { model: string | null; chunkCount: number; fileCount: number } | null;
    repos: Array<{ localPath: string; name: string | null; fileCount: number; indexedAt: string | null; skippedReason: string | null }>;
  } | null;
}
export interface LocalScanProgress {

  phase: 'scanning' | 'done';

  foldersScanned: number;

  reposFound: number;

  /** Repos dropped because their `.git` is gone from disk. Absent on progress from older builds. */
  removed?: number;

  currentFolder?: string;

}

// ── Agent framework types ─────────────────────────────────────────────────────

export interface AgentDefinition {

  id: number;

  name: string;

  description: string;

  system_prompt: string;

  tools_allowed: string; // JSON array of IPC channel names

  created_at: string;

  updated_at: string;

}

export interface WorkflowRun {

  id: string;

  repo_full_name: string;

  workflow_name: string;

  workflow_id: string;

  workflow_path: string | null;

  head_branch: string;

  head_sha: string;

  event: string;

  status: string;

  conclusion: string | null;

  run_number: number;

  run_started_at: string;

  updated_at: string;

  html_url: string;

  fetched_at: string;

}

export interface WorkflowJob {

  id: string;

  run_id: string;

  repo_full_name: string;

  name: string;

  status: string;

  conclusion: string | null;

  started_at: string;

  completed_at: string | null;

  log_excerpt: string | null;

  failing_step_name: string | null;

  error_highlights: string | null;

  fetched_at: string;

}

export interface WorkflowRunSummary {

  repo_full_name: string;

  total_runs: number;

  recent_runs: WorkflowRun[];

  jobs_by_run: Record<string, WorkflowJob[]>; // run_id → jobs

}

export interface AgentFinding {

  id: number;

  session_id: number;

  finding_type: 'ignore' | 'investigate' | 'action_required';

  subject: string;

  reason: string;

  pattern: string | null;

  action_type: 'close_notifications' | 'create_issue' | 'clone_repo' | 'assign_copilot' | 'none';

  action_data: Record<string, unknown> | null;

  approved: number | null; // null = pending; 1 = approved; 0 = rejected

  approved_at: string | null;

  executed_at: string | null;

  execution_error: string | null;

}

export interface CopilotAvailabilityResult {
  available: boolean;
  reason?: 'repo_not_found_or_no_access' | 'not_enabled_or_no_seat' | 'api_error' | 'not_authenticated';
  detail?: string;
}
export interface AgentSession {

  id: number;

  agent_id: number;

  agent_name: string;

  scope_type: 'repo' | 'org' | 'global';

  scope_value: string;

  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

  started_at: string;

  completed_at: string | null;

  summary: string | null;

  findings: AgentFinding[];

  provider: string;
  model: string | null;
  parent_session_id: number | null;
  /** Cost in USD reported by the provider; null when it reports none (Ollama) or the run predates cost tracking. */
  cost_usd: number | null;
}
// Raw finding shape as emitted by an analysis provider (Ollama JSON block or
// the Claude Agent SDK's structured output) before it is persisted.
export interface RawFinding {
  subject?: string;
  finding_type?: string;
  reason?: string;
  pattern?: string | null;
  action_type?: string;
  action_data?: Record<string, unknown>;
}
export interface AgentJsonResult {
  summary?: string;
  findings?: RawFinding[];
}

// ── Dashboard types ───────────────────────────────────────────────────────────

export type HealthWarningKind =

  | 'branch-no-upstream'

  | 'no-remote'

  | 'has-notifications'

  | 'failed-workflows';

export interface HealthWarning {

  kind: HealthWarningKind;

  message: string;

}

export interface RepoHealthStatus {

  localRepoId: number;

  localPath: string;

  repoName: string;

  currentBranch: string | null;

  hasUpstream: boolean;

  upstreamRef: string | null;

  noRemote: boolean;

  remoteCount: number;

  notificationCount: number;

  linkedGithubRepo: string | null;

  failedWorkflowRuns: number;

  exists: boolean;

  /** ISO timestamp of the most recent local commit (from .git/logs/HEAD) */

  lastCommitAt: string | null;

  /** ISO timestamp of the most recent push to GitHub (from github_repos.last_pushed_at) */

  lastPushedAt: string | null;

  /** Key used to dismiss this repo from "Repos Needing Attention" */

  dismissKey?: string;

  /** true when the user dismissed this repo: its git warnings (no remote / no upstream) are muted */

  attentionDismissed?: boolean;

}

export type { CiHealthReport, CiWorkflowHealth } from '../services/ci-health';

export interface DashboardSummary {

  repos: RepoHealthStatus[];

  warnings: { repoId: number; warnings: HealthWarning[] }[];

  totalRepos: number;

  reposWithWarnings: number;

  totalNotifications: number;

  totalFailedRuns: number;

  generatedAt: string;

}

export interface FailedWorkflowRun {

  id: string;

  repo_full_name: string;

  workflow_name: string;

  head_branch: string;

  conclusion: string;

  run_started_at: string;

  html_url: string;

}

// ── GitHub rate limit types ───────────────────────────────────────────────────

export interface GitHubRateLimitResource {

  limit: number;

  remaining: number;

  reset: number; // unix timestamp

  used: number;

}

/** One rate-limit snapshot, used for the status-bar history chart. */

export interface GitHubRateLimitSample {

  at: number; // epoch ms

  buckets: Partial<Record<RateLimitBucketName, { remaining: number; limit: number }>>;

}

export type RateLimitBucketName = 'core' | 'graphql' | 'search';

// ── Stored usage history (status-bar history dialog) ─────────────────────────
/** What a stored usage series belongs to: a GitHub token's rate limits, Claude's windows, Copilot credits. */
export type UsageHistoryMetric = 'github-oauth' | 'github-pat' | 'claude' | 'copilot' | 'github-api-calls';

/** One poll: a value per series, with the ceiling it counts against (null = no known ceiling). */
export interface UsageHistorySample {
  at: number; // epoch ms
  series: Record<string, { value: number; limit: number | null }>;
}

/** One time slot of a downsampled history: lowest/highest/last value per series. */
export interface UsageHistorySlot {
  from: number; // epoch ms
  to: number; // epoch ms
  series: Record<string, { min: number; max: number; last: number; limit: number | null }>;
}

export interface UsageHistoryPoint {
  value: number;
  limit: number | null;
  at: number;
}

/** Stored history of one metric over a time range, for the zoomable history dialog. */
export interface UsageHistoryRange {
  metric: UsageHistoryMetric;
  start: number; // epoch ms
  end: number; // epoch ms
  /** Oldest stored sample for this metric, so the UI can say how far back data goes. */
  oldestAt: number | null;
  sampleCount: number;
  slotMs: number;
  slots: UsageHistorySlot[];
  /** Lowest and highest value per series within the range (as a share of the limit when there is one). */
  low: Record<string, UsageHistoryPoint>;
  high: Record<string, UsageHistoryPoint>;
}

/** Per-token rate limit status. `configured: false` means the token is not set up. */

export interface GitHubRateLimitSource {

  configured: boolean;

  resource: GitHubRateLimitResource | null;

  /**
   * Every bucket from `/rate_limit` (core, graphql, search, …). `resource` is
   * only `core`; GraphQL and search have their own quotas and can be exhausted
   * while core is untouched. `core` and `graphql` are the most used counter that
   * GitHub reported on real responses, when that has less left than `/rate_limit` says.
   */

  resources?: Record<string, GitHubRateLimitResource>;

  /** Snapshots from the last 2 hours, oldest first (in memory, reloaded from the database on start). */

  history?: GitHubRateLimitSample[];

  error?: string;

  /** Expiry date of the token, from the github-authentication-token-expiration response header (PAT only; null when the token does not expire) */

  tokenExpiresAt?: string | null;

  /** true when GitHub answered 401 — the token is expired or revoked */

  tokenExpired?: boolean;

}

export interface GitHubRateLimit {

  oauth: GitHubRateLimitSource;

  pat: GitHubRateLimitSource;

  fetchedAt: string; // ISO timestamp

  /** What Jarvis itself has been asking the API since it started (see services/github-api.ts). */
  apiCalls?: GitHubApiCallStats;

}

/** Jarvis-side tally of GitHub API calls, grouped by the feature that made them. */
export interface GitHubApiCallStats {
  /** Calls in the window. */
  total: number;
  /** Start of the window (epoch ms), or the app start when that is later — calls are only counted while Jarvis runs. */
  since: number;
  windowMs: number;
  byPurpose: Array<{ purpose: string; count: number }>;
  /** Per credential: `oauth` / `pat` are the status-bar tokens, `<source>:<account>` other accounts, `other` unlabelled, `none` unauthenticated. */
  byToken: Array<{ token: string; count: number }>;
  /** Busiest URL shapes, e.g. `GET /repos/{owner}/{repo}/pulls/{n}`. */
  byPattern: Array<{ purpose: string; token: string; method: string; pattern: string; count: number; lastUrl: string }>;
}

// ── Claude (Claude Code OAuth) types ──────────────────────────────────────────

/** Connection status of the Claude account link (via Claude Code credentials). */

export interface ClaudeStatus {

  connected: boolean;

  /** e.g. "pro", "max" — as reported by the credentials file. */

  subscriptionType?: string;

  /** Access-token expiry in ms since epoch. */

  expiresAt?: number;

  /** Where the active token came from. */

  source?: 'claude-code' | 'stored';

  error?: string;

}

/** One unified rate-limit window (5-hour or 7-day). */

export interface ClaudeRateLimitWindow {

  /** Fraction of the window consumed, 0..1 (null when not reported). */

  utilization: number | null;

  /** Unix timestamp (seconds) when the window resets. */

  reset: number | null;

  /** True when this window is currently exhausted. */

  limited: boolean;

}

/** Extra-usage (overage) spend for the billing period, from /api/oauth/usage. */
export interface ClaudeExtraUsage {
  enabled: boolean;
  /** Monthly spend cap in major currency units; null = unlimited/unknown. */
  monthlyLimit: number | null;
  used: number | null;
  /** Fraction of the monthly cap used, 0..1. */
  utilization: number | null;
  currency: string;
}
/** Prepaid Claude Code cloud session credits, from /api/oauth/usage. */
export interface ClaudeCloudCredits {
  /** Credits left, major currency units. */
  remaining: number | null;
  total: number | null;
  currency: string;
  /** Unix seconds when the credits expire. */
  expiresAt: number | null;
}
export interface ClaudeRateLimit {

  /** False when no Claude credentials are available at all. */

  configured: boolean;

  /** True when the account is currently rate limited (any window). */

  limited: boolean;

  /** Unix timestamp (seconds) when the binding limit lifts; null when not limited. */

  resetAt: number | null;

  retryAfterSec: number | null;

  fiveHour: ClaudeRateLimitWindow | null;

  sevenDay: ClaudeRateLimitWindow | null;
  extraUsage?: ClaudeExtraUsage | null;
  cloudCredits?: ClaudeCloudCredits | null;

  error?: string;

  fetchedAt: string; // ISO timestamp

}
// ── GitHub Copilot AI credit usage types ─────────────────────────────────────
export interface CopilotModelUsage {
  model: string;
  credits: number;
}
/** Copilot AI credit usage for the current calendar month (UTC) vs the user's budget. */
export interface CopilotUsage {
  /** False when no GitHub CLI login, OAuth token or PAT is available. */
  configured: boolean;
  /**
   * Which token produced the data: the GitHub CLI's (`gh auth token`, via the
   * internal quota endpoint VS Code uses — covers org/enterprise seats), or the
   * linked OAuth token / PAT (public billing report — personal plans only).
   */
  source?: 'gh-cli' | 'oauth' | 'pat';
  login?: string;
  /** True when the latest check only got partial data, so an earlier reading is shown instead. */
  stale?: boolean;
  /** Copilot plan reported by the quota endpoint (e.g. `enterprise`, `pro`). */
  plan?: string;
  /** Credits included in the plan this period (quota endpoint only); null when unknown/unlimited. */
  entitlementCredits?: number | null;
  year: number;
  /** 1-12 */
  month: number;
  /** Unix seconds — when the monthly usage resets (1st of next month, UTC). */
  resetsAt: number;
  /** Total AI credits consumed this month (included + billed). */
  creditsUsed: number;
  includedCreditsUsed: number;
  billedCredits: number;
  billedAmountUsd: number;
  byModel: CopilotModelUsage[];
  /** Monthly budget in AI credits, as set in Settings; null when unset. */
  budgetCredits: number | null;
  /** Linear projection of month-end usage; null early in the month. */
  projectedCredits: number | null;
  /** True when the token lacks billing access (needs the `user` scope). */
  missingScope?: boolean;
  /** Whether the stored OAuth grant lists the `user` scope. */
  oauthHasUserScope?: boolean;
  error?: string;
  fetchedAt: string; // ISO timestamp
  /** Every GitHub API answer this check received, in request order — shown in the flyout's debug view. */
  rawResponses?: CopilotRawResponse[];
}

/** One raw GitHub API answer behind a {@link CopilotUsage}. */
export interface CopilotRawResponse {
  /** Request path, without host or token. */
  endpoint: string;
  /** HTTP status; 0 when the request never got an answer. */
  status: number;
  /** Parsed JSON body, or the body text when it was not JSON. */
  body: unknown;
}

// ── Multiple GitHub accounts ──────────────────────────────────────────────────
/** A GitHub account Jarvis can act as. */
export interface GitHubAccountInfo {
  /** Account id used everywhere: the bare login on github.com, `login@host` on GHE.com. */
  id: string;
  /** Web host the account lives on: `github.com` or `<subdomain>.ghe.com`. */
  host: string;
  login: string;
  avatarUrl: string | null;
  /** The account every single-account feature (notifications, agents, status bar) uses. Always on github.com. */
  isPrimary: boolean;
  /** How Jarvis can authenticate as it: Jarvis OAuth sign-in, PAT, and/or the GitHub CLI. */
  sources: Array<'oauth' | 'pat' | 'gh-cli'>;
  /** The account `gh` currently uses by default on its host. */
  ghActive: boolean;
  /**
   * The Jarvis sign-in is stored but its token can't be decrypted (the encryption
   * key changed). Jarvis falls back to the account's PAT or GitHub CLI token
   * until the user signs in again.
   */
  signInUnreadable?: boolean;
}

export interface GitHubAccountUsage {
  account: GitHubAccountInfo;
  usage: CopilotUsage;
}

/** Which account serves an owner (`scope: 'owner'`) or one repository (`'repo'`). */
export interface GitHubAccountAssignment {
  scope: 'owner' | 'repo';
  /** Lowercase owner, or lowercase owner/repo; prefixed with the host off github.com (`corp.ghe.com/acme`). */
  key: string;
  /** Account id. */
  login: string;
  /** `manual` is the user's choice; `git-config` was imported from git's credential settings. */
  source: 'manual' | 'git-config';
}

// ── Active agent sessions + PR review readiness types ─────────────────────────
/** Which AI coding agent drives a session. */
export type AgentProvider = 'copilot' | 'claude' | 'mistral-vibe' | 'other';
/** Where the session runs: on this machine, in GitHub's cloud, or in Agent of Empires (possibly on another machine). */
export type AgentSessionOrigin = 'local' | 'cloud' | 'aoe';
export type AgentActivity =
  | 'working'
  | 'idle'
  | 'waiting_for_user'
  | 'queued'
  | 'completed'
  | 'failed'
  | 'unknown';
/** Traffic-light colour for a single readiness stage. */
export type ReadinessLight = 'green' | 'amber' | 'red' | 'grey';
export interface ActiveAgentSession {
  /** Stable key, unique across sources: `${origin}:${provider}:${sessionId}`. */
  key: string;
  provider: AgentProvider;
  origin: AgentSessionOrigin;
  /** Human-readable client, e.g. "Copilot app", "Copilot CLI", "Claude Code", "Copilot cloud agent". */
  client: string;
  sessionId: string;
  title: string | null;
  cwd: string | null;
  repoFullName: string | null;
  branch: string | null;
  activity: AgentActivity;
  startedAt: string | null;
  updatedAt: string | null;
  /** Copilot cloud task id (cloud tasks, or local sessions mirrored as remote-steerable tasks). */
  cloudTaskId?: string | null;
  /** Individual cloud-agent sessions inside the cloud task (usage per session). */
  cloudSessions?: import('../services/copilot-agent-tasks').CloudTaskSession[];
  pid?: number | null;
  /** PR the agent itself reported creating/opening (e.g. Claude Code `pr-link` transcript entries). */
  /** False when the session's local branch exists on no remote (never pushed) — a signal the work is not on GitHub yet. */
  branchPushed?: boolean | null;
  linkedPr?: { repoFullName: string; number: number } | null;
  /** Local sessions: the transcript / event log the session writes to. */
  sessionFile?: string | null;
  /** Token usage and cost: read from `sessionFile` for local sessions, sent by the sessions API for Agent of Empires. */
  localUsage?: LocalSessionUsage | null;
  /** Claude Code: how the session was started (`claude-desktop` for the desktop app, `cli` for a terminal). */
  entrypoint?: string | null;
  /** The session accepts messages now, so a prompt can be delivered into it (Copilot CLI, Agent of Empires). */
  steerable?: boolean;
  /** Agent of Empires: its machine did not answer, so this is the last known state. */
  offline?: boolean;
  /** Agent of Empires: web address of the session, when the sessions API reports one. */
  aoeUrl?: string | null;
  /**
   * Mistral Vibe: the session that started this one (its `spawned_by_session_id`), when it is
   * still around. A follow-up prompt goes to that orchestrator, which steers this session.
   */
  orchestrator?: { sessionId: string; title: string | null } | null;
}
/** Usage of a local or Agent of Empires session, from the ai-engineering-fluency session parser. */
export interface LocalSessionUsage {
  /** Model with the most tokens in the session. */
  primaryModel: string | null;
  models: string[];
  totalTokens: number;
  /** Exact GitHub Copilot billing in AI credits; null when the log has none (e.g. Claude Code). */
  credits: number | null;
  /**
   * Estimated USD at the provider's API rates (Copilot rates for Copilot sessions); null when
   * the parser has no price for the session's models (e.g. a model newer than its price table).
   */
  estimatedUsd: number | null;
  /** Agent of Empires: when its machine calculated this. */
  updatedAt?: string;
  /** Agent of Empires: the same per UTC day. */
  days?: Array<{ date: string; totalTokens: number; estimatedUsd: number | null }>;
}
/** One UTC day of an `AoePrCost`. */
export interface AoePrCostDay {
  date: string;
  totalTokens: number;
  /** Estimated token cost in USD; null when none of the tokens has a known price. */
  estimatedUsd: number | null;
  /** Tokens that are not in `estimatedUsd`. */
  unpricedTokens: number;
  /** Share of the VM costs, per currency. Empty: not known for this day. Null: no VM. */
  vm: Array<{ currency: string; amount: number }> | null;
  /** Azure could still report more when these VM costs were last read. */
  vmIncomplete: boolean;
}
/** What a PR cost in Agent of Empires, over all sessions that worked on it, deleted ones included. */
export interface AoePrCost {
  sessionCount: number;
  /** Latest first. */
  days: AoePrCostDay[];
}
export interface ReadinessStage {
  light: ReadinessLight;
  /** Short label rendered next to the light, e.g. "Running 2/7". */
  label: string;
  /** Longer explanation for the tooltip. */
  detail: string;
  /** True when this stage currently prevents the PR from being ready for human review. */
  blocking: boolean;
}
export type CopilotReviewStatus = 'not_requested' | 'requested' | 'in_progress' | 'completed' | 'errored' | 'stale';
export interface PrCheckDetail {
  id: string | null;
  name: string;
  kind: 'check_run' | 'status';
  status: string;
  conclusion: string | null;
  outcome: 'pending' | 'passed' | 'failed' | 'unknown';
  url: string | null;
  workflowPath: string | null;
  runId: number | null;
  runAttempt: number | null;
  runUrl: string | null;
}
/** Review comments placed after the last push, in threads that are not resolved. */
export interface PrNewComments {
  count: number;
  authors: string[];
  /** The oldest of them. */
  url: string;
}
export interface PrReadiness {
  repoFullName: string;
  prNumber: number;
  title: string;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headSha: string;
  headRef: string;
  /** Base branch; null when the lookup did not return it. */
  baseRef?: string | null;
  baseSha?: string | null;
  /** Merge state against the base branch: CONFLICTING needs a human or an agent before it can merge. */
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  checks: ReadinessStage & {
    total: number; pending: number; failed: number; passed: number; failedNames?: string[];
    details?: PrCheckDetail[];
    /** False for older snapshots, unrecognised states or a truncated check-context page. */
    detailsComplete?: boolean;
  };
  copilotReview: ReadinessStage & { status: CopilotReviewStatus };
  /** Open PR where every gating stage has finished — ready for a human reviewer. */
  ready: boolean;
  waitingOn: Array<'checks' | 'copilot_review'>;
  /** Only for information, like the agent light. Absent when there are none, or when they could not be read. */
  newComments?: PrNewComments;
  checkedAt: string;
}
export type ActiveSessionVerdict = 'ready' | 'waiting' | 'no_pr' | 'stale' | 'merged' | 'closed';
export interface ActiveSessionEntry {
  session: ActiveAgentSession;
  agent: ReadinessStage;
  pr: PrReadiness | null;
  prError?: string | null;
  /** Account id the PR was looked up with (each repo uses the account assigned to it). */
  prAccount?: string | null;
  verdict: ActiveSessionVerdict;
  verdictLabel: string;
  /** Agent of Empires sessions with a PR: what that PR cost so far. */
  prCost?: AoePrCost | null;
}
export interface ActiveSessionSourceStatus {
  ok: boolean;
  count: number;
  /** Items found but left out of the list (e.g. finished cloud tasks whose PR is merged/closed). */
  hidden?: number;
  skipped?: boolean;
  /** The source did not answer; the entries are the last known ones. */
  offline?: boolean;
  /** Not reachable, but Jarvis can start the VM, or only connect the VPN. */
  startable?: 'vm' | 'vpn';
  error?: string;
}
/** Result of one call to the Agent of Empires sessions API. */
export interface AoeConnection {
  /** `offline` is normal: the machine is off or the VPN is down. */
  state: 'connected' | 'offline' | 'token_refused' | 'error';
  sessionCount?: number;
  error?: string;
}
/** Agent of Empires setup as the renderer may know it: whether there is a token, never the token. */
export interface AoeStatus extends Omit<AoeConnection, 'state'> {
  state: AoeConnection['state'] | 'not_configured' | 'token_missing' | 'url_not_allowed';
  url: string | null;
  hasToken: boolean;
  /** Azure resource ID of the VM that Jarvis may start. */
  vm?: string;
  /** Windows VPN connection that Jarvis may connect. */
  vpn?: string;
}
/** The Azure VM of Agent of Empires, for the status bar. */
export interface AoeVmStatus {
  name: string;
  /** Power state as Azure names it (`running`, `deallocated`, …); null when it could not be read. */
  power: string | null;
  error?: string;
  checkedAt: string;
}
/** Costs in one currency. The lists follow `AoeVmCosts.days`; null means that Azure reported nothing for that day. */
export interface AoeVmCostTable {
  currency: string;
  resources: Array<{ kind: string; name: string; costs: Array<number | null> }>;
  totals: Array<number | null>;
}
/** Daily costs of the VM's resource group. With an error, the tables hold the last known costs, if any. */
export interface AoeVmCosts {
  /** UTC days, oldest first. `incomplete`: Azure may still report more for it. */
  days: Array<{ date: string; incomplete: boolean }>;
  tables: AoeVmCostTable[];
  fetchedAt: string | null;
  error?: string;
  /** Jarvis does not ask Azure again before this time. */
  retryAt?: string;
}
/** What starting the Agent of Empires machine is doing: the VM, the VPN, or waiting for the sessions API. */
export type AoeStartStep = 'vm' | 'vpn' | 'api';
/** The repositories on the Agent of Empires machine, in which a session can start. */
export interface AoeRepositories {
  /** `outdated`: the API on the machine cannot start sessions yet. `offline` and `error` come with the last known repositories. */
  state: 'ok' | 'offline' | 'outdated' | 'error' | 'not_configured';
  repositories: string[];
  /** Not reachable, but Jarvis can start the VM, or only connect the VPN. */
  startable?: 'vm' | 'vpn';
  error?: string;
}
export interface AoeStartSessionInput {
  repository: string;
  prompt: string;
  title: string;
  /** UUID of this attempt. A retry with the same one never starts a second session. */
  attemptId: string;
}
export type AoeStartSessionResult =
  | { ok: true; id: string; url: string | null }
  /** `uncertain`: the session may have started. */
  | { ok: false; error: string; uncertain?: true };
/** Follow-up a user can hand to an agent session (see services/agent-actions.ts). */
export type AgentActionKind = 'open' | 'nudge' | 'fix_checks' | 'resolve_conflicts';
export type AgentActionResult =
  | { ok: true; kind: 'deep-link' | 'terminal' | 'pr-comment' | 'session-message' | 'clipboard'; message: string; prompt: string | null }
  | { ok: false; error: string };
export interface ActiveSessionsSnapshot {
  entries: ActiveSessionEntry[];
  sources: {
    copilotLocal: ActiveSessionSourceStatus;
    claudeLocal: ActiveSessionSourceStatus;
    mistralVibeLocal: ActiveSessionSourceStatus;
    copilotCloud: ActiveSessionSourceStatus;
    aoe: ActiveSessionSourceStatus;
  };
  readyCount: number;
  refreshedAt: string;
}

// ── Browser Companion types ───────────────────────────────────────────────────

export interface BrowserSkill {

  id: number;

  name: string;

  description: string;

  start_url: string;

  instructions: string;

  extract_selector: string;

  /** Minutes between unattended runs; null = never scheduled. */

  interval_minutes: number | null;

  created_at: string;

  updated_at: string;

}

export interface BrowserSkillRun {

  id: number;

  skill_id: number;

  skill_name: string;

  status: 'pending' | 'running' | 'completed' | 'failed';

  started_at: string;

  completed_at: string | null;

  extracted_data: unknown;

  error: string | null;

}

export interface BrowserCompanionStatus {

  running: boolean;

  port: number;

  connectedClients: number;

}

// ── OneNote types ─────────────────────────────────────────────────────────────

export interface OneNotePageContent {

  /** 1-based page index within the section file. */

  pageIndex: number;

  /** Sub-page depth: 1 = top-level, 2 = sub-page, 3 = sub-sub-page. */

  pageLevel: number;

  /** Best-effort page title (may be empty for untitled pages). */

  title: string;

  /** Best-effort page date string (e.g. "Thursday, September 25, 2025"). */

  date: string;

  /** ISO 8601 last-modified, or YYYY-MM-DD from title. Empty if unknown. */

  lastModified: string;

  /** All body text found in this page, joined with spaces. */

  content: string;

}

export interface OneNoteSectionContent {

  /** Human-readable name derived from the filename (without extension). */

  sectionName: string;

  /** Absolute path of the source `.one` file. */

  filePath: string;

  /** Number of pages found in this section. */

  pageCount: number;

  /** Per-page content. */

  pages: OneNotePageContent[];

  /** Full concatenated text — convenient for whole-section RAG. */

  textContent: string;

}

// ── OneNote cache types ───────────────────────────────────────────────────────
export interface OneNoteCachedPage {
  /** 1-based page index within the section file. */
  pageIndex: number;
  /** Sub-page depth: 1 = top-level, 2 = sub-page, 3 = sub-sub-page. */
  pageLevel: number;
  /** Page title extracted from OneNote. */
  pageTitle: string;
  /** Page date string (e.g. ISO datetime from OneNote metadata). */
  pageDate: string;
  /** ISO 8601 last-modified timestamp, or YYYY-MM-DD from title prefix. Empty if unknown. */
  pageLastModified: string;
  /** Full text content of the page. */
  pageContent: string;
  /** last_modified of the source file at time of caching. */
  fileLastModified: string | null;
  /** Whether content was read via OneNote COM or binary extraction. */
  readSource: 'com' | 'binary';
  /** When this page was cached. */
  cachedAt: string;
}
export interface OneNoteCacheGroupResult {
  /** Number of files that were re-read and cached (stale or new). */
  filesProcessed: number;
  /** Total pages written to cache. */
  pagesCached: number;
  /** Files skipped because the cache was already up-to-date. */
  filesSkipped: number;
  /** Per-file errors (non-fatal — other files continue). */
  errors: Array<{ relativePath: string; error: string }>;
}
export interface OneNoteGroupCachePage {
  relativePath: string;
  sectionName: string;
  pageIndex: number;
  pageLevel: number;
  pageTitle: string;
  /** ISO 8601 last-modified from OneNote, or YYYY-MM-DD from title. Empty if unknown. */
  pageLastModified: string;
  pageDate: string;
  readSource: 'com' | 'binary';
  cachedAt: string;
}
// ── URL shortcut types ────────────────────────────────────────────────────────

export interface UrlShortcutInfo {

  /** Raw URL from the shortcut file. */

  url: string;

  /** True when the URL appears to be a OneNote notebook link. */

  isOneNote: boolean;

  /** True when the URL points to SharePoint (content requires Graph API). */

  isSharePoint: boolean;

}

// ── OneDrive types ────────────────────────────────────────────────────────────

export interface OnedriveRoot {

  id: number;

  path: string;

  label: string;

  addedAt: string;

}

export interface OnedriveFolderInfo {

  id: number;

  groupId: number;

  rootId: number;

  rootLabel: string;

  rootPath: string;

  status: 'found' | 'not_found';

  folderPath: string | null;

  fileCount: number;

  lastScanned: string | null;

  discoveredAt: string;

}

export interface OnedriveFile {

  id: number;

  folderId: number;

  name: string;

  extension: string | null;

  relativePath: string;

  lastModified: string | null;

  sizeBytes: number | null;

  scannedAt: string;

}

// ── Groups types ──────────────────────────────────────────────────────────────

export interface Group {

  id: number;

  name: string;

  createdAt: string;

  updatedAt: string;

  localRepoCount: number;

  githubRepoCount: number;

  fileCount: number;

  ruddrProjectNames: string[];

}

export interface RuddrBudget {

  ok: boolean;

  actualBillableHours?: string | null;

  actualNonBillableHours?: string | null;

  actualTotalHours?: string | null;

  budget?: string | null;

  budgetLeft?: string | null;

  projectUrl?: string;

  note?: string | null;

  cloudFolderUrl?: string | null;

  /**
   * True when the Ruddr pages were readable but no budget figures were found —
   * most likely a Ruddr DOM change. The dashboard explains the situation
   * instead of showing a misleading "No budget set".
   */
  scrapeBroken?: boolean;

  error?: string;

  /** ISO timestamp of the scrape this data came from (null when unknown). */

  fetchedAt?: string | null;

  /** True when the payload was served from the cache rather than a fresh scrape. */

  cached?: boolean;

  /** True when the cached data is older than the refresh window. */

  stale?: boolean;

  /** Set when cached data was returned because a refresh attempt failed. */

  refreshError?: string;

}

export interface RuddrProjectMatch {

  name: string;

  path: string;

  score: number;

}
export interface RuddrProjectInfo {
  name: string;
  path: string;
  note: string | null;
  cloudFolderUrl: string | null;
}

// ── Ruddr hours cache ─────────────────────────────────────────────────────────
export interface RuddrHoursStatus {
  running: boolean;
  weeksCached: number;
  /** Monday of the oldest / newest successfully cached week. */
  oldestWeek: string | null;
  newestWeek: string | null;
  erroredWeeks: number;
  /** True once the backwards crawl has reached its end. */
  backfillDone: boolean;
  lastRunAt: string | null;
  lastError: string | null;
  /** Ruddr showed a login page on the last run; discovery pauses until the user logs in. */
  loginRequired: boolean;
  /** The browser extension does not know fetch-ruddr-week-entries yet and needs reloading. */
  extensionOutdated: boolean;
}

export interface RuddrHoursDayRow {
  date: string;
  projectPath: string;
  projectName: string;
  clientName: string | null;
  /** Ruddr task path, '' when the row has no task. */
  taskPath: string;
  taskName: string | null;
  minutes: number;
}

export interface RuddrHoursWeek {
  weekStart: string;
  fetchedAt: string | null;
  status: 'ok' | 'error' | null;
  error: string | null;
  totalMinutes: number;
  approvedMinutes: number;
  rows: RuddrHoursDayRow[];
  /** The individual Ruddr entries behind the rows, with their notes. */
  entries: RuddrHoursEntry[];
}

export interface RuddrHoursEntry {
  id: string;
  date: string;
  projectPath: string;
  taskPath: string;
  minutes: number;
  notes: string | null;
  statusId: string | null;
}

export interface RuddrHoursGroupTotals {
  weekMinutes: number;
  last4WeeksMinutes: number;
  totalMinutes: number;
  lastDate: string | null;
}

export interface RuddrHoursSummary {
  ok: boolean;
  status: RuddrHoursStatus;
  /** Keyed by group id. */
  groups: Record<number, RuddrHoursGroupTotals>;
  /** Projects with logged hours that are not linked to any group. */
  unlinked: Array<{ projectName: string; projectPath: string; clientName: string | null; totalMinutes: number; lastDate: string }>;
  /** Projects without a group that the user chose to hide from that list. */
  hidden: Array<{ projectName: string; projectPath: string; clientName: string | null; totalMinutes: number; lastDate: string }>;
}
// ── Auto-dismiss types ────────────────────────────────────────────────────────
export type AutoDismissReason =
  | 'recovered_workflow'
  | 'closed_pr_dependabot'
  | 'closed_pr_merged_me'
  | 'closed_pr_closed_me'
  | 'closed_issue_me'
  | 'closed_issue_via_pr'
  | 'closed_issue_collab_pr'
  | 'deleted_branch';
export interface AutoDismissLogInput {
  notification_id: string;
  reason: AutoDismissReason;
  repo_full_name: string | null;
  subject_title: string | null;
  subject_type: string | null;
}
export interface AutoDismissLogEntry {
  id: number;
  notification_id: string;
  dismissed_at: string;
  reason: AutoDismissReason;
  repo_full_name: string | null;
  subject_title: string | null;
  subject_type: string | null;
}
export interface AutoDismissStats {
  daily: { period: string; count: number }[];
  weekly: { period: string; count: number }[];
  monthly: { period: string; count: number }[];
  /** Dismissals on the user's local calendar day. */
  today: number;
  /** Today's dismissals per reason, largest first. */
  todayByReason: { reason: string; count: number }[];
  thisWeek: number;
}

export interface GroupLocalRepoMember {

  id: number;

  localPath: string;

  name: string;

  addedAt: string;

}

export interface GroupGithubRepoMember {

  id: number;

  fullName: string;

  name: string;

  addedAt: string;

}

export interface GroupDetail {

  id: number;

  name: string;

  createdAt: string;

  updatedAt: string;

  localRepos: GroupLocalRepoMember[];

  githubRepos: GroupGithubRepoMember[];

  onedriveFolders: OnedriveFolderInfo[];

}

// ── Jarvis preload API contract ───────────────────────────────────────────────

// This augments the global Window type so all plugin components get full

// type-checking on window.jarvis calls without re-declaring it everywhere.

import type { DiagnosticReport as DiagnosticReportPayload } from '../types/ipc-payloads';
import type { FileSearchHit } from '../services/local-file-index';
import type { SemanticHit } from '../services/semantic-search';
import type { NotificationDigest, DigestRepoGroup, DigestPrRow, PrCheckStatus, CheckLight } from '../services/notification-digest';

export type { FileSearchHit, SemanticHit, NotificationDigest, DigestRepoGroup, DigestPrRow, PrCheckStatus, CheckLight };

export type { OnboardingStatus } from '../agent/onboarding';

import type {

  AgentSessionStartingPayload,

  AgentAnalysisCompletePayload,

  AgentPhase2ErrorPayload,

  AgentSessionCompletePayload,

  AgentSessionErrorPayload,

  AgentSessionCancelledPayload,

  AgentDebugContextPayload,
  NewRuddrProjectsPayload,
  BrowserExtensionConnectedPayload,
  UpdateState,

} from '../types/ipc-payloads';

export type {

  AgentSessionStartingPayload,

  AgentAnalysisCompletePayload,

  AgentPhase2ErrorPayload,

  AgentSessionCompletePayload,

  AgentSessionErrorPayload,

  AgentSessionCancelledPayload,

  AgentDebugContextPayload,
  BrowserExtensionEventPayload,
  NewRuddrProjectsPayload,
  BrowserExtensionConnectedPayload,
  UpdateState,
  DiagnosticReport,

} from '../types/ipc-payloads';

export type BackgroundTaskRunStatus = 'success' | 'failed' | 'skipped';
export interface BackgroundTaskRunRecord {
  taskId: string;
  status: BackgroundTaskRunStatus;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  result?: unknown;
  error?: string;
}
export interface BackgroundTaskStatus {
  id: string;
  label: string;
  running: boolean;
  intervalMs?: number;
  initialDelayMs?: number;
  nextRunAt?: string;
  lastStartedAt?: string;
  lastFinishedAt?: string;
  lastDurationMs?: number;
  lastStatus?: BackgroundTaskRunStatus;
  lastError?: string;
  lastResult?: unknown;
}
export interface AutoDismissRunResult {
  steps: Array<{ id: string; label: string; dismissed: number }>;
  total: number;
}
export interface AutoDismissCompletePayload {
  result: AutoDismissRunResult;
  logEntries: AutoDismissLogInput[];
}
export interface JarvisApi {

  startPatDiscovery(): Promise<{ started?: boolean; error?: string } | IpcErrorResponse>;

  startOAuthDiscovery(): Promise<{ ok: boolean }>;

  savePat(pat: string): Promise<{ ok: boolean; error?: string }>;

  deletePat(): Promise<{ ok: boolean; error?: string }>;

  getPatStatus(): Promise<PatStatus | IpcErrorResponse>;

  openSettings(): Promise<void>;

  onPatExpired(cb: () => void): () => void;

  onOAuthExpired(cb: () => void): () => void;

  onPatStatusChanged(cb: () => void): () => void;

  logout(): Promise<{ ok: boolean; error?: string }>;

  checkOllama(): Promise<OllamaStatus>;

  getSelectedOllamaModel(): Promise<string | null | IpcErrorResponse>;

  setSelectedOllamaModel(modelName: string): Promise<{ ok: boolean }>;

  sendChatMessage(messages: Array<{ role: string; content: string }>): Promise<{ ok: boolean }>;

  abortChat(): Promise<{ ok: boolean }>;

  loadChatHistory(): Promise<Array<{ role: 'user' | 'assistant'; content: string; display?: string }> | IpcErrorResponse>;

  saveChatHistory(messages: Array<{ role: 'user' | 'assistant'; content: string; display?: string }>): Promise<{ ok: boolean }>;

  clearChatHistory(): Promise<{ ok: boolean }>;

  onChatToken(cb: (token: string) => void): () => void;

  onChatDone(cb: () => void): () => void;

  onChatError(cb: (err: string) => void): () => void;

  startGitHubOAuth(opts?: { additional?: boolean }): Promise<OAuthResult>;

  cancelGitHubOAuth(): Promise<{ ok: boolean }>;

  getGitHubOAuthStatus(): Promise<OAuthStatus | IpcErrorResponse>;

  getDiscoveryStatus(): Promise<{ running: boolean; progress?: DiscoveryProgress }>;

  listOrgs(): Promise<OrgListResult | IpcErrorResponse>;

  setOrgEnabled(orgLogin: string, enabled: boolean): Promise<void>;

  approveLargeOrg(orgLogin: string, approved: boolean): Promise<void>;

  searchRepos(query: string): Promise<Repo[] | IpcErrorResponse>;

  listReposForOrg(orgLogin: string | null): Promise<Repo[] | IpcErrorResponse>;

  listStarred(): Promise<Repo[] | IpcErrorResponse>;

  openUrl(url: string): Promise<void>;

  fetchNotifications(): Promise<NotificationCounts>;

  getNotificationCounts(): Promise<NotificationCounts | IpcErrorResponse>;

  fetchNotificationsForOwner(owner: string): Promise<NotificationCounts>;

  fetchNotificationsForRepo(repoFullName: string): Promise<NotificationCounts>;

  listNotificationsForRepo(repoFullName: string): Promise<StoredNotification[] | IpcErrorResponse>;

  listNotificationsForOwner(owner: string): Promise<StoredNotification[] | IpcErrorResponse>;

  listNotificationsForStarred(): Promise<StoredNotification[] | IpcErrorResponse>;

  dismissNotification(id: string): Promise<void>;

  getRunUrlForCheckSuite(checkSuiteApiUrl: string): Promise<string | null>;

  githubGetIssueState(subjectUrl: string): Promise<{ state: 'open' | 'closed'; closedByMe: boolean; closedViaMergedPr: boolean } | null>;

  getPreferences(): Promise<{
    sortByNotifications: boolean;
    localSortByNotifs: boolean;
    localRepoSortKey: 'name' | 'scanned' | 'notifs';
    dashboardDefaultFilter?: 'all' | 'healthy' | 'warnings' | 'notifications' | 'human-notifications' | 'failed-runs';
    dashboardSortMode?: 'attention' | 'local-activity' | 'remote-activity';
    dashboardNotifSort?: 'count' | 'name';
  }>;

  setPreferences(prefs: {
    sortByNotifications?: boolean;
    localSortByNotifs?: boolean;
    localRepoSortKey?: 'name' | 'scanned' | 'notifs';
    dashboardDefaultFilter?: 'all' | 'healthy' | 'warnings' | 'notifications' | 'human-notifications' | 'failed-runs';
    dashboardSortMode?: 'attention' | 'local-activity' | 'remote-activity';
    dashboardNotifSort?: 'count' | 'name';
  }): Promise<{ ok: boolean }>;
  getStartupSettings(): Promise<{
    openAtLogin: boolean;
    startMinimized: boolean;
    canRegisterAtLogin: boolean;
  }>;
  getAboutInfo(): Promise<{
    displayVersion: string;
    appVersion: string;
    isDev: boolean;
    branch: string | null;
    releasedAt: string | null;
    releaseUrl: string | null;
    repoUrl: string;
  }>;
  setStartupSettings(settings: {
    openAtLogin: boolean;
    startMinimized: boolean;
  }): Promise<{ ok: boolean; canRegisterAtLogin?: boolean; error?: string }>;

  onOpenChat(cb: () => void): () => void;

  onOAuthComplete(cb: (result: OAuthResult) => void): () => void;

  onDiscoveryProgress(cb: (progress: DiscoveryProgress) => void): () => void;

  onDiscoveryComplete(cb: (progress: DiscoveryProgress) => void): () => void;

  // Local repos

  localGetFolders(): Promise<ScanFolder[] | IpcErrorResponse>;

  localAddFolder(folderPath?: string): Promise<{ ok?: boolean; path?: string; canceled?: boolean; error?: string }>;

  localRemoveFolder(folderPath: string): Promise<{ ok: boolean; removedRepos?: number }>;

  localGetScanStatus(): Promise<{ running: boolean; progress: LocalScanProgress | null }>;
  localGetIndexStatus(): Promise<LocalIndexStatus>;
  mcpGetClientConfig(): Promise<McpClientConfig>;
  localStartIndex(): Promise<{ started: boolean }>;

  /** Full-text search over the local file index (paths + contents). */
  localSearchFiles(query: string, opts?: { repoPath?: string; kind?: string; limit?: number }): Promise<{ ok: true; hits: FileSearchHit[] } | IpcErrorResponse>;

  /** Semantic search over embedded chunks; falls back to full-text when no embedding model is available. */
  localSemanticSearch(query: string, opts?: { repoPath?: string; limit?: number }): Promise<{ ok: true; mode: 'semantic' | 'full-text'; model: string | null; embeddingsAvailable: boolean; hits: SemanticHit[] } | IpcErrorResponse>;

  localStartScan(): Promise<{ started: boolean }>;

  localListRepos(): Promise<LocalRepo[] | IpcErrorResponse>;

  localListReposForFolder(folderPath: string): Promise<LocalRepo[] | IpcErrorResponse>;

  localOpenFolder(folderPath: string): Promise<void>;

  localOpenTerminal(folderPath: string): Promise<void>;

  localGetPruneCandidates(repoPath: string): Promise<PruneCandidates | IpcErrorResponse>;

  localPrune(repoPath: string, items: PruneRequestItem[]): Promise<{ results: PruneResultItem[] } | IpcErrorResponse>;

  // Secrets

  scanRepoSecrets(): Promise<SecretsScanResult>;

  listAllSecrets(): Promise<RepoSecret[] | IpcErrorResponse>;

  listSecretFavorites(): Promise<SecretFavorite[] | IpcErrorResponse>;

  addSecretFavorite(targetType: 'org' | 'repo', targetName: string): Promise<{ ok: boolean }>;

  removeSecretFavorite(targetName: string): Promise<{ ok: boolean }>;

  /** true = always scan the org's repos for secrets, false = never, null = automatic. */
  setOrgSecretScan(orgLogin: string, enabled: boolean | null): Promise<{ ok: boolean }>;

  onSecretsProgress(cb: (progress: SecretsScanProgress) => void): () => void;

  onLocalScanProgress(cb: (progress: LocalScanProgress) => void): () => void;

  onLocalScanComplete(cb: (progress: LocalScanProgress) => void): () => void;
  onLocalIndexProgress(cb: (progress: LocalIndexProgress) => void): () => void;
  onLocalIndexComplete(cb: (progress: LocalIndexProgress) => void): () => void;

  // Agents

  agentsList(): Promise<AgentDefinition[] | IpcErrorResponse>;

  agentsUpdate(agentId: number, systemPrompt: string): Promise<{ ok: boolean; error?: string }>;

  agentsRun(agentId: number, scopeType: 'repo' | 'org' | 'global', scopeValue: string, workflowFilter?: string): Promise<{ sessionId: number; error?: string }>;

  agentsGetSession(sessionId: number): Promise<AgentSession | null | IpcErrorResponse>;

  agentsApproveFinding(findingId: number): Promise<{ ok: boolean }>;

  agentsRejectFinding(findingId: number): Promise<{ ok: boolean }>;

  agentsExecuteFinding(findingId: number): Promise<{ ok: boolean; error?: string; dismissedIds?: string[] }>;
  agentsCheckCopilotAvailability(repoFullName: string): Promise<CopilotAvailabilityResult | IpcErrorResponse>;

  agentsEscalationReadiness(repoFullName: string): Promise<{ ok: boolean; reason?: string; resetAt?: number | null } | IpcErrorResponse>;

  agentsEscalate(sourceSessionId: number): Promise<{ ok: boolean; sessionId?: number; error?: string }>;

  agentsCancel(sessionId: number): Promise<{ ok: boolean; error?: string }>;

  onAgentSessionStarting(cb: (data: AgentSessionStartingPayload) => void): () => void;

  onAgentDebugContext(cb: (data: AgentDebugContextPayload) => void): () => void;

  onAgentToken(cb: (token: string) => void): () => void;

  onAgentAnalysisComplete(cb: (data: AgentAnalysisCompletePayload) => void): () => void;

  onAgentPhase2Error(cb: (data: AgentPhase2ErrorPayload) => void): () => void;

  onAgentSessionComplete(cb: (result: AgentSessionCompletePayload) => void): () => void;

  onAgentSessionError(cb: (error: AgentSessionErrorPayload) => void): () => void;

  onAgentSessionCancelled(cb: (data: AgentSessionCancelledPayload) => void): () => void;

  // Workflow data

  githubFetchWorkflowRuns(repoFullName: string): Promise<{ ok: boolean; count?: number; error?: string }>;

  githubGetWorkflowSummary(repoFullName: string): Promise<WorkflowRunSummary | IpcErrorResponse>;

  githubGetCachedWorkflowInfo(repoFullName: string): Promise<{ fetchedAt: string | null; runCount: number } | IpcErrorResponse>;

  // Dashboard

  dashboardGetSummary(): Promise<DashboardSummary>;

  dashboardGetCiHealth(): Promise<import('../services/ci-health').CiHealthReport>;

  /** Dismiss (or restore) a repo in "Repos Needing Attention"; mutes its git warnings only. */
  dashboardSetRepoDismissed(dismissKey: string, dismissed: boolean): Promise<{ ok: boolean }>;
  dashboardPushBranchUpstream(repoPath: string, branch: string): Promise<{ ok: boolean; error?: string; output?: string }>;

  // Groups

  groupsList(): Promise<Group[] | IpcErrorResponse>;

  groupsCreate(name: string): Promise<{ ok: boolean; id?: number; error?: string }>;

  groupsRename(groupId: number, newName: string): Promise<{ ok: boolean; error?: string }>;

  groupsDelete(groupId: number): Promise<{ ok: boolean; error?: string }>;

  groupsGet(groupId: number): Promise<GroupDetail | null | IpcErrorResponse>;

  groupsAddLocalRepo(groupId: number, localRepoId: number): Promise<{ ok: boolean; error?: string }>;

  groupsRemoveLocalRepo(groupId: number, localRepoId: number): Promise<{ ok: boolean; error?: string }>;

  groupsRemoveGithubRepo(groupId: number, githubRepoId: number): Promise<{ ok: boolean; error?: string }>;

  groupsFindRuddrProjects(groupName: string): Promise<{ ok: boolean; allCount?: number; matches?: RuddrProjectMatch[]; error?: string }>;

  groupsSetRuddrProject(groupId: number, projectName: string | null): Promise<{ ok: boolean; error?: string }>;

  groupsRemoveRuddrProject(groupId: number, projectName: string): Promise<{ ok: boolean; error?: string }>;

  groupsRefreshRuddrCache(): Promise<{ ok: boolean }>;

  groupsSyncRuddrCacheNow(): Promise<{ ok: boolean; count?: number; error?: string }>;
  groupsGetRuddrCache(): Promise<{ ok: boolean; projects: string[] }>;

  groupsGetRuddrProjectInfo(projectName: string): Promise<{ ok: boolean; name?: string; path?: string; note?: string | null; cloudFolderUrl?: string | null; error?: string }>;
  groupsListRuddrProjects(): Promise<{ ok: boolean; projects: Array<{ name: string; path: string; discoveredAt: string | null }> }>;

  groupsGetRuddrWorkspace(): Promise<{ ok: boolean; workspace: string } | IpcErrorResponse>;

  groupsSetRuddrWorkspace(workspace: string): Promise<{ ok: boolean; error?: string }>;

  groupsGetRuddrBudget(projectName: string, options?: { force?: boolean }): Promise<RuddrBudget>;

  groupsGetRuddrBudgetCache(): Promise<{ ok: boolean; budgets: Record<string, RuddrBudget> }>;

  onNewRuddrProjects(callback: (payload: NewRuddrProjectsPayload) => void): () => void;
  onRuddrProjectDetailsRefreshed(callback: () => void): () => void;

  ruddrHoursStatus(): Promise<RuddrHoursStatus>;
  ruddrHoursSummary(): Promise<RuddrHoursSummary>;
  ruddrHoursWeek(weekStart: string): Promise<{ ok: true; week: RuddrHoursWeek } | { ok: false; error: string }>;
  /** Re-fetches one week from Ruddr now, bypassing the cache. */
  ruddrHoursRefreshWeek(weekStart: string): Promise<{ ok: true; result: Record<string, unknown>; week: RuddrHoursWeek } | { ok: false; error: string }>;
  onRuddrHoursUpdated(callback: (status: RuddrHoursStatus) => void): () => void;
  /** Hide (or show again) a project in the "not in a group" list. */
  ruddrHoursSetProjectHidden(projectPath: string, hidden: boolean): Promise<{ ok: boolean; error?: string }>;

  // OneDrive

  onedriveListRoots(): Promise<OnedriveRoot[] | IpcErrorResponse>;

  onedriveBrowseFolder(): Promise<{ canceled: boolean; folderPath?: string }>;

  onedriveAddRoot(label: string, folderPath?: string): Promise<{ ok: boolean; root?: OnedriveRoot; canceled?: boolean; error?: string }>;

  onedriveRemoveRoot(rootId: number): Promise<{ ok: boolean; error?: string }>;

  onedriveDiscoverForGroup(groupId: number): Promise<{ ok: boolean; folders?: OnedriveFolderInfo[]; error?: string }>;

  onedriveRescanFiles(folderId: number): Promise<{ ok: boolean; fileCount?: number; error?: string }>;

  onedriveListFilesForFolder(folderId: number): Promise<OnedriveFile[] | IpcErrorResponse>;

  onedriveReadOneNoteFile(filePath: string): Promise<{ ok: boolean; section?: OneNoteSectionContent; error?: string }>;

  onedriveReadUrlShortcut(filePath: string): Promise<{ ok: boolean; url?: string; isOneNote?: boolean; isSharePoint?: boolean; error?: string }>;

  onedriveCacheOneNoteFilesForGroup(groupId: number): Promise<OneNoteCacheGroupResult>;

  onedriveGetOneNoteCacheForGroup(groupId: number): Promise<{ pages: OneNoteGroupCachePage[] }>;

  shellOpenUrl(url: string): Promise<{ ok: boolean; error?: string }>;

  /** Writes text to the system clipboard from the main process. Use copyToClipboard() in views. */
  clipboardWriteText(text: string): Promise<{ ok: boolean; error?: string }>;

  // Browser Companion

  browserStatus(): Promise<BrowserCompanionStatus | IpcErrorResponse>;

  browserGetToken(): Promise<{ token: string } | IpcErrorResponse>;

  browserRegenerateToken(): Promise<{ token: string } | IpcErrorResponse>;

  browserListSkills(): Promise<BrowserSkill[] | IpcErrorResponse>;

  browserCreateSkill(name: string, description: string, startUrl: string, instructions: string, extractSelector: string): Promise<{ ok: boolean; id?: number; error?: string }>;

  browserUpdateSkill(id: number, name: string, description: string, startUrl: string, instructions: string, extractSelector: string): Promise<{ ok: boolean; error?: string }>;

  browserDeleteSkill(id: number): Promise<{ ok: boolean; error?: string }>;

  /** Sets how often the skill runs unattended (minutes), or null to stop scheduling it. */

  browserSetSkillInterval(id: number, intervalMinutes: number | null): Promise<{ ok: boolean; error?: string }>;

  browserListRuns(skillId?: number): Promise<BrowserSkillRun[] | IpcErrorResponse>;

  browserRunSkill(skillId: number, testMode?: boolean): Promise<{ ok: boolean; runId?: number | null; data?: unknown; error?: string; testMode?: boolean }>;

  browserFocusWindow(tabId?: number): Promise<{ ok: boolean; windowId?: number; error?: string }>;

  onBrowserExtensionConnected(cb: (data: BrowserExtensionConnectedPayload) => void): () => void;

  onBackgroundStatus(cb: (message: string) => void): () => void;

  // System locale
  getSystemLocale(): Promise<string>;
  // GitHub rate limit

  getGitHubRateLimit(): Promise<GitHubRateLimit | IpcErrorResponse>;
  getUsageHistory(metric: UsageHistoryMetric, rangeMs: number): Promise<UsageHistoryRange | IpcErrorResponse>;
  // Claude (Claude Code OAuth) rate limit
  getClaudeStatus(): Promise<ClaudeStatus>;
  getClaudeRateLimit(): Promise<ClaudeRateLimit>;
  disconnectClaude(): Promise<{ ok: boolean }>;
  beginClaudeOAuth(): Promise<{ ok: boolean; authorizeUrl?: string; error?: string }>;
  completeClaudeOAuth(code: string): Promise<{ ok: boolean; error?: string }>;
  // GitHub Copilot AI credit usage
  getCopilotUsage(): Promise<CopilotUsage | IpcErrorResponse>;
  refreshCopilotUsage(): Promise<CopilotUsage | IpcErrorResponse>;
  getCopilotBudget(): Promise<{ ok: true; budgetCredits: number | null } | IpcErrorResponse>;
  setCopilotBudget(credits: number | null): Promise<{ ok: true; budgetCredits: number | null } | IpcErrorResponse>;
  onCopilotUsageUpdated(cb: (usage: CopilotUsage) => void): () => void;
  // Multiple GitHub accounts
  listGitHubAccounts(): Promise<{ ok: true; accounts: GitHubAccountInfo[]; assignments: GitHubAccountAssignment[] } | IpcErrorResponse>;
  getGitHubAccountsUsage(): Promise<{ ok: true; usage: GitHubAccountUsage[] } | IpcErrorResponse>;
  /** GET one allowlisted Copilot billing/quota endpoint as an account, with the chosen token source. */
  probeCopilotEndpoint(accountId: string, source: 'gh-cli' | 'oauth' | 'pat', endpoint: string): Promise<{ ok: true; response: CopilotRawResponse } | IpcErrorResponse>;
  setGitHubAccountBudget(accountId: string, credits: number | null): Promise<{ ok: true; budgetCredits: number | null } | IpcErrorResponse>;
  addGitHubHostAccount(host: string, pat: string): Promise<{ ok: true; account: string; login: string } | IpcErrorResponse>;
  setPrimaryGitHubAccount(login: string): Promise<{ ok: true } | IpcErrorResponse>;
  /** Replace the PAT of an existing GHE.com account; rejects a token that belongs to a different user. */
  updateGitHubHostAccountPat(accountId: string, pat: string): Promise<{ ok: true; account: string; login: string } | IpcErrorResponse>;
  removeGitHubAccount(accountId: string): Promise<{ ok: true } | IpcErrorResponse>;
  setGitHubAccountAssignment(scope: 'owner' | 'repo', key: string, login: string | null): Promise<{ ok: true; assignments: GitHubAccountAssignment[] } | IpcErrorResponse>;
  syncGitHubAccountsFromGitConfig(): Promise<{ ok: true; imported: number; keptManual: number; assignments: GitHubAccountAssignment[] } | IpcErrorResponse>;
  resolveGitHubAccountForRepo(repoFullName: string, host?: string): Promise<{ ok: true; resolved: { login: string; via: 'repo' | 'owner' | 'discovered' | 'default'; source: 'manual' | 'git-config' | null } | null } | IpcErrorResponse>;
  // Active agent sessions + PR review readiness
  getActiveSessions(): Promise<ActiveSessionsSnapshot | null | IpcErrorResponse>;
  refreshActiveSessions(): Promise<ActiveSessionsSnapshot | IpcErrorResponse>;
  onActiveSessionsUpdated(cb: (snapshot: ActiveSessionsSnapshot) => void): () => void;
  runAgentSessionAction(sessionKey: string, kind: AgentActionKind): Promise<AgentActionResult>;
  // Agent of Empires setup. An empty token means "the stored one", for the same address only.
  getAoeStatus(): Promise<AoeStatus | IpcErrorResponse>;
  testAoeConnection(url: string, token: string): Promise<AoeConnection | IpcErrorResponse>;
  /** `vm` and `vpn` may be empty: then there is nothing to start. */
  saveAoeSettings(url: string, token: string, vm: string, vpn: string): Promise<AoeStatus | IpcErrorResponse>;
  disconnectAoe(): Promise<AoeStatus | IpcErrorResponse>;
  /** Starts the VM and connects the VPN; resolves once the sessions API answers. A second call joins the first. */
  startAoe(): Promise<AoeStatus | IpcErrorResponse>;
  onAoeStartStep(cb: (step: AoeStartStep) => void): () => void;
  getAoeRepositories(): Promise<AoeRepositories | IpcErrorResponse>;
  /** Starts a session on the Agent of Empires machine, which costs money. Only for a click in the start dialog. */
  startAoeSession(input: AoeStartSessionInput): Promise<AoeStartSessionResult>;
  /** Null when no VM is set up. */
  getAoeVmStatus(): Promise<AoeVmStatus | null | IpcErrorResponse>;
  /** Kept for hours in the main process, so calling this often does not mean more queries. */
  getAoeVmCosts(): Promise<AoeVmCosts | null | IpcErrorResponse>;
  /** Jarvis' own GitHub API calls in the last `windowMs` (1h / 4h / 24h). */
  getGitHubApiCallStats(windowMs: number): Promise<GitHubApiCallStats | IpcErrorResponse>;
  // Auto-dismiss log
  listAutoDismissLog(limit?: number): Promise<AutoDismissLogEntry[] | IpcErrorResponse>;
  getAutoDismissStats(): Promise<AutoDismissStats | IpcErrorResponse>;
  // Background tasks
  listBackgroundTasks(): Promise<BackgroundTaskStatus[] | IpcErrorResponse>;
  listRecentTaskFailures(): Promise<Array<{ taskId: string; failedAt: string; error: string }> | IpcErrorResponse>;
  runBackgroundTaskNow(taskId: string): Promise<BackgroundTaskRunRecord | { ok: false; error: string }>;
  onBackgroundTaskComplete(cb: (record: BackgroundTaskRunRecord) => void): () => void;
  onNotificationCountsUpdated(cb: (counts: NotificationCounts) => void): () => void;
  onAutoDismissComplete(cb: (payload: AutoDismissCompletePayload) => void): () => void;
  // Notification digest (grouped per repo, PR rows carry a check traffic light)
  getNotificationDigest(): Promise<NotificationDigest | IpcErrorResponse>;
  onNotificationDigestUpdated(cb: (digest: NotificationDigest) => void): () => void;
  // App updates
  getUpdateState(): Promise<UpdateState>;
  checkForUpdatesNow(): Promise<UpdateState>;
  installUpdate(): Promise<{ ok: boolean }>;
  onUpdateState(cb: (state: UpdateState) => void): () => void;

  // Diagnostics (chat panel cards)
  getDiagnosticLogTail(filter?: string, maxLines?: number): Promise<string[] | IpcErrorResponse>;
  openAppLog(): Promise<{ ok: boolean; error?: string }>;
  onShowDiagnostic(cb: (report: DiagnosticReportPayload) => void): () => void;

  /** The machine woke from sleep; renderer polls should refresh now. */
  onSystemResumed(cb: () => void): () => void;

}

declare global {

  interface Window {

    jarvis: JarvisApi;

  }

}
