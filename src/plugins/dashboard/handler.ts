import type { Database as SqlJsDatabase } from 'sql.js';
import type { BrowserWindow } from 'electron';
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import {
  checkRepoHealth,
  deriveWarnings,
  type DashboardSummary,
  type RepoHealthStatus,
  type HealthWarning,
} from '../../services/git-health';
import { listLocalRepos } from '../../services/local-discovery';
import { normalizeGitHubUrl } from '../../services/local-discovery';
import { safeHandle } from '../ipc-utils';
import { logger } from '../../services/logger';
import { saveDatabase } from '../../storage/database';
import { readDismissedRepos, repoDismissKey, setRepoDismissed, withoutDismissedWarnings } from './dismissed-repos';
import { CI_HEALTH_WINDOW_DAYS, computeCiHealth, type CiHealthReport, type CiRunInput } from '../../services/ci-health';

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Look up the GitHub full_name linked to a local repo (via github_repo_id).
 */
function getLinkedGithubFullName(db: SqlJsDatabase, githubRepoId: number | null): string | null {
  if (!githubRepoId) return null;
  const stmt = db.prepare('SELECT full_name FROM github_repos WHERE id = ?');
  try {
    stmt.bind([githubRepoId]);
    const found = stmt.step() ? (stmt.getAsObject() as { full_name: string }) : null;
    return found?.full_name ?? null;
  } finally {
    stmt.free();
  }
}

/**
 * Count unread notifications for a given repo full_name.
 */
function getRepoNotifCount(db: SqlJsDatabase, repoFullName: string | null): number {
  if (!repoFullName) return 0;
  const stmt = db.prepare(
    'SELECT COUNT(*) AS cnt FROM github_notifications WHERE repo_full_name = ? AND unread = 1',
  );
  try {
    stmt.bind([repoFullName]);
    stmt.step();
    const { cnt } = stmt.getAsObject() as { cnt: number };
    return cnt;
  } finally {
    stmt.free();
  }
}

/**
 * Count failed workflow runs in the last 7 days for a given repo full_name.
 */
