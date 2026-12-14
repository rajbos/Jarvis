import type { Database as SqlJsDatabase } from 'sql.js';
import { getConfigValue, setConfigValue } from '../../storage/database';
import type { HealthWarning, RepoHealthStatus } from '../../services/git-health';

/**
 * Repos the user dismissed from "Repos Needing Attention".
 *
 * Dismissing a repo mutes its local git warnings (no remote, branch without an
 * upstream): for a repo the user never intends to push, those warnings are
 * noise. Notifications and failed workflow runs are separate signals and are
 * never muted by this.
 *
 * Stored as a JSON array of keys in the `config` table, so no schema change.
 */
export const DISMISSED_REPOS_CONFIG_KEY = 'dashboard.dismissedRepos';

/** The git-only warning kinds a dismissal mutes. */
const DISMISSABLE_KINDS: ReadonlySet<HealthWarning['kind']> = new Set(['branch-no-upstream', 'no-remote']);

/**
 * Stable key for a repo: the linked GitHub repo when there is one (the dashboard
 * already merges clones of the same GitHub repo), else the local path. Lowercased,
 * since both GitHub names and Windows paths are case-insensitive.
 */
export function repoDismissKey(status: Pick<RepoHealthStatus, 'linkedGithubRepo' | 'localPath'>): string {
  return (status.linkedGithubRepo ?? status.localPath).toLowerCase();
}

export function readDismissedRepos(db: SqlJsDatabase): Set<string> {
  const raw = getConfigValue(db, DISMISSED_REPOS_CONFIG_KEY);
  if (!raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : []);
  } catch {
    return new Set();
  }
}

export function setRepoDismissed(db: SqlJsDatabase, key: string, dismissed: boolean): void {
  const keys = readDismissedRepos(db);
  const normalized = key.toLowerCase();
  if (dismissed) keys.add(normalized);
  else keys.delete(normalized);
  setConfigValue(db, DISMISSED_REPOS_CONFIG_KEY, JSON.stringify([...keys].sort()));
}

/** Drop the warnings a dismissal mutes; other warnings pass through unchanged. */
export function withoutDismissedWarnings(warnings: HealthWarning[]): HealthWarning[] {
  return warnings.filter((w) => !DISMISSABLE_KINDS.has(w.kind));
}
