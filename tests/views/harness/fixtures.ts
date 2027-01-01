/**
 * Synthetic data served by the fake `window.jarvis` API in the headless view tests.
 *
 * Every name, title, path and login here is invented (the fictional "Acme Labs" and
 * "Globex OSS" organizations). Nothing is read from the local database, config files,
 * git settings or environment, so a test run renders the same screens on every
 * machine and never shows anyone's real repositories, groups or notifications.
 * `fixtures-are-synthetic.view.test.ts` guards that the current machine's user and
 * host names do not leak in here.
 */
import type {
  ActiveSessionsSnapshot,
  AgentDefinition,
  AutoDismissLogEntry,
  AutoDismissStats,
  BackgroundTaskStatus,
  BrowserSkill,
  BrowserSkillRun,
  ClaudeRateLimit,
  AoeRepositories,
  AoeStatus,
  AoeVmCosts,
  AoeVmStatus,
  ClaudeStatus,
  CopilotUsage,
  DashboardSummary,
  CiHealthReport,
  GitHubRateLimit,
  Group,
  GroupDetail,
  LocalIndexStatus,
  LocalRepo,
  NotificationDigest,
  PruneCandidates,
  McpClientConfig,
  NotificationCounts,
  OllamaStatus,
  OnedriveRoot,
  OrgListResult,
  Repo,
  RepoSecret,
  RuddrBudget,
  RuddrHoursSummary,
  RuddrHoursWeek,
  ScanFolder,
  StoredNotification,
  WorkflowRunSummary,
} from '../../../src/plugins/types';
import type { UsageHistoryMetric, UsageHistorySample } from '../../../src/plugins/types';

export const FIXTURE_USER = 'test-user';
export const ORG_ACME = 'acme-labs';
export const ORG_GLOBEX = 'globex-oss';

export const REPO_ROCKET = `${ORG_ACME}/rocket-sled`;
export const REPO_ANVIL = `${ORG_ACME}/anvil-api`;
export const REPO_HAMMOCK = `${ORG_GLOBEX}/hammock`;

export const LOCAL_ROOT = 'C:\\fixtures\\src';
export const GROUP_ACME = 'Acme Retainer';
export const GROUP_GLOBEX = 'Globex Pilot';
export const RUDDR_PROJECT = 'ACME-001 Platform Migration';
export const RUDDR_UNLINKED_PROJECT = 'Initech | Pipeline Assessment';

const DAY = 24 * 60 * 60 * 1000;

function iso(now: number, offsetMs: number): string {
  return new Date(now + offsetMs).toISOString();
}

function repo(fullName: string, extra: Partial<Repo> = {}): Repo {
  return {
    name: fullName.split('/')[1],
    full_name: fullName,
    description: `Fixture repository ${fullName}`,
    language: 'TypeScript',
    private: false,
    fork: false,
    archived: false,
    default_branch: 'main',
    ...extra,
  };
}

function localRepo(id: number, fullName: string, now: number): LocalRepo {
  const [owner, name] = fullName.split('/');
  return {
    id,
    localPath: `${LOCAL_ROOT}\\${owner}\\${name}`,
    name,
    remotes: [{ name: 'origin', url: `https://github.com/${fullName}.git`, githubRepoId: id }],
    discoveredAt: iso(now, -30 * DAY),
    lastScanned: iso(now, -DAY),
    linkedGithubRepoId: id,
  };
}

function notification(id: string, repoFullName: string, title: string, now: number, extra: Partial<StoredNotification> = {}): StoredNotification {
  return {
    id,
    repo_full_name: repoFullName,
    repo_owner: repoFullName.split('/')[0],
    subject_type: 'PullRequest',
    subject_title: title,
    subject_url: `https://api.github.com/repos/${repoFullName}/pulls/${id}`,
    subject_actor_login: 'fixture-contributor',
    subject_actor_type: 'User',
    reason: 'review_requested',
    unread: 1,
    updated_at: iso(now, -2 * 60 * 60 * 1000),
    ...extra,
  };
}

/** Agent Sessions without any session and without Agent of Empires. */
export const NO_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = {
  entries: [],
  sources: {
    copilotLocal: { ok: true, count: 0 },
    claudeLocal: { ok: true, count: 0 },
    mistralVibeLocal: { ok: true, count: 0 },
    copilotCloud: { ok: true, count: 0 },
    aoe: { ok: true, count: 0, skipped: true },
  },
  readyCount: 0,
  refreshedAt: '2030-01-16T14:30:00.000Z',
};

/** One Agent of Empires session, whose PR is merged: hidden until the user asks for it. */
export const MERGED_AOE_SNAPSHOT: ActiveSessionsSnapshot = {
  ...NO_SESSIONS_SNAPSHOT,
  sources: { ...NO_SESSIONS_SNAPSHOT.sources, aoe: { ok: true, count: 1 } },
  entries: [{
    session: {
      key: 'aoe:0123456789abcdef', provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude',
      sessionId: '0123456789abcdef', title: 'Grease the wheel bearings', cwd: null, repoFullName: null, branch: 'fix/wheel-bearings',
      activity: 'idle', startedAt: null, updatedAt: null,
    },
    agent: { light: 'green', label: 'Idle', detail: '', blocking: false },
    pr: null,
    verdict: 'merged',
    verdictLabel: 'Merged',
  }],
};

/** An Agent of Empires session whose PR has costs of several days: known, not final yet and not known. */
export const AOE_PR_SNAPSHOT: ActiveSessionsSnapshot = {
  ...NO_SESSIONS_SNAPSHOT,
  sources: { ...NO_SESSIONS_SNAPSHOT.sources, aoe: { ok: true, count: 1 } },
  entries: [{
    session: {
      key: 'aoe:0123456789abcdef', provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude',
      sessionId: '0123456789abcdef', title: 'Grease the wheel bearings', cwd: '/home/dev/code/rocket-sled',
      repoFullName: REPO_ROCKET, branch: 'fix/wheel-bearings', activity: 'idle', startedAt: null, updatedAt: null,
      localUsage: { primaryModel: 'claude-sonnet-5.5', models: ['claude-sonnet-5.5'], totalTokens: 2_000_000, credits: null, estimatedUsd: 3 },
    },
    agent: { light: 'green', label: 'Idle', detail: '', blocking: false },
    pr: {
      repoFullName: REPO_ROCKET, prNumber: 78, title: 'Grease the wheel bearings',
      url: `https://github.com/${REPO_ROCKET}/pull/78`, state: 'OPEN', isDraft: false,
      headSha: 'abc7878', headRef: 'fix/wheel-bearings',
      checks: { light: 'green', label: 'Passed', detail: 'All checks passed', blocking: false, total: 3, pending: 0, failed: 0, passed: 3 },
      copilotReview: { light: 'grey', label: 'Not requested', detail: '', blocking: false, status: 'not_requested' },
      ready: true, waitingOn: [], checkedAt: '2030-01-16T14:30:00.000Z',
    },
    verdict: 'ready',
    verdictLabel: 'Ready for review',
    prCost: {
      sessionCount: 2,
      days: [
        { date: '2030-01-16', totalTokens: 1_000_000, estimatedUsd: 1.5, unpricedTokens: 0, vm: [], vmIncomplete: false },
        { date: '2030-01-15', totalTokens: 1_000_000, estimatedUsd: 1.5, unpricedTokens: 0, vm: [{ currency: 'EUR', amount: 0.4 }], vmIncomplete: true },
        { date: '2030-01-10', totalTokens: 900_000, estimatedUsd: 1.1, unpricedTokens: 0, vm: [{ currency: 'EUR', amount: 0.83 }], vmIncomplete: false },
      ],
    },
  }],
};