function getFailedRunCount(db: SqlJsDatabase, repoFullName: string | null): number {
  if (!repoFullName) return 0;
  const stmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM github_workflow_runs
     WHERE repo_full_name = ? AND conclusion = 'failure'
       AND run_started_at >= datetime('now', '-7 days')`,
  );
  try {
    stmt.bind([repoFullName]);
    stmt.step();
    const { cnt } = stmt.getAsObject() as { cnt: number };
    return cnt;
  } finally {
    stmt.free();
  }
}

/**
 * Look up last_pushed_at for a GitHub repo.
 */
function getLastPushedAt(db: SqlJsDatabase, repoFullName: string | null): string | null {
  if (!repoFullName) return null;
  const stmt = db.prepare('SELECT last_pushed_at FROM github_repos WHERE full_name = ? LIMIT 1');
  try {
    stmt.bind([repoFullName]);
    const found = stmt.step() ? (stmt.getAsObject() as { last_pushed_at: string | null }) : null;
    return found?.last_pushed_at ?? null;
  } finally {
    stmt.free();
  }
}

// ── IPC registration ──────────────────────────────────────────────────────────

export function registerHandlers(
  db: SqlJsDatabase,
  _getWindow: () => BrowserWindow | null,
): void {
  /**
   * dashboard:get-summary
   * Build a full dashboard summary by scanning all local repos, enriching
   * with notification counts + workflow run data from the DB.
   * 
   * Repos are deduplicated by their GitHub full_name (linkedGithubRepo) to avoid
   * showing the same GitHub repository multiple times when it's cloned in different
   * locations on disk.
   */
  safeHandle('dashboard:get-summary', async (): Promise<DashboardSummary> => {
    try {
      const localRepos = listLocalRepos(db);
      const dismissedKeys = readDismissedRepos(db);

      // Map: deduplication key -> array of {status, repo} for local clones
      // For repos with a GitHub link, the key is the GitHub full_name
      // For repos without a GitHub link, the key is the local path (to keep them separate)
      const dedupKeyToEntries = new Map<string, Array<{ status: RepoHealthStatus; repoId: number }>>();

      for (const repo of localRepos) {
        // Resolve linked GitHub repo full_name
        let linkedGithubRepo = getLinkedGithubFullName(db, repo.linkedGithubRepoId);

        // Also try resolving via remote URLs if not linked
        if (!linkedGithubRepo && repo.remotes.length > 0) {
          for (const remote of repo.remotes) {
            const fullName = normalizeGitHubUrl(remote.url);
            if (fullName) {
              linkedGithubRepo = fullName;
              break;
            }
          }
        }

        const notifCount = getRepoNotifCount(db, linkedGithubRepo);
        const failedRuns = getFailedRunCount(db, linkedGithubRepo);
        const lastPushedAt = getLastPushedAt(db, linkedGithubRepo);

        const status = checkRepoHealth(
          repo.id,
          repo.localPath,
          repo.name,
          linkedGithubRepo,
          notifCount,
          failedRuns,
          lastPushedAt,
        );

        // Determine the deduplication key
        // If the repo has a GitHub link, group by GitHub full_name
        // Otherwise, use the local path to keep each local-only repo separate
        const dedupKey = linkedGithubRepo || repo.localPath;

        // Group by deduplication key
        if (!dedupKeyToEntries.has(dedupKey)) {
          dedupKeyToEntries.set(dedupKey, []);
        }
        dedupKeyToEntries.get(dedupKey)!.push({ status, repoId: repo.id });
      }

      // Build the final repos array with deduplication
      const repos: RepoHealthStatus[] = [];
      const warnings: { repoId: number; warnings: HealthWarning[] }[] = [];
      let totalNotifications = 0;
      let totalFailedRuns = 0;

      for (const [_dedupKey, entries] of dedupKeyToEntries) {
        // Pick the entry with the most recent lastCommitAt as the representative
        const bestEntry = entries.reduce((best, current) => {
          // If current has a more recent commit, it becomes the best
          if (current.status.lastCommitAt && best.status.lastCommitAt) {
            return current.status.lastCommitAt > best.status.lastCommitAt ? current : best;
          }
          // If only current has a commit time, it's better
          if (current.status.lastCommitAt && !best.status.lastCommitAt) {
            return current;
          }
          // If only best has a commit time, keep it
          if (!current.status.lastCommitAt && best.status.lastCommitAt) {
            return best;
          }
          // Neither has commit time, pick the first one
          return best;
        });

        const dismissKey = repoDismissKey(bestEntry.status);
        const attentionDismissed = dismissedKeys.has(dismissKey);
        repos.push({ ...bestEntry.status, dismissKey, attentionDismissed });

        const allWarnings = deriveWarnings(bestEntry.status);
        const repoWarnings = attentionDismissed ? withoutDismissedWarnings(allWarnings) : allWarnings;
        if (repoWarnings.length > 0) {
          warnings.push({ repoId: bestEntry.repoId, warnings: repoWarnings });
        }

        // Add to totals (only once per deduplicated repo)
        totalNotifications += bestEntry.status.notificationCount;
        totalFailedRuns += bestEntry.status.failedWorkflowRuns;
      }

      return {
        repos,
        warnings,
        totalRepos: repos.length,
        // Any warning kind (git, notifications, failed runs) needs attention —
        // `warnings` only holds entries with at least one warning.
        reposWithWarnings: warnings.length,
        totalNotifications,
        totalFailedRuns,
        generatedAt: new Date().toISOString(),
      };
    } catch (err) {
      logger.error('[dashboard] dashboard:get-summary error:', err);
      return {
        repos: [],
        warnings: [],
        totalRepos: 0,
        reposWithWarnings: 0,
        totalNotifications: 0,
        totalFailedRuns: 0,
        generatedAt: new Date().toISOString(),
      };
    }
  });

  /**
   * dashboard:set-repo-dismissed
   * Dismiss (or restore) a repo in "Repos Needing Attention". Mutes only its
   * git warnings; see dismissed-repos.ts.
   */
  safeHandle('dashboard:set-repo-dismissed', async (_event, dismissKey: string, dismissed: boolean): Promise<{ ok: boolean }> => {
    if (typeof dismissKey !== 'string' || dismissKey.trim() === '') return { ok: false };
    setRepoDismissed(db, dismissKey, dismissed === true);
    saveDatabase();
    return { ok: true };
  });

  /**
   * dashboard:get-ci-health
   * Failure rate / flaky / duration-drift trends across all cached workflow
   * runs. Reads only the local cache - no GitHub API calls.
   */
  safeHandle('dashboard:get-ci-health', async (): Promise<CiHealthReport> => {
    const stmt = db.prepare(
      `SELECT repo_full_name, workflow_id, workflow_name, head_sha, conclusion, status,
              run_started_at, updated_at
       FROM github_workflow_runs
       WHERE run_started_at >= datetime('now', ?)`,
    );
    const runs: CiRunInput[] = [];
    try {
      stmt.bind([`-${CI_HEALTH_WINDOW_DAYS} days`]);
      while (stmt.step()) {
        const r = stmt.getAsObject() as Record<string, string | null>;
        runs.push({
          repoFullName: r.repo_full_name as string,
          workflowId: r.workflow_id,
          workflowName: r.workflow_name,
          headSha: r.head_sha,
          conclusion: r.conclusion,
          status: r.status,
          runStartedAt: r.run_started_at,
          updatedAt: r.updated_at,
        });
      }
    } finally {
      stmt.free();
    }
    return computeCiHealth(runs);
  });

  /**
   * dashboard:push-branch-upstream
   * Run `git push --set-upstream origin <branch>` in the repo directory
   * and return the result so the UI can show success/failure.
   */
  safeHandle(
    'dashboard:push-branch-upstream',
    async (_event, repoPath: string, branch: string): Promise<{ ok: boolean; error?: string; output?: string }> => {
      // Validate the repo path exists and is a git repo
      if (!existsSync(join(repoPath, '.git'))) {
        return { ok: false, error: 'Not a git repository' };
      }
      // Strict branch-name validation to prevent command injection
      if (!/^[\w.\-/]+$/.test(branch)) {
        return { ok: false, error: 'Invalid branch name' };
      }

      return new Promise((resolve) => {
        execFile(
          'git',
          ['push', '--set-upstream', 'origin', branch],
          { cwd: repoPath, timeout: 60_000 },
          (err, stdout, stderr) => {
            if (err) {
              resolve({ ok: false, error: stderr?.trim() || err.message });
            } else {
              resolve({ ok: true, output: (stderr?.trim() || stdout?.trim()) });
            }
          },
        );
      });
    },
  );
}
