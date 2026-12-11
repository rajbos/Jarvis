import { useState } from 'preact/hooks';
import { RepoCard } from './RepoCard';
import { IpcErrorBanner } from '../shared/IpcErrorBanner';
import type { Repo, NotificationCounts } from '../types';
import { repoWebUrl } from '../shared/github-urls';

interface RepoPanelViewProps {
  title: string;
  repos: Repo[];
  loading: boolean;
  orgLogin: string | null;
  currentUserLogin: string | null;
  notifCounts: NotificationCounts | null;
  sortByNotifs: boolean;
  favoritedRepos?: Set<string>;
  /** Set when the last load of this panel's repos failed. */
  error?: string | null;
  /** Reloads the repos for this panel; shown as a Retry button next to the error. */
  onRetry?: () => void;
  onSortToggle: () => void;
  onClose: () => void;
  onOpenRepoNotif: (repoFullName: string) => void;
  onRefreshAll?: () => void;
  refreshingAll?: boolean;
  onToggleFavoriteRepo?: (repoFullName: string) => void;
}

export function RepoPanelView({
  title,
  repos,
  loading,
  orgLogin,
  currentUserLogin,
  notifCounts,
  sortByNotifs,
  favoritedRepos,
  error,
  onRetry,
  onSortToggle,
  onClose,
  onOpenRepoNotif,
  onRefreshAll,
  refreshingAll,
  onToggleFavoriteRepo,
}: RepoPanelViewProps) {
  const [hideMyRepos, setHideMyRepos] = useState(true);

  const showFilter = orgLogin === null;
  const showOwner = orgLogin === null || orgLogin === '__starred__';

  let filteredRepos =
    showFilter && hideMyRepos && currentUserLogin
      ? repos.filter((r) => !r.full_name.startsWith(currentUserLogin + '/'))
      : repos;

  if (sortByNotifs && notifCounts) {
    filteredRepos = [...filteredRepos].sort((a, b) => {
      const na = notifCounts.perRepo[a.full_name] ?? 0;
      const nb = notifCounts.perRepo[b.full_name] ?? 0;
      return nb - na;
    });
  }

  const repoNotifTotal = notifCounts
    ? filteredRepos.reduce((s, r) => s + (notifCounts.perRepo[r.full_name] ?? 0), 0)
    : 0;

  return (
    <div class="repo-panel">
      <div class="repo-panel-header">
        <span class="repo-panel-title">{title}</span>
        <span style={{ flex: 1 }} />
        {onRefreshAll && notifCounts && repoNotifTotal > 0 && (
          <button
            type="button"
            class={`notif-refresh-btn${refreshingAll ? ' notif-refresh-btn-spinning' : ''}`}
            title={refreshingAll ? 'Refreshing\u2026' : 'Refresh notifications'}
            aria-label={refreshingAll ? 'Refreshing\u2026' : 'Refresh notifications'}
            aria-disabled={refreshingAll}
            onClick={refreshingAll ? undefined : onRefreshAll}
          >{'\u21BB'}</button>
        )}
        {notifCounts && repoNotifTotal > 0 && (
          <button
            type="button"
            class={`notif-badge notif-badge-large notif-badge-clickable${sortByNotifs ? ' notif-badge-active' : ''}`}
            title={sortByNotifs ? 'Sorting by notifications \u2014 click to reset' : `${repoNotifTotal} unread \u2014 click to sort`}
            aria-label={sortByNotifs ? 'Sorting by notifications \u2014 click to reset' : `${repoNotifTotal} unread \u2014 click to sort`}
            onClick={onSortToggle}
          >
            {'\uD83D\uDD14'} {repoNotifTotal}
          </button>
        )}
        <button class="repo-panel-close" title="Close" aria-label="Close" onClick={onClose}>&times;</button>
      </div>
      {error && (
        <IpcErrorBanner message={error} onRetry={onRetry} />
      )}
      {!error && showFilter && (
        <div class="repo-panel-filter">
          <label class="filter-label">
            <input
              type="checkbox"
              checked={hideMyRepos}
              onChange={() => setHideMyRepos(!hideMyRepos)}
            />{' '}
            Hide my repos
          </label>
        </div>
      )}
      {!error && loading && (
        <div class="repo-panel-loading">
          <span class="repo-panel-spinner" />{' '}Loading repositories...
        </div>
      )}
      {!error && !loading && (
        filteredRepos.length === 0 ? (
          <div style={{ color: '#99a', fontSize: '0.85rem', padding: '0.5rem' }}>
            {repos.length === 0 ? 'No repositories found' : 'No repositories (all filtered)'}
          </div>
        ) : (
          filteredRepos.map((repo) => {
            const nc = notifCounts?.perRepo[repo.full_name] ?? 0;
            return (
              <RepoCard
                key={repo.full_name}
                repo={repo}
                showOwner={showOwner}
                notifCount={nc}
                favorited={favoritedRepos?.has(repo.full_name)}
                onClick={nc > 0
                  ? () => void onOpenRepoNotif(repo.full_name)
                  : () => window.jarvis.openUrl(repoWebUrl(repo.full_name, repo.host))}
                onNotifClick={nc > 0 ? (e: MouseEvent) => { e.stopPropagation(); void onOpenRepoNotif(repo.full_name); } : undefined}
                onToggleFavorite={onToggleFavoriteRepo
                  ? (e: MouseEvent) => { e.stopPropagation(); onToggleFavoriteRepo(repo.full_name); }
                  : undefined}
              />
            );
          })
        )
      )}
    </div>
  );
}
