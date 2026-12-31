import type { BrowserWindow } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import { TaskScheduler } from './task-scheduler';
import type { TaskRunRecord, TaskStatus } from './task-scheduler';
import { getScanFolders } from '../services/local-discovery';
import { startLocalScanIfNeeded } from '../plugins/local-repos/handler';
import { runBootWorkflowCheck, syncGitHubNotifications, runAutoDismissSweep, refreshNotificationDigest } from '../plugins/notifications/handler';
import { refreshRuddrProjectsInBackground, prewarmRuddrCache, hoursDiscoveryDeps } from '../plugins/groups/handler';
import { runRuddrHoursDiscovery } from '../plugins/groups/ruddr-hours-discovery';
import { checkCopilotUsage } from '../plugins/copilot-usage/handler';
import { getLatestActiveSessionsSnapshot, runActiveSessionsSweep } from '../plugins/active-sessions/handler';
import { checkClaudeTokenValidity } from '../plugins/claude/handler';
import { getWebhookRelayConfig } from '../agent/config';
import { expirePrLookups } from '../services/pr-lookup-cache';
import { listedPrsChanged, pollWebhookRelay, takeChangedPrs } from '../services/webhook-relay';
import { runReadmeBatch } from '../services/github-repo-catalog';
import { moveReadmesToStore } from '../services/readme-store';
import { getDatabasePath } from '../storage/database';
import { getReadmeDbPath } from '../storage/db-file';
import { runSecretsBatch } from '../services/github-secrets';
import { loadGitHubPat } from '../services/github-oauth';
import { accessForPrimary } from '../services/github-repo-access';
import { safeHandle, safeSend } from '../plugins/ipc-utils';
import { runDueSkills } from '../plugins/browser-companion/skill-runner';
import { logger } from '../services/logger';
import { countGitHubApiCalls, summarizeGitHubApiCalls } from '../services/github-api';
import { recordUsageSample } from '../services/usage-history';
import { TaskFailureAlerter, recordTaskFailure, getRecentTaskFailures } from './task-failure-log';
import type { TaskFailureEntry } from './task-failure-log';

/**
 * The workflow-run cache is filled at startup and then refreshed on this interval,
 * so run data does not go stale while the app stays open for days. Each run only
 * refetches repos whose cache is older than WORKFLOW_CACHE_MAX_AGE_MS.
 */
export const WORKFLOW_CACHE_PREWARM_INTERVAL_MS = 60 * 60 * 1000;
export const LOCAL_DISCOVERY_INITIAL_DELAY_MS = 30_000;
export const LOCAL_DISCOVERY_INTERVAL_MS = 60 * 60 * 1000;
export const RUDDR_REFRESH_INITIAL_DELAY_MS = 30_000;
export const RUDDR_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
export const RUDDR_HOURS_INITIAL_DELAY_MS = 5 * 60 * 1000;
export const RUDDR_HOURS_INTERVAL_MS = 10 * 60 * 1000;
export const GITHUB_NOTIFICATIONS_INITIAL_DELAY_MS = 60_000;
export const GITHUB_NOTIFICATIONS_INTERVAL_MS = 5 * 60 * 1000;
export const NOTIFICATION_DIGEST_INITIAL_DELAY_MS = 90_000;
export const NOTIFICATION_DIGEST_INTERVAL_MS = 5 * 60 * 1000;
export const GITHUB_AUTO_DISMISS_INITIAL_DELAY_MS = 90_000;
export const GITHUB_AUTO_DISMISS_INTERVAL_MS = 10 * 60 * 1000;
export const COPILOT_USAGE_INITIAL_DELAY_MS = 20_000;
export const COPILOT_USAGE_INTERVAL_MS = 30 * 60 * 1000;
export const ACTIVE_SESSIONS_INITIAL_DELAY_MS = 20_000;
export const ACTIVE_SESSIONS_INTERVAL_MS = 2 * 60 * 1000;
export const REPO_CATALOG_INITIAL_DELAY_MS = 120_000;
export const REPO_CATALOG_INTERVAL_MS = 60 * 1000;
export const README_STORE_INITIAL_DELAY_MS = 150_000;
export const README_STORE_INTERVAL_MS = 60 * 60 * 1000;
export const SECRETS_SCAN_INITIAL_DELAY_MS = 180_000;
export const SECRETS_SCAN_INTERVAL_MS = 5 * 60 * 1000;
export const BROWSER_SKILLS_INITIAL_DELAY_MS = 60_000;
export const BROWSER_SKILLS_INTERVAL_MS = 60 * 1000;
export const GITHUB_API_SUMMARY_INITIAL_DELAY_MS = 10 * 60 * 1000;
export const GITHUB_API_SUMMARY_INTERVAL_MS = 10 * 60 * 1000;
export const WEBHOOK_RELAY_INITIAL_DELAY_MS = 15_000;
export const WEBHOOK_RELAY_INTERVAL_MS = 30 * 1000;
export const CLAUDE_TOKEN_CHECK_INITIAL_DELAY_MS = 30_000;
export const CLAUDE_TOKEN_CHECK_INTERVAL_MS = 30 * 60 * 1000;

