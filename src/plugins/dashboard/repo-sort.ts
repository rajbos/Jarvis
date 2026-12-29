import type { HealthWarning, RepoHealthStatus } from '../types';

export type SortMode = 'attention' | 'local-activity' | 'remote-activity';

/** Most recent first; missing timestamps go to the bottom. */
function byMostRecent(a: string | null, b: string | null): number {
  return (b ? new Date(b).getTime() : 0) - (a ? new Date(a).getTime() : 0);
}

/**
 * Order the repos on the dashboard. 'attention' puts the most unread
 * notifications first, then the most warnings, then sorts by name.
 */
export function sortRepos(
  repos: RepoHealthStatus[],
  warningMap: Map<number, HealthWarning[]>,
  mode: SortMode,
): RepoHealthStatus[] {
  const warningCount = (r: RepoHealthStatus) => warningMap.get(r.localRepoId)?.length ?? 0;
  return [...repos].sort((a, b) => {
    if (mode === 'local-activity') return byMostRecent(a.lastCommitAt, b.lastCommitAt);
    if (mode === 'remote-activity') return byMostRecent(a.lastPushedAt, b.lastPushedAt);
    return b.notificationCount - a.notificationCount
      || warningCount(b) - warningCount(a)
      || a.repoName.localeCompare(b.repoName);
  });
}