/** The VM is down: one session is ready for review (stays bright), one has no PR yet (dimmed). */
export const AOE_OFFLINE_SNAPSHOT: ActiveSessionsSnapshot = {
  ...AOE_PR_SNAPSHOT,
  sources: { ...NO_SESSIONS_SNAPSHOT.sources, aoe: { ok: true, count: 2, offline: true, startable: 'vm' } },
  entries: [
    { ...AOE_PR_SNAPSHOT.entries[0], prCost: null },
    {
      session: {
        key: 'aoe:fedcba9876543210', provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude',
        sessionId: 'fedcba9876543210', title: 'Polish the rocket nozzle', cwd: '/home/dev/code/rocket-sled',
        repoFullName: REPO_ROCKET, branch: 'feat/nozzle', activity: 'idle', startedAt: null, updatedAt: null,
      },
      agent: { light: 'grey', label: 'Not connected', detail: '', blocking: false },
      pr: null,
      verdict: 'no_pr',
      verdictLabel: 'No PR yet',
    },
  ],
};

/**
 * Builds the default dataset. `now` is passed in (instead of calling Date.now()
 * everywhere) so a test can pin it and so relative times like "resets in 2h"
 * stay in the future.
 */
export function createFixtures(now: number) {
  const localRepos: LocalRepo[] = [
    localRepo(101, REPO_ROCKET, now),
    localRepo(102, REPO_ANVIL, now),
    localRepo(103, REPO_HAMMOCK, now),
  ];

  const pruneCandidates: PruneCandidates = {
    repoPath: localRepos[0].localPath,
    candidates: [
      {
        id: 'feature/turbo-boost@1111111111111111111111111111111111111111', branch: 'feature/turbo-boost',
        sha: '1111111111111111111111111111111111111111', committedAt: iso(now, -9 * DAY), reason: 'pr-merged',
        detail: 'PR #41 merged', prNumber: 41, prUrl: `https://github.com/${REPO_ROCKET}/pull/41`,
        worktreePath: `${LOCAL_ROOT}\\worktrees\\rocket-sled-turbo`,
      },
      {
        id: 'fix/sled-wobble@2222222222222222222222222222222222222222', branch: 'fix/sled-wobble',
        sha: '2222222222222222222222222222222222222222', committedAt: iso(now, -20 * DAY), reason: 'pr-closed',
        detail: 'PR #37 closed', prNumber: 37, prUrl: `https://github.com/${REPO_ROCKET}/pull/37`, worktreePath: null,
      },
      {
        id: 'chore/old-experiment@3333333333333333333333333333333333333333', branch: 'chore/old-experiment',
        sha: '3333333333333333333333333333333333333333', committedAt: iso(now, -45 * DAY), reason: 'upstream-gone',
        detail: 'upstream branch deleted, all commits are on a remote', prNumber: null, prUrl: null, worktreePath: null,
      },
    ],
    skipped: [
      { branch: 'feature/in-review', reason: 'PR #44 is still open' },
      { branch: 'wip/scratch', reason: '2 unpushed commits' },
    ],
    prLookup: 'ok',
    generatedAt: iso(now, 0),
  };

  const notifications: StoredNotification[] = [
    notification('9001', REPO_ROCKET, 'Add turbo boost to the sled launcher', now),
    notification('9002', REPO_ROCKET, 'Bump fixture-lib from 1.0.0 to 1.1.0', now, {
      subject_actor_login: 'dependabot[bot]',
      subject_actor_type: 'Bot',
      reason: 'subscribed',
    }),
    notification('9004', REPO_ROCKET, 'Launch tests workflow run failed for main branch', now, {
      subject_type: 'CheckSuite',
      subject_url: null,
      subject_actor_login: null,
      subject_actor_type: null,
      reason: 'ci_activity',
    }),
    notification('9003', REPO_HAMMOCK, 'Hammock swings too far to the left', now, {
      subject_type: 'Issue',
      subject_url: `https://api.github.com/repos/${REPO_HAMMOCK}/issues/9003`,
      reason: 'mention',
    }),
  ];

  const notificationCounts: NotificationCounts = {
    perOrg: { [ORG_ACME]: 2, [ORG_GLOBEX]: 1 },
    perRepo: { [REPO_ROCKET]: 2, [REPO_HAMMOCK]: 1 },
    total: 3,
    starredTotal: 0,
    fetchedAt: iso(now, -5 * 60 * 1000),
  };

  // Digest over the notifications above: PR rows carry a check traffic light.
  const digest: NotificationDigest = {
    generatedAt: iso(now, -60 * 1000),
    total: notifications.length,
    repoCount: 2,
    prCount: 2,
    rateLimited: false,
    sources: { cache: 1, api: 1, none: 0 },
    repos: [
      {
        repoFullName: REPO_ROCKET,
        host: 'github.com',
        total: 3,
        byType: { PullRequest: 2, CheckSuite: 1 },
        byReason: { review_requested: 1, subscribed: 1, ci_activity: 1 },
        actors: [
          { login: 'fixture-contributor', count: 1 },
          { login: 'dependabot[bot]', count: 1 },
        ],
        prs: [
          {
            prKey: `${REPO_ROCKET.toLowerCase()}#9001`,
            repoFullName: REPO_ROCKET,
            prNumber: 9001,
            title: 'Add turbo boost to the sled launcher',
            subjectUrl: `https://api.github.com/repos/${REPO_ROCKET}/pulls/9001`,
            actor: 'fixture-contributor',
            reason: 'review_requested',
            notificationIds: ['9001'],
            updatedAt: iso(now, -2 * 60 * 60 * 1000),
            checks: {
              light: 'green', total: 3, passed: 3, failed: 0, pending: 0, failedNames: [],
              label: 'Passed', detail: 'All 3 checks passed.', source: 'api',
            },
          },
          {
            prKey: `${REPO_ROCKET.toLowerCase()}#9002`,
            repoFullName: REPO_ROCKET,
            prNumber: 9002,
            title: 'Bump fixture-lib from 1.0.0 to 1.1.0',
            subjectUrl: `https://api.github.com/repos/${REPO_ROCKET}/pulls/9002`,
            actor: 'dependabot[bot]',
            reason: 'subscribed',
            notificationIds: ['9002'],
            updatedAt: iso(now, -2 * 60 * 60 * 1000),
            checks: {
              light: 'red', total: 2, passed: 1, failed: 1, pending: 0, failedNames: ['build'],
              label: '1 failed', detail: 'All checks finished; 1 failed: build', source: 'cache',
            },
          },
        ],
        others: [
          {
            id: '9004', subjectType: 'CheckSuite', title: 'Launch tests workflow run failed for main branch',
            subjectUrl: null, actor: null, reason: 'ci_activity', updatedAt: iso(now, -2 * 60 * 60 * 1000),
          },
        ],
      },
      {
        repoFullName: REPO_HAMMOCK,
        host: 'github.com',
        total: 1,
        byType: { Issue: 1 },
        byReason: { mention: 1 },
        actors: [{ login: 'fixture-contributor', count: 1 }],
        prs: [],
        others: [
          {
            id: '9003', subjectType: 'Issue', title: 'Hammock swings too far to the left',
            subjectUrl: `https://api.github.com/repos/${REPO_HAMMOCK}/issues/9003`,
            actor: 'fixture-contributor', reason: 'mention', updatedAt: iso(now, -2 * 60 * 60 * 1000),
          },
        ],
      },
    ],
  };

  // SearchBar "Files" mode: semantic hits over the fixture local repos.
  const localSemanticSearch = {
    ok: true as const,
    mode: 'semantic' as const,
    model: 'fixture-embed-model',
    embeddingsAvailable: true,
    hits: [
      {
        repoPath: `${LOCAL_ROOT}\\${ORG_ACME}\\rocket-sled`,
        repoName: 'rocket-sled',
        relativePath: 'scripts\\Launch-Sled.ps1',
        absolutePath: `${LOCAL_ROOT}\\${ORG_ACME}\\rocket-sled\\scripts\\Launch-Sled.ps1`,
        kind: 'script' as const,
        extension: 'ps1',
        size: 2410,
        score: 0.87,
        snippet: 'Collect the pipeline minutes used per project, then arm the launcher…',
      },
      {
        repoPath: `${LOCAL_ROOT}\\${ORG_GLOBEX}\\hammock`,
        repoName: 'hammock',
        relativePath: 'README.md',
        absolutePath: `${LOCAL_ROOT}\\${ORG_GLOBEX}\\hammock\\README.md`,
        kind: 'doc' as const,
        extension: 'md',
        size: 640,
        score: 0.42,
        snippet: 'How to swing without tipping over.',
      },
    ],
  };

  const localFileSearch = {
    ok: true as const,
    hits: [
      {
        repoPath: `${LOCAL_ROOT}\\${ORG_ACME}\\rocket-sled`,
        repoName: 'rocket-sled',
        relativePath: 'scripts\\Launch-Sled.ps1',
        absolutePath: `${LOCAL_ROOT}\\${ORG_ACME}\\rocket-sled\\scripts\\Launch-Sled.ps1`,
        kind: 'script' as const,
        extension: 'ps1',
        size: 2410,
        modifiedAt: iso(now, -DAY),
        hasContent: true,
        snippet: 'Collect the [pipeline] minutes used per project',
      },
    ],
  };

  const orgs: OrgListResult = {
    orgs: [
      { login: ORG_ACME, repoCount: 2, discoveryEnabled: true, secretScanSetting: null, secretScanEnabled: true },
      { login: ORG_GLOBEX, repoCount: 1, discoveryEnabled: true, secretScanSetting: false, secretScanEnabled: false },
    ],
    directRepoCount: 0,
    starredRepoCount: 0,
  };

  const reposByOrg: Record<string, Repo[]> = {
    [ORG_ACME]: [repo(REPO_ROCKET), repo(REPO_ANVIL, { language: 'Go' })],
    [ORG_GLOBEX]: [repo(REPO_HAMMOCK, { language: 'Rust' })],
  };

  const scanFolders: ScanFolder[] = [
    { id: 1, path: LOCAL_ROOT, addedAt: iso(now, -60 * DAY), repoCount: localRepos.length },
  ];

  const wf = (repo: string, id: string, name: string, over: Partial<CiHealthReport['workflows'][number]>) => ({
    repoFullName: repo, workflowId: id, workflowName: name, totalRuns: 10, failedRuns: 0, failureRate: 0,
    flakyShas: 0, medianDurationMs: 120_000, previousMedianDurationMs: 120_000, durationDrift: 0, ...over,
  });
  const ciFailing = [
    wf(REPO_ROCKET, '1', 'Launch tests', { totalRuns: 12, failedRuns: 6, failureRate: 0.5 }),
    wf(REPO_ANVIL, '2', 'Build', { totalRuns: 20, failedRuns: 4, failureRate: 0.2 }),
  ];
  const ciFlaky = [wf(REPO_ROCKET, '1', 'Launch tests', { totalRuns: 12, failedRuns: 6, failureRate: 0.5, flakyShas: 3 })];
  const ciSlowing = [
    wf(REPO_HAMMOCK, '3', 'Lint', { medianDurationMs: 90_000, previousMedianDurationMs: 60_000, durationDrift: 0.5 }),
  ];
  const ciHealth: CiHealthReport = {
    generatedAt: iso(now, 0),
    workflows: [...ciFailing, ...ciSlowing],
    topFailing: ciFailing, topFlaky: ciFlaky, topSlowing: ciSlowing,
  };

  const dashboard: DashboardSummary = {
    repos: [
      {
        localRepoId: 101, localPath: localRepos[0].localPath, repoName: 'rocket-sled',
        currentBranch: 'main', hasUpstream: true, upstreamRef: 'origin/main', noRemote: false,
        remoteCount: 1, notificationCount: 2, linkedGithubRepo: REPO_ROCKET, failedWorkflowRuns: 1,
        exists: true, lastCommitAt: iso(now, -DAY), lastPushedAt: iso(now, -DAY),
      },
      {
        localRepoId: 102, localPath: localRepos[1].localPath, repoName: 'anvil-api',
        currentBranch: 'feature/heavier-anvil', hasUpstream: false, upstreamRef: null, noRemote: false,
        remoteCount: 1, notificationCount: 0, linkedGithubRepo: REPO_ANVIL, failedWorkflowRuns: 0,
        exists: true, lastCommitAt: iso(now, -2 * DAY), lastPushedAt: iso(now, -3 * DAY),
        dismissKey: REPO_ANVIL.toLowerCase(),
      },
      {
        localRepoId: 103, localPath: localRepos[2].localPath, repoName: 'hammock',
        currentBranch: 'main', hasUpstream: true, upstreamRef: 'origin/main', noRemote: false,
        remoteCount: 1, notificationCount: 1, linkedGithubRepo: REPO_HAMMOCK, failedWorkflowRuns: 0,
        exists: true, lastCommitAt: iso(now, -5 * DAY), lastPushedAt: iso(now, -5 * DAY),
      },
      {
        // A local-only repo the user dismissed from "Repos Needing Attention": its
        // no-remote warning is muted, so it only shows in the dismissed footer.
        localRepoId: 104, localPath: `${LOCAL_ROOT}\\scratch\\doodles`, repoName: 'doodles',
        currentBranch: 'main', hasUpstream: false, upstreamRef: null, noRemote: true,
        remoteCount: 0, notificationCount: 0, linkedGithubRepo: null, failedWorkflowRuns: 0,
        exists: true, lastCommitAt: iso(now, -40 * DAY), lastPushedAt: null,
        dismissKey: `${LOCAL_ROOT}\\scratch\\doodles`.toLowerCase(), attentionDismissed: true,
      },
    ],
    warnings: [
      { repoId: 101, warnings: [{ kind: 'failed-workflows', message: '1 failed workflow run' }, { kind: 'has-notifications', message: '2 notifications' }] },
      { repoId: 102, warnings: [{ kind: 'branch-no-upstream', message: 'Branch feature/heavier-anvil has no upstream' }] },
      { repoId: 103, warnings: [{ kind: 'has-notifications', message: '1 notification' }] },
    ],
    totalRepos: 4,
    reposWithWarnings: 3,
    totalNotifications: 3,
    totalFailedRuns: 1,
    generatedAt: iso(now, 0),
  };

  const workflowSummary: WorkflowRunSummary = {
    repo_full_name: REPO_ROCKET,
    total_runs: 1,
    recent_runs: [{
      id: '7001', repo_full_name: REPO_ROCKET, workflow_name: 'CI', workflow_id: '71',
      workflow_path: '.github/workflows/ci.yml', head_branch: 'main', head_sha: 'abc1234',
      event: 'push', status: 'completed', conclusion: 'failure', run_number: 42,
      run_started_at: iso(now, -3 * 60 * 60 * 1000), updated_at: iso(now, -3 * 60 * 60 * 1000),
      html_url: `https://github.com/${REPO_ROCKET}/actions/runs/7001`, fetched_at: iso(now, -60 * 1000),
    }],
    jobs_by_run: {},
  };

  const groups: Group[] = [
    {
      id: 1, name: GROUP_ACME, createdAt: iso(now, -90 * DAY), updatedAt: iso(now, -DAY),
      localRepoCount: 2, githubRepoCount: 2, fileCount: 0, ruddrProjectNames: [RUDDR_PROJECT],
    },
    {
      id: 2, name: GROUP_GLOBEX, createdAt: iso(now, -20 * DAY), updatedAt: iso(now, -2 * DAY),
      localRepoCount: 1, githubRepoCount: 1, fileCount: 0, ruddrProjectNames: [],
    },
  ];

  const groupDetails: Record<number, GroupDetail> = {
    1: {
      id: 1, name: GROUP_ACME, createdAt: groups[0].createdAt, updatedAt: groups[0].updatedAt,
      localRepos: [
        { id: 101, localPath: localRepos[0].localPath, name: 'rocket-sled', addedAt: iso(now, -80 * DAY) },
        { id: 102, localPath: localRepos[1].localPath, name: 'anvil-api', addedAt: iso(now, -80 * DAY) },
      ],
      githubRepos: [
        { id: 101, fullName: REPO_ROCKET, name: 'rocket-sled', addedAt: iso(now, -80 * DAY) },
        { id: 102, fullName: REPO_ANVIL, name: 'anvil-api', addedAt: iso(now, -80 * DAY) },
      ],
      onedriveFolders: [],
    },
    2: {
      id: 2, name: GROUP_GLOBEX, createdAt: groups[1].createdAt, updatedAt: groups[1].updatedAt,
      localRepos: [{ id: 103, localPath: localRepos[2].localPath, name: 'hammock', addedAt: iso(now, -15 * DAY) }],
      githubRepos: [{ id: 103, fullName: REPO_HAMMOCK, name: 'hammock', addedAt: iso(now, -15 * DAY) }],
      onedriveFolders: [],
    },
  };

  const ruddrBudget: RuddrBudget = {
    ok: true,
    actualBillableHours: '120',
    actualNonBillableHours: '8',
    actualTotalHours: '128',
    budget: '200',
    budgetLeft: '72',
    projectUrl: 'https://example.invalid/ruddr/projects/acme-001',
    note: 'Fixture project note',
    cloudFolderUrl: null,
    fetchedAt: iso(now, -10 * 60 * 1000),
    cached: true,
  };

  const secrets: RepoSecret[] = [
    { full_name: REPO_ROCKET, secret_name: 'FIXTURE_DEPLOY_KEY', scanned_at: iso(now, -DAY), created_at: iso(now, -500 * DAY), updated_at: iso(now, -400 * DAY) },
    { full_name: REPO_HAMMOCK, secret_name: 'FIXTURE_NPM_TOKEN', scanned_at: iso(now, -DAY), created_at: iso(now, -30 * DAY), updated_at: iso(now, -10 * DAY) },
    // Scanned before age tracking: renders as "age unknown".
    { full_name: REPO_HAMMOCK, secret_name: 'FIXTURE_OLD_ROW', scanned_at: iso(now, -DAY), created_at: null, updated_at: null },
    // Shared by three repos: an org-secret candidate; one of them is archived.
    { full_name: 'fixture-org/alpha', secret_name: 'FIXTURE_SHARED_TOKEN', scanned_at: iso(now, -DAY), created_at: iso(now, -20 * DAY), updated_at: iso(now, -20 * DAY) },
    { full_name: 'fixture-org/beta', secret_name: 'FIXTURE_SHARED_TOKEN', scanned_at: iso(now, -DAY), created_at: iso(now, -20 * DAY), updated_at: iso(now, -20 * DAY) },
    { full_name: 'fixture-org/legacy', secret_name: 'FIXTURE_SHARED_TOKEN', scanned_at: iso(now, -DAY), created_at: iso(now, -20 * DAY), updated_at: iso(now, -20 * DAY), archived: 1 },
  ];

  const ollama: OllamaStatus = {
    available: true,
    baseUrl: 'http://127.0.0.1:11434',
    models: [
      { name: 'fixture-model:7b', model: 'fixture-model:7b', size: 4_100_000_000, modified_at: iso(now, -7 * DAY), details: { family: 'fixture', parameter_size: '7B' } },
      { name: 'tiny-fixture:1b', model: 'tiny-fixture:1b', size: 900_000_000, modified_at: iso(now, -7 * DAY) },
    ],
  };

  // Two hours of samples every 2 minutes. The hourly reset lands 30 minutes
  // from now, so 90 minutes ago the buckets refilled; GraphQL drains steadily.
  const rlReset = Math.floor((now + 30 * 60 * 1000) / 1000);
  const rlBucket = (remaining: number, limit = 5000) => ({ limit, remaining, reset: rlReset, used: limit - remaining });
  const rlHistory = (core: (minsAgo: number) => number, graphql: (minsAgo: number) => number) =>
    Array.from({ length: 60 }, (_, i) => {
      const minsAgo = 118 - i * 2;
      return {
        at: now - minsAgo * 60 * 1000,
        buckets: { core: { remaining: core(minsAgo), limit: 5000 }, graphql: { remaining: graphql(minsAgo), limit: 5000 } },
      };
    });
  const sinceReset = (minsAgo: number) => (minsAgo > 90 ? 120 - minsAgo + 60 : 90 - minsAgo);
  const rateLimit: GitHubRateLimit = {
    oauth: {
      configured: true,
      resource: rlBucket(4321),
      resources: { core: rlBucket(4321), graphql: rlBucket(4800), search: rlBucket(30, 30) },
      history: rlHistory((m) => 5000 - Math.round(sinceReset(m) * 7.5), (m) => 5000 - sinceReset(m) * 2),
    },
    pat: {
      configured: true,
      resource: rlBucket(5000),
      resources: { core: rlBucket(5000), graphql: rlBucket(140), search: rlBucket(2, 30) },
      history: rlHistory(() => 5000, (m) => Math.max(140, 5000 - sinceReset(m) * 54)),
      tokenExpiresAt: null,
      tokenExpired: false,
    },
    fetchedAt: iso(now, 0),
    apiCalls: {
      total: 434,
      since: now - 60 * 60 * 1000,
      windowMs: 60 * 60 * 1000,
      byPurpose: [
        { purpose: 'notifications-sync:actor', count: 188 },
        { purpose: 'active-sessions:pr-readiness', count: 96 },
        { purpose: 'active-sessions:cloud-task-detail', count: 60 },
        { purpose: 'auto-dismiss', count: 63 },
        { purpose: 'rate-limit-poll', count: 27 },
      ],
      byToken: [
        { token: 'oauth', count: 309 },
        { token: 'pat', count: 98 },
        { token: 'gh-cli:test-user-work', count: 27 },
      ],
      byPattern: [
        { purpose: 'notifications-sync:actor', token: 'oauth', method: 'GET', pattern: '/repos/{owner}/{repo}/pulls/{n}', count: 131, lastUrl: `https://api.github.com/repos/${REPO_ROCKET}/pulls/77` },
        { purpose: 'active-sessions:pr-readiness', token: 'oauth', method: 'POST', pattern: '/graphql', count: 69, lastUrl: 'https://api.github.com/graphql' },
        { purpose: 'active-sessions:cloud-task-detail', token: 'oauth', method: 'GET', pattern: '/agents/tasks/{task}', count: 60, lastUrl: 'https://api.github.com/agents/tasks/task-fixture-1' },
        { purpose: 'notifications-sync:actor', token: 'oauth', method: 'GET', pattern: '/repos/{owner}/{repo}/issues/{n}', count: 57, lastUrl: `https://api.github.com/repos/${REPO_ANVIL}/issues/12` },
        { purpose: 'auto-dismiss', token: 'pat', method: 'GET', pattern: '/repos/{owner}/{repo}/issues/{n}/events', count: 41, lastUrl: `https://api.github.com/repos/${REPO_ANVIL}/issues/12/events` },
        { purpose: 'active-sessions:pr-readiness', token: 'gh-cli:test-user-work', method: 'POST', pattern: '/graphql', count: 27, lastUrl: 'https://api.github.com/graphql' },
        { purpose: 'rate-limit-poll', token: 'oauth', method: 'GET', pattern: '/rate_limit', count: 14, lastUrl: 'https://api.github.com/rate_limit' },
        { purpose: 'rate-limit-poll', token: 'pat', method: 'GET', pattern: '/rate_limit', count: 13, lastUrl: 'https://api.github.com/rate_limit' },
        { purpose: 'auto-dismiss', token: 'pat', method: 'GET', pattern: '/repos/{owner}/{repo}/pulls/{n}/commits?per_page', count: 22, lastUrl: `https://api.github.com/repos/${REPO_ROCKET}/pulls/58/commits?per_page=100` },
      ],
    },
  };

  // Stored samples for the history dialogs, polled every 2 minutes between
  // 07:00 and 23:00 (the app is closed at night). GitHub core drains through
  // each hour and the PAT ran dry once, two days ago at 14:00. Claude's 5-hour
  // window climbs and hit 100% the same afternoon; the 7-day window grows all
  // week. Copilot credits are checked hourly and reset on the 1st.
  const pollTimes = (days: number, stepMs: number): number[] => {
    const out: number[] = [];
    for (let at = now - days * DAY - (now % stepMs); at <= now; at += stepMs) {
      const hourOfDay = new Date(at).getUTCHours();
      if (hourOfDay >= 7 && hourOfDay < 23) out.push(at);
    }
    return out;
  };
  const githubHistory = (source: 'oauth' | 'pat'): UsageHistorySample[] =>
    pollTimes(7, 2 * 60 * 1000).map((at) => {
      const hourOfDay = new Date(at).getUTCHours();
      const minute = new Date(at).getUTCMinutes();
      const daysAgo = Math.floor((now - at) / DAY);
      const busy = source === 'pat' ? 40 + (daysAgo % 3) * 15 : 15 + (hourOfDay % 4) * 10;
      const exhausted = source === 'pat' && daysAgo === 2 && hourOfDay === 14;
      const core = exhausted ? Math.max(0, 5000 - minute * 140) : Math.max(0, 5000 - minute * busy);
      const graphql = Math.max(0, 5000 - minute * (source === 'pat' ? 60 : 8));
      return {
        at,
        series: {
          core: { value: core, limit: 5000 },
          graphql: { value: graphql, limit: 5000 },
          search: { value: 30 - (minute % 7), limit: 30 },
        },
      };
    });
  const claudeHistory: UsageHistorySample[] = pollTimes(7, 2 * 60 * 1000).map((at) => {
    const minutesIntoWindow = Math.floor(at / 60_000) % 300;
    const daysAgo = Math.floor((now - at) / DAY);
    const pace = daysAgo === 2 ? 0.45 : 0.12 + (daysAgo % 3) * 0.06;
    return {
      at,
      series: {
        five_hour: { value: Math.min(100, Math.round(minutesIntoWindow * pace)), limit: 100 },
        seven_day: { value: Math.round(10 + ((7 * DAY - (now - at)) / (7 * DAY)) * 52), limit: 100 },
      },
    };
  });
  // The primary is recorded by its own check, the other accounts a minute later
  // by the all-accounts check, so they land in separate rows as in the app.
  const copilotHistory = pollTimes(30, 60 * 60 * 1000).flatMap((at): UsageHistorySample[] => {
    const d = new Date(at);
    const dayOfMonth = d.getUTCDate() - 1 + d.getUTCHours() / 24;
    return [
      { at, series: { [FIXTURE_USER]: { value: Math.round(dayOfMonth * 7.8), limit: 300 } } },
      {
        at: at + 60_000,
        series: {
          'test-user-work': { value: Math.round(dayOfMonth * 140), limit: 5000 },
          'fixture-bob@fixture.ghe.com': { value: Math.round(dayOfMonth * 1.1), limit: 300 },
        },
      },
    ];
  });
  // Calls per 10-minute window, per token, for the API usage dialog sparklines.
  const apiCallHistory = pollTimes(1, 10 * 60 * 1000).map((at): UsageHistorySample => {
    const h = new Date(at).getHours() + new Date(at).getMinutes() / 60;
    const busy = h >= 9 && h <= 17 ? 1 : 0.3;
    return {
      at,
      series: {
        total: { value: Math.round(busy * (28 + 12 * Math.sin(h))), limit: null },
        oauth: { value: Math.round(busy * (20 + 10 * Math.sin(h))), limit: null },
        pat: { value: Math.round(busy * (6 + 2 * Math.cos(h))), limit: null },
        'gh-cli:test-user-work': { value: Math.round(busy * 2), limit: null },
      },
    };
  });

  const usageStored: Record<UsageHistoryMetric, UsageHistorySample[]> = {
    'github-oauth': githubHistory('oauth'),
    'github-pat': githubHistory('pat'),
    claude: claudeHistory,
    copilot: copilotHistory,
    'github-api-calls': apiCallHistory,
  };

  const aoeStatus: AoeStatus = { state: 'connected', url: 'http://10.0.0.4:8090', hasToken: true, sessionCount: 1 };
  const aoeRepositories: AoeRepositories = { state: 'ok', repositories: [REPO_HAMMOCK, REPO_ROCKET] };
  const aoeVmStatus: AoeVmStatus = { name: 'vm-example', power: 'running', checkedAt: new Date(now).toISOString() };
  // Made-up amounts. The last day has no costs yet.
  const vmDays = Array.from({ length: 7 }, (_, i) => new Date(now - (6 - i) * DAY).toISOString().slice(0, 10));
  const aoeVmCosts: AoeVmCosts = {
    days: vmDays.map((date, i) => ({ date, incomplete: i >= 3 })),
    tables: [{
      currency: 'EUR',
      resources: [
        { kind: 'VM', name: 'vm-example', costs: [10, 20, 0, 10, 20, 5, null] },
        { kind: 'Disk', name: 'disk-example', costs: [1, 1, 1, 1, 1, 0.5, null] },
        { kind: 'Public IP', name: 'ip-example', costs: [0.1, 0.1, 0.1, 0.1, 0.1, 0.001, null] },
      ],
      totals: [11.1, 21.1, 1.1, 11.1, 21.1, 5.501, null],
    }],
    fetchedAt: new Date(now).toISOString(),
  };
  const claudeStatus: ClaudeStatus = { connected: true, subscriptionType: 'pro', source: 'stored', expiresAt: now + 7 * DAY };
  const claudeRateLimit: ClaudeRateLimit = {
    configured: true,
    limited: false,
    resetAt: null,
    retryAfterSec: null,
    fiveHour: { utilization: 0.25, reset: Math.floor((now + 2 * 60 * 60 * 1000) / 1000), limited: false },
    sevenDay: { utilization: 0.4, reset: Math.floor((now + 3 * DAY) / 1000), limited: false },
    fetchedAt: iso(now, 0),
  };

  const d = new Date(now);
  const copilotUsage: CopilotUsage = {
    configured: true,
    source: 'oauth',
    login: FIXTURE_USER,
    plan: 'business',
    entitlementCredits: 300,
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    resetsAt: Math.floor(now / 1000) + 10 * DAY,
    creditsUsed: 120,
    includedCreditsUsed: 120,
    billedCredits: 0,
    billedAmountUsd: 0,
    byModel: [{ model: 'fixture-model-with-a-long-name', credits: 90 }, { model: 'fixture-model', credits: 30 }],
    budgetCredits: null,
    projectedCredits: 200,
    fetchedAt: iso(now, 0),
    rawResponses: [{ endpoint: '/copilot_internal/user', status: 200, body: { login: FIXTURE_USER, copilot_plan: 'business' } }],
  };

  const accountMain = {
    id: FIXTURE_USER, host: 'github.com', login: FIXTURE_USER, avatarUrl: null, isPrimary: true,
    sources: ['oauth' as const, 'gh-cli' as const], ghActive: true,
  };
  const accountWork = {
    id: 'test-user-work', host: 'github.com', login: 'test-user-work', avatarUrl: null, isPrimary: false,
    sources: ['gh-cli' as const], ghActive: false,
  };
  const accountGhe = {
    id: 'fixture-bob@fixture.ghe.com', host: 'fixture.ghe.com', login: 'fixture-bob', avatarUrl: null, isPrimary: false,
    sources: ['pat' as const], ghActive: false,
  };
  const githubAccounts = {
    ok: true as const,
    accounts: [accountMain, accountWork, accountGhe],
    assignments: [{ scope: 'owner' as const, key: 'acme-labs', login: 'test-user-work', source: 'git-config' as const }],
  };
  const githubAccountsUsage = {
    ok: true as const,
    usage: [
      { account: accountMain, usage: copilotUsage },
      { account: accountWork, usage: { ...copilotUsage, login: 'test-user-work', source: 'gh-cli' as const, plan: 'enterprise', creditsUsed: 4200, budgetCredits: 5000 } },
      { account: accountGhe, usage: { ...copilotUsage, login: 'fixture-bob', source: 'pat' as const, plan: 'business', creditsUsed: 15, budgetCredits: null } },
    ],
  };

  // One row per interesting layout state: every verdict, a long check label, a
  // failed check, an unpushed branch, a draft PR, a PR lookup error and cloud
  // session chips — so a CSS regression in the Agent / Checks / Review columns
  // shows up in the headless screenshots.
  const activeSessions: ActiveSessionsSnapshot = {
    entries: [
      {
        session: {
          key: 'cloud:copilot:fixture-1', provider: 'copilot', origin: 'cloud', client: 'Copilot cloud agent',
          sessionId: 'fixture-1', title: 'Teach the rocket sled to brake', cwd: null,
          repoFullName: REPO_ROCKET, branch: 'copilot/brakes', activity: 'completed',
          startedAt: iso(now, -60 * 60 * 1000), updatedAt: iso(now, -10 * 60 * 1000),
          cloudTaskId: 'task-fixture-1',
          cloudSessions: [{ model: 'fixture-model-large', usage: { kind: 'premium_requests', amount: 3 } }],
        },
        agent: { light: 'green', label: 'Done', detail: 'Agent finished', blocking: false },
        pr: {
          repoFullName: REPO_ROCKET, prNumber: 77, title: 'Teach the rocket sled to brake',
          url: `https://github.com/${REPO_ROCKET}/pull/77`, state: 'OPEN', isDraft: false,
          headSha: 'def5678', headRef: 'copilot/brakes', baseRef: 'main', mergeable: 'CONFLICTING',
          checks: { light: 'green', label: 'Passed 3/3', detail: '3/3 passed', blocking: false, total: 3, pending: 0, failed: 0, passed: 3 },
          copilotReview: { light: 'green', label: 'Reviewed', detail: 'Copilot reviewed the latest commit', blocking: false, status: 'completed' },
          ready: true, waitingOn: [], checkedAt: iso(now, 0),
          newComments: { count: 2, authors: ['fixture-reviewer'], url: `https://github.com/${REPO_ROCKET}/pull/77#discussion_r1` },
        },
        prAccount: 'test-user-work',
        verdict: 'ready',
        verdictLabel: 'Ready for review',
      },
      {
        session: {
          key: 'local:claude:fixture-2', provider: 'claude', origin: 'local', client: 'Claude Code',
          sessionId: 'fixture-2', title: 'Add a retry queue to the anvil webhook worker',
          cwd: `${LOCAL_ROOT}\\acme-labs\\anvil-api`,
          repoFullName: REPO_ANVIL, branch: 'claude/retry-queue', activity: 'working',
          startedAt: iso(now, -25 * 60 * 1000), updatedAt: iso(now, -2 * 60 * 1000), pid: 4242, branchPushed: true,
          localUsage: { primaryModel: 'claude-opus-5-5', models: ['claude-haiku-5-5', 'claude-opus-5-5'], totalTokens: 4_820_000, credits: null, estimatedUsd: 3.47 },
        },
        agent: { light: 'amber', label: 'Working', detail: 'The agent is still editing files', blocking: false },
        pr: {
          repoFullName: REPO_ANVIL, prNumber: 212, title: 'Add a retry queue to the anvil webhook worker',
          url: `https://github.com/${REPO_ANVIL}/pull/212`, state: 'OPEN', isDraft: false,
          headSha: 'abc1234', headRef: 'claude/retry-queue',
          checks: { light: 'amber', label: 'Running 17/21', detail: '17 of 21 checks finished, 4 still running', blocking: true, total: 21, pending: 4, failed: 0, passed: 17 },
          copilotReview: { light: 'amber', label: 'Requested', detail: 'Copilot review requested, not started yet', blocking: true, status: 'requested' },
          ready: false, waitingOn: ['checks', 'copilot_review'], checkedAt: iso(now, 0),
        },
        verdict: 'waiting',
        verdictLabel: 'Waiting on checks',
      },
      {
        session: {
          key: 'local:copilot:fixture-3', provider: 'copilot', origin: 'local', client: 'Copilot CLI',
          sessionId: 'fixture-3', title: 'Fix the flaky hammock sunset snapshot test',
          cwd: `${LOCAL_ROOT}\\globex-oss\\hammock`,
          repoFullName: REPO_HAMMOCK, branch: 'copilot/sunset-colors', activity: 'idle',
          startedAt: iso(now, -DAY - 60 * 60 * 1000), updatedAt: iso(now, -DAY), pid: 4343, branchPushed: true, steerable: true,
          localUsage: { primaryModel: 'claude-sonnet-5.5', models: ['claude-sonnet-5.5'], totalTokens: 6_840_000, credits: 20.82, estimatedUsd: 2.08 },
        },
        agent: { light: 'green', label: 'Idle', detail: 'Waiting for the next prompt', blocking: false },
        pr: {
          repoFullName: REPO_HAMMOCK, prNumber: 58, title: 'Fix the flaky hammock sunset snapshot test',
          url: `https://github.com/${REPO_HAMMOCK}/pull/58`, state: 'OPEN', isDraft: true,
          headSha: '9876fed', headRef: 'copilot/sunset-colors',
          checks: { light: 'red', label: 'Failed 2/9', detail: '2 of 9 checks failed', blocking: true, total: 9, pending: 0, failed: 2, passed: 7 },
          copilotReview: { light: 'grey', label: 'Not requested', detail: 'No Copilot review on this PR', blocking: false, status: 'not_requested' },
          ready: false, waitingOn: ['checks'], checkedAt: iso(now, 0),
        },
        verdict: 'waiting',
        verdictLabel: 'Checks failed',
      },
      {
        session: {
          key: 'local:claude:fixture-4', provider: 'claude', origin: 'local', client: 'Claude Code',
          sessionId: 'fixture-4',
          title: 'Spike: capture launch telemetry from every sled run and ship it to the fixture dashboard without blocking the launcher',
          cwd: `${LOCAL_ROOT}\\acme-labs\\rocket-sled`,
          repoFullName: REPO_ROCKET, branch: 'claude/telemetry-spike', activity: 'waiting_for_user',
          startedAt: iso(now, -40 * 60 * 1000), updatedAt: iso(now, -5 * 60 * 1000), pid: 4444, branchPushed: false,
          // A model the session parser has no price for yet.
          localUsage: { primaryModel: 'claude-fixture-next', models: ['claude-fixture-next'], totalTokens: 2_400_000, credits: null, estimatedUsd: null },
        },
        agent: { light: 'amber', label: 'Needs input', detail: 'The agent asked a question and is waiting for you', blocking: false },
        pr: null,
        verdict: 'no_pr',
        verdictLabel: 'No PR yet',
      },
      {
        session: {
          key: 'cloud:copilot:fixture-5', provider: 'copilot', origin: 'cloud', client: 'Copilot cloud agent',
          sessionId: 'fixture-5', title: 'Migrate the hammock CI to reusable workflows', cwd: null,
          repoFullName: REPO_HAMMOCK, branch: 'copilot/reusable-workflows', activity: 'completed',
          startedAt: iso(now, -3 * DAY), updatedAt: iso(now, -3 * DAY + 30 * 60 * 1000),
          cloudTaskId: 'task-fixture-5',
          cloudSessions: [
            { model: 'fixture-model-large', usage: { kind: 'ai_credits', amount: 12.5 } },
            { model: 'fixture-model-small', usage: { kind: 'ai_credits', amount: 0.75 } },
          ],
        },
        agent: { light: 'green', label: 'Done', detail: 'Agent finished', blocking: false },
        pr: null,
        prError: 'HTTP 403: API rate limit exceeded for the fixture token',
        prAccount: 'test-user',
        verdict: 'no_pr',
        verdictLabel: 'PR unknown',
      },
      {
        session: {
          key: 'local:mistral-vibe:fixture-6', provider: 'mistral-vibe', origin: 'local', client: 'Mistral Vibe',
          sessionId: 'fixture-6', title: 'Tidy the launch checklist', cwd: `${LOCAL_ROOT}\\acme-labs\\rocket-sled`,
          repoFullName: REPO_ROCKET, branch: 'vibe/launch-checklist', activity: 'completed',
          startedAt: iso(now, -3 * 60 * 60 * 1000), updatedAt: iso(now, -2 * 60 * 60 * 1000), entrypoint: 'vibe-desktop',
        },
        agent: { light: 'green', label: 'Done', detail: 'The agent task completed.', blocking: false },
        pr: null,
        verdict: 'no_pr',
        verdictLabel: 'No PR yet',
      },
      {
        session: {
          key: 'aoe:0123456789abcdef', provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude',
          sessionId: '0123456789abcdef', title: 'Grease the wheel bearings', cwd: '/home/dev/code/rocket-sled',
          repoFullName: REPO_ROCKET, branch: 'fix/wheel-bearings', activity: 'idle', steerable: true,
          startedAt: iso(now, -3 * 60 * 60 * 1000), updatedAt: iso(now, -20 * 60 * 1000),
          localUsage: {
            primaryModel: 'claude-sonnet-5.5', models: ['claude-sonnet-5.5', 'claude-haiku-5.5'], totalTokens: 3_200_000,
            credits: null, estimatedUsd: 4.1, updatedAt: iso(now, -20 * 60 * 1000),
          },
        },
        agent: { light: 'green', label: 'Idle', detail: 'The agent finished its turn and is idle.', blocking: false },
        pr: null,
        verdict: 'no_pr',
        verdictLabel: 'No PR yet',
      },
    ],
    sources: {
      copilotLocal: { ok: true, count: 1 },
      claudeLocal: { ok: true, count: 2 },
      mistralVibeLocal: { ok: true, count: 1 },
      copilotCloud: { ok: true, count: 2, hidden: 1 },
      aoe: { ok: true, count: 1 },
    },
    readyCount: 1,
    refreshedAt: iso(now, 0),
  };

  const autoDismissLog: AutoDismissLogEntry[] = [{
    id: 1, notification_id: '8001', dismissed_at: iso(now, -60 * 60 * 1000), reason: 'closed_pr_dependabot',
    repo_full_name: REPO_ANVIL, subject_title: 'Bump fixture-lib from 0.9.0 to 1.0.0', subject_type: 'PullRequest',
  }];
  const today = iso(now, 0).slice(0, 10);
  const autoDismissStats: AutoDismissStats = {
    daily: [{ period: today, count: 1 }],
    weekly: [{ period: today, count: 1 }],
    monthly: [{ period: today.slice(0, 7), count: 1 }],
    today: 1,
    todayByReason: [{ reason: 'closed_pr_dependabot', count: 1 }],
    thisWeek: 1,
  };

  const backgroundTasks: BackgroundTaskStatus[] = [
    { id: 'notifications', label: 'Fetch notifications', running: false, intervalMs: 15 * 60 * 1000, nextRunAt: iso(now, 10 * 60 * 1000), lastStatus: 'success' },
  ];

  const browserSkills: BrowserSkill[] = [{
    id: 1, name: 'Fixture weather check', description: 'Reads a forecast from a fixture page',
    start_url: 'https://example.invalid/weather', instructions: 'Read the forecast', extract_selector: '.forecast', interval_minutes: 60,
    created_at: iso(now, -DAY), updated_at: iso(now, -DAY),
  }];
  const browserRuns: BrowserSkillRun[] = [];

  const agents: AgentDefinition[] = [{
    id: 1, name: 'Notification Triage', description: 'Fixture agent definition',
    system_prompt: 'You are a fixture agent.', tools_allowed: '[]',
    created_at: iso(now, -DAY), updated_at: iso(now, -DAY),
  }];

  const onedriveRoots: OnedriveRoot[] = [
    { id: 1, path: 'C:\\fixtures\\OneDrive - Acme Labs', label: 'Acme Labs', addedAt: iso(now, -30 * DAY) },
  ];

  const localIndexStatus: LocalIndexStatus = {
    running: false, progress: null, error: null, indexPath: 'C:\\fixtures\\index.sqlite',
    status: {
      schemaVersion: 2, repoCount: 3, fileCount: 120, contentCount: 100, lastRunAt: iso(now, -DAY),
      embeddings: { model: 'fixture-embed-model', chunkCount: 96, fileCount: 95, otherModels: [] },
      repos: [],
    },
  };

  const mcpConfig: McpClientConfig = {
    claudeDesktop: '{ "mcpServers": {} }',
    vscode: '{ "servers": {} }',
    claudeCode: 'claude mcp add jarvis -- node server.js',
    generic: { command: 'node', serverScriptPath: 'C:\\fixtures\\jarvis\\mcp-server\\index.js', env: {} },
    packaged: false,
    serverScriptExists: true,
    dbPath: 'C:\\fixtures\\jarvis.db',
    indexPath: localIndexStatus.indexPath,
    indexExists: true,
  };

  // Ruddr hours for the week containing `now` (weeks start on Monday, UTC dates).
  const dayMs = 86_400_000;
  const nowDay = Math.floor(now / dayMs) * dayMs;
  const weekStartMs = nowDay - ((new Date(nowDay).getUTCDay() + 6) % 7) * dayMs;
  const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const weekStart = ymd(weekStartMs);
  const acmePath = '/app/fixture-workspace/portfolio/projects/acme/acme-001-platform-migration';
  const initechPath = '/app/fixture-workspace/portfolio/projects/initech/initech-pipeline-assessment';
  const day = (i: number) => ymd(weekStartMs + i * dayMs);
  const discovery = `${acmePath}/tasks/1/details`;
  const build = `${acmePath}/tasks/2/details`;
  const internalPath = '/app/fixture-workspace/portfolio/projects/internal/internal-work';
  const undefinedTask = `${internalPath}/tasks/31/details`;
  const ruddrHoursEntries = [
    { id: 'e1', date: day(0), projectPath: acmePath, taskPath: discovery, minutes: 240, notes: 'Kick-off workshop', statusId: 'approved' },
    { id: 'e2', date: day(1), projectPath: acmePath, taskPath: build, minutes: 240, notes: null, statusId: 'approved' },
    { id: 'e3', date: day(2), projectPath: acmePath, taskPath: discovery, minutes: 120, notes: 'Interviews', statusId: 'approved' },
    { id: 'e4', date: day(2), projectPath: initechPath, taskPath: '', minutes: 360, notes: 'Pipeline review', statusId: 'pending_approval' },
    { id: 'e5', date: day(1), projectPath: internalPath, taskPath: undefinedTask, minutes: 60, notes: 'Tech Officer sync', statusId: 'approved' },
    { id: 'e6', date: day(3), projectPath: internalPath, taskPath: undefinedTask, minutes: 120, notes: 'Tech Officer sync', statusId: 'approved' },
    { id: 'e7', date: day(3), projectPath: internalPath, taskPath: undefinedTask, minutes: 60, notes: 'Recruitment interview', statusId: 'approved' },
  ];
  const ruddrHoursWeek: RuddrHoursWeek = {
    weekStart,
    fetchedAt: ymd(now) + ' 09:00:00',
    status: 'ok',
    error: null,
    totalMinutes: 1200,
    approvedMinutes: 840,
    rows: [
      { date: day(0), projectPath: acmePath, projectName: RUDDR_PROJECT, clientName: 'Acme', taskPath: discovery, taskName: 'Discovery', minutes: 240 },
      { date: day(1), projectPath: acmePath, projectName: RUDDR_PROJECT, clientName: 'Acme', taskPath: build, taskName: 'Build', minutes: 240 },
      { date: day(2), projectPath: acmePath, projectName: RUDDR_PROJECT, clientName: 'Acme', taskPath: discovery, taskName: 'Discovery', minutes: 120 },
      { date: day(2), projectPath: initechPath, projectName: RUDDR_UNLINKED_PROJECT, clientName: 'Initech', taskPath: '', taskName: null, minutes: 360 },
      { date: day(1), projectPath: internalPath, projectName: 'Internal Work', clientName: 'Internal', taskPath: undefinedTask, taskName: 'Undefined', minutes: 60 },
      { date: day(3), projectPath: internalPath, projectName: 'Internal Work', clientName: 'Internal', taskPath: undefinedTask, taskName: 'Undefined', minutes: 180 },
    ],
    entries: ruddrHoursEntries,
  };
  const ruddrHoursSummary: RuddrHoursSummary = {
    ok: true,
    status: {
      running: false, weeksCached: 12, oldestWeek: ymd(weekStartMs - 11 * 7 * dayMs), newestWeek: weekStart,
      erroredWeeks: 0, backfillDone: false, lastRunAt: iso(now, -10 * 60 * 1000), lastError: null,
      loginRequired: false, extensionOutdated: false,
    },
    groups: { 1: { weekMinutes: 480, last4WeeksMinutes: 2400, totalMinutes: 9600, lastDate: ymd(weekStartMs + dayMs) } },
    unlinked: [
      { projectName: RUDDR_UNLINKED_PROJECT, projectPath: initechPath, clientName: 'Initech', totalMinutes: 360, lastDate: ymd(weekStartMs + 2 * dayMs) },
      // Logged in an earlier week only — not listed while this week is shown.
      { projectName: 'Umbrella | Old Assessment', projectPath: '/app/fixture-workspace/portfolio/projects/umbrella/old', clientName: 'Umbrella', totalMinutes: 600, lastDate: ymd(weekStartMs - 30 * dayMs) },
    ],
    hidden: [
      { projectName: 'Internal Work', projectPath: '/app/fixture-workspace/portfolio/projects/internal/internal-work', clientName: 'Internal', totalMinutes: 8820, lastDate: ymd(weekStartMs + dayMs) },
    ],
  };

  return {
    ruddrHoursWeek, ruddrHoursSummary,
    localRepos, pruneCandidates, notifications, notificationCounts, digest, localSemanticSearch, localFileSearch,
    orgs, reposByOrg, scanFolders, dashboard, ciHealth,
    workflowSummary, groups, groupDetails, ruddrBudget, secrets, ollama, rateLimit, usageStored, aoeStatus, aoeRepositories, aoeVmStatus, aoeVmCosts, claudeStatus,
    claudeRateLimit, copilotUsage, githubAccounts, githubAccountsUsage, activeSessions, autoDismissLog, autoDismissStats, backgroundTasks,
    browserSkills, browserRuns, agents, onedriveRoots, localIndexStatus, mcpConfig,
  };
}

export type Fixtures = ReturnType<typeof createFixtures>;
