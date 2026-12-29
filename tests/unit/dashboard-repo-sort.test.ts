import { describe, expect, it } from 'vitest';
import { sortRepos } from '../../src/plugins/dashboard/repo-sort';
import type { HealthWarning, RepoHealthStatus } from '../../src/plugins/types';

function repo(localRepoId: number, repoName: string, overrides: Partial<RepoHealthStatus> = {}): RepoHealthStatus {
  return {
    localRepoId,
    localPath: `C:/repos/${repoName}`,
    repoName,
    currentBranch: 'main',
    hasUpstream: true,
    upstreamRef: 'origin/main',
    noRemote: false,
    remoteCount: 1,
    notificationCount: 0,
    linkedGithubRepo: `example-org/${repoName}`,
    failedWorkflowRuns: 0,
    exists: true,
    lastCommitAt: null,
    lastPushedAt: null,
    ...overrides,
  };
}

const failed: HealthWarning = { kind: 'failed-workflows', message: '1 failed run' };
const noUpstream: HealthWarning = { kind: 'branch-no-upstream', message: 'no upstream' };
const names = (repos: RepoHealthStatus[]) => repos.map((r) => r.repoName);

describe('sortRepos', () => {
  it('attention: puts the most notifications first, compared as numbers', () => {
    const repos = [
      repo(1, 'alpha'),
      repo(2, 'bravo', { notificationCount: 5 }),
      repo(3, 'charlie', { notificationCount: 12 }),
    ];
    const warnings = new Map([[1, [failed, noUpstream]]]);
    expect(names(sortRepos(repos, warnings, 'attention'))).toEqual(['charlie', 'bravo', 'alpha']);
  });

  it('attention: breaks ties on warning count, then on name', () => {
    const repos = [repo(1, 'healthy'), repo(2, 'zulu'), repo(3, 'mike'), repo(4, 'yankee')];
    const warnings = new Map([[2, [failed]], [3, [failed]], [4, [failed, noUpstream]]]);
    expect(names(sortRepos(repos, warnings, 'attention'))).toEqual(['yankee', 'mike', 'zulu', 'healthy']);
  });

  it.each([
    ['local-activity', 'lastCommitAt'],
    ['remote-activity', 'lastPushedAt'],
  ] as const)('%s: most recent first, missing dates last, ignoring notifications', (mode, field) => {
    const repos = [
      repo(1, 'never', { notificationCount: 9 }),
      repo(2, 'old', { [field]: '2026-01-01T00:00:00Z' }),
      repo(3, 'new', { [field]: '2026-02-01T00:00:00Z' }),
    ];
    expect(names(sortRepos(repos, new Map(), mode))).toEqual(['new', 'old', 'never']);
  });

  it('does not mutate the input', () => {
    const repos = [repo(1, 'alpha'), repo(2, 'bravo', { notificationCount: 1 })];
    sortRepos(repos, new Map(), 'attention');
    expect(names(repos)).toEqual(['alpha', 'bravo']);
  });
});