let scheduler: TaskScheduler | null = null;

function broadcastTaskUpdate(getWindow: () => BrowserWindow | null, record: TaskRunRecord): void {
  const win = getWindow();
  safeSend(win, 'tasks:run-complete', record);
}

function registerTask(
  taskScheduler: TaskScheduler,
  getWindow: () => BrowserWindow | null,
  definition: Parameters<TaskScheduler['register']>[0],
): void {
  taskScheduler.register({
    ...definition,
    run: async () => {
      const result = await definition.run();
      return result;
    },
  });
}

export function createBackgroundTaskScheduler(
  db: SqlJsDatabase,
  getWindow: () => BrowserWindow | null,
): TaskScheduler {
  const alerter = new TaskFailureAlerter();
  const taskScheduler: TaskScheduler = new TaskScheduler((record) => {
    if (record.status === 'failed') recordTaskFailure(db, record);
    alerter.handle(record, taskScheduler.getTask(record.taskId)?.label ?? record.taskId);
    broadcastTaskUpdate(getWindow, record);
  });

  registerTask(taskScheduler, getWindow, {
    id: 'github-workflow-cache-prewarm',
    label: 'GitHub workflow cache prewarm',
    // No initial delay: startBackgroundTasks runs it right away when GitHub is ready.
    intervalMs: WORKFLOW_CACHE_PREWARM_INTERVAL_MS,
    run: async () => {
      await runBootWorkflowCheck(db, getWindow);
      return { ok: true };
    },
  });

  registerTask(taskScheduler, getWindow, {
    id: 'local-discovery',
    label: 'Local repo discovery',
    initialDelayMs: LOCAL_DISCOVERY_INITIAL_DELAY_MS,
    intervalMs: LOCAL_DISCOVERY_INTERVAL_MS,
    run: () => {
      const folders = getScanFolders(db);
      if (folders.length === 0) return { skipped: true, reason: 'No scan folders configured' };
      const started = startLocalScanIfNeeded(db, getWindow);
      return { started, folderCount: folders.length };
    },
  });

  registerTask(taskScheduler, getWindow, {
    id: 'ruddr-project-refresh',
    label: 'Ruddr project refresh',
    initialDelayMs: RUDDR_REFRESH_INITIAL_DELAY_MS,
    intervalMs: RUDDR_REFRESH_INTERVAL_MS,
    run: () => refreshRuddrProjectsInBackground(db, getWindow, true),
  });

  // Trickle-load the member's Ruddr hours: a few week pages per run in a
  // background tab, newest weeks first, then backwards in time.
  registerTask(taskScheduler, getWindow, {
    id: 'ruddr-hours-discovery',
    label: 'Ruddr hours discovery',
    initialDelayMs: RUDDR_HOURS_INITIAL_DELAY_MS,
    intervalMs: RUDDR_HOURS_INTERVAL_MS,
    run: () => runRuddrHoursDiscovery(db, hoursDiscoveryDeps(db, getWindow)),
  });

  registerTask(taskScheduler, getWindow, {
    id: 'github-notifications-sync',
    label: 'GitHub notifications sync',
    initialDelayMs: GITHUB_NOTIFICATIONS_INITIAL_DELAY_MS,
    intervalMs: GITHUB_NOTIFICATIONS_INTERVAL_MS,
    run: () => syncGitHubNotifications(db, getWindow),
  });

  registerTask(taskScheduler, getWindow, {
    id: 'github-auto-dismiss',
    label: 'GitHub auto-dismiss sweep',
    initialDelayMs: GITHUB_AUTO_DISMISS_INITIAL_DELAY_MS,
    intervalMs: GITHUB_AUTO_DISMISS_INTERVAL_MS,
    run: () => runAutoDismissSweep(db, getWindow),
  });

  // Recompute the notification digest (per-repo grouping + PR check traffic
  // lights) on a schedule and push it to the renderer. Runs just after the
  // notifications sync so it digests fresh data.
  registerTask(taskScheduler, getWindow, {
    id: 'notifications-digest',
    label: 'Notification digest',
    initialDelayMs: NOTIFICATION_DIGEST_INITIAL_DELAY_MS,
    intervalMs: NOTIFICATION_DIGEST_INTERVAL_MS,
    run: async () => {
      const digest = await refreshNotificationDigest(db, getWindow);
      return {
        repos: digest.repoCount,
        total: digest.total,
        prs: digest.prCount,
        rateLimited: digest.rateLimited,
        sources: digest.sources,
      };
    },
  });

  registerTask(taskScheduler, getWindow, {
    id: 'copilot-ai-credit-usage',
    label: 'Copilot AI credit usage check',
    initialDelayMs: COPILOT_USAGE_INITIAL_DELAY_MS,
    intervalMs: COPILOT_USAGE_INTERVAL_MS,
    run: async () => {
      const usage = await checkCopilotUsage(db, getWindow);
      if (!usage.configured) return { skipped: true, reason: 'GitHub not connected' };
      if (usage.error) throw new Error(usage.error);
      return { creditsUsed: usage.creditsUsed, budgetCredits: usage.budgetCredits };
    },
  });

  registerTask(taskScheduler, getWindow, {
    id: 'claude-token-validity',
    label: 'Claude token validity check',
    initialDelayMs: CLAUDE_TOKEN_CHECK_INITIAL_DELAY_MS,
    intervalMs: CLAUDE_TOKEN_CHECK_INTERVAL_MS,
    run: async () => {
      const result = await checkClaudeTokenValidity(db);
      if (!result.configured) return { skipped: true, reason: 'Claude not connected' };
      if (result.error) throw new Error(result.error);
      return { valid: result.valid, limited: result.limited };
    },
  });

  registerTask(taskScheduler, getWindow, {
    id: 'active-sessions-readiness',
    label: 'Agent sessions PR readiness',
    initialDelayMs: ACTIVE_SESSIONS_INITIAL_DELAY_MS,
    intervalMs: ACTIVE_SESSIONS_INTERVAL_MS,
    run: () => runActiveSessionsSweep(db, getWindow),
  });

  // Trickle-load README excerpts for the searchable repo catalog: a small
  // batch per minute, until every discovered repo has one.
  registerTask(taskScheduler, getWindow, {
    id: 'github-repo-catalog',
    label: 'Repo catalog README trickle',
    initialDelayMs: REPO_CATALOG_INITIAL_DELAY_MS,
    intervalMs: REPO_CATALOG_INTERVAL_MS,
    run: async () => {
      const result = await runReadmeBatch(db);
      return { ...result };
    },
  });

  // Move the README excerpts loaded above out of the main database. Hourly,
  // because each move rewrites the whole README store.
  registerTask(taskScheduler, getWindow, {
    id: 'readme-store-move',
    label: 'README store update',
    initialDelayMs: README_STORE_INITIAL_DELAY_MS,
    intervalMs: README_STORE_INTERVAL_MS,
    run: async () => {
      const dbPath = getDatabasePath();
      if (!dbPath) return { skipped: true, reason: 'Database path unknown' };
      return { ...(await moveReadmesToStore(db, getReadmeDbPath(dbPath))) };
    },
  });

  // Trickle-scan GitHub Actions secret names across personal and org repos:
  // a small batch every few minutes, skipping repos unchanged since their last scan.
  registerTask(taskScheduler, getWindow, {
    id: 'github-secrets-scan',
    label: 'Repo secrets scan trickle',
    initialDelayMs: SECRETS_SCAN_INITIAL_DELAY_MS,
    intervalMs: SECRETS_SCAN_INTERVAL_MS,
    run: async () => {
      const primary = await accessForPrimary(db);
      if (!primary) return { skipped: true, reason: 'GitHub not connected' };
      const { errors, ...result } = await runSecretsBatch(db, { ownerLogin: primary.login, patToken: loadGitHubPat(db) });
      return { ...result, errorCount: errors.length };
    },
  });

  // Run browser skills that have an interval configured. Skips quietly while
  // no browser extension is connected; each run goes through the same
  // background-tab path as a manual run.
  registerTask(taskScheduler, getWindow, {
    id: 'browser-skills-scheduled',
    label: 'Scheduled browser skills',
    initialDelayMs: BROWSER_SKILLS_INITIAL_DELAY_MS,
    intervalMs: BROWSER_SKILLS_INTERVAL_MS,
    run: async () => ({ ...(await runDueSkills(db)) }),
  });

  // Push-based PR updates: poll the user's webhook relay (docs/WEBHOOK-RELAY.md)
  // and re-run the agent-sessions sweep right away when a listed PR changed.
  registerTask(taskScheduler, getWindow, {
    id: 'github-webhook-relay-poll',
    label: 'GitHub webhook relay poll',
    initialDelayMs: WEBHOOK_RELAY_INITIAL_DELAY_MS,
    intervalMs: WEBHOOK_RELAY_INTERVAL_MS,
    run: async () => {
      const relay = getWebhookRelayConfig();
      if (!relay) return { skipped: true, reason: 'No webhook relay configured (config.json → webhookRelay)' };
      const poll = await pollWebhookRelay(db, relay);
      if (poll.error) throw new Error(poll.error);
      const changed = takeChangedPrs();
      const listed = (getLatestActiveSessionsSnapshot()?.entries ?? []).flatMap((e) => (e.pr ? [e.pr] : []));
      const relevant = listedPrsChanged(changed, listed);
      if (relevant.length > 0) {
        logger.info(`[WebhookRelay] ${relevant.length} listed PR(s) changed (${relevant.slice(0, 5).join(', ')}) — refreshing agent sessions`);
        expirePrLookups(relevant);
        void taskScheduler.runNow('active-sessions-readiness');
      }
      return { fetched: poll.fetched, relevant: poll.relevant, listedChanged: relevant.length, cursor: poll.cursor };
    },
  });

  // Periodic insight into what is draining the GitHub REST/GraphQL budget:
  // one info line per window with the calls grouped by feature and URL shape.
  let summarySince = Date.now();
  registerTask(taskScheduler, getWindow, {
    id: 'github-api-usage-summary',
    label: 'GitHub API usage summary',
    initialDelayMs: GITHUB_API_SUMMARY_INITIAL_DELAY_MS,
    intervalMs: GITHUB_API_SUMMARY_INTERVAL_MS,
    run: () => {
      const now = Date.now();
      const summary = summarizeGitHubApiCalls(summarySince, 8);
      const counts = countGitHubApiCalls(summarySince);
      const minutes = Math.round((now - summarySince) / 60_000);
      summarySince = now;
      // One stored sample per window: calls per credential (for the API usage
      // dialog's history), always including the status-bar tokens so the
      // series exist even in a quiet window.
      const series: Record<string, { value: number; limit: null }> = { total: { value: counts.total, limit: null } };
      for (const token of new Set(['oauth', 'pat', ...Object.keys(counts.byToken)])) series[token] = { value: counts.byToken[token] ?? 0, limit: null };
      recordUsageSample('github-api-calls', { at: now, series });
      if (!summary) return { calls: 0, minutes };
      logger.info(`[GitHubAPI] last ${minutes}m: ${summary}`);
      return { calls: counts.total, minutes };
    },
  });

  return taskScheduler;
}

export function startBackgroundTasks(
  db: SqlJsDatabase,
  getWindow: () => BrowserWindow | null,
  options: { githubReady: boolean } = { githubReady: true },
): TaskScheduler {
  scheduler?.stop();
  scheduler = createBackgroundTaskScheduler(db, getWindow);
  scheduler.start();

  void prewarmRuddrCache(db).catch((err: unknown) => {
    logger.warn('[Tasks] Ruddr cache pre-warm failed:', err instanceof Error ? err.message : String(err));
  });

  if (options.githubReady) {
    void scheduler.runNow('github-workflow-cache-prewarm');
  }

  return scheduler;
}

export function stopBackgroundTasks(): void {
  scheduler?.stop();
  scheduler = null;
}

export function getBackgroundTaskScheduler(): TaskScheduler | null {
  return scheduler;
}

export function registerTaskIpcHandlers(db?: SqlJsDatabase): void {
  safeHandle('tasks:recent-failures', (): TaskFailureEntry[] => (db ? getRecentTaskFailures(db) : []));
  safeHandle('tasks:list', (): TaskStatus[] => scheduler?.listTasks() ?? []);
  safeHandle('tasks:run-now', async (_event, taskId: string): Promise<TaskRunRecord | { ok: false; error: string }> => {
    if (typeof taskId !== 'string' || taskId.length === 0) return { ok: false, error: 'Invalid taskId' };
    if (!scheduler) return { ok: false, error: 'Task scheduler is not running' };
    return await scheduler.runNow(taskId);
  });
}
