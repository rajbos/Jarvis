import type { Org, NotificationCounts } from '../types';
import { formatNumber } from '../shared/utils';

interface OrgPanelProps {
  orgs: Org[];
  directRepoCount: number;
  starredRepoCount: number;
  activeOrg: string | null;
  notifCounts: NotificationCounts | null;
  notifFetching: boolean;
  sortByNotifs: boolean;
  currentUserLogin: string | null;
  onSelectOrg: (orgLogin: string | null, displayName: string) => void;
  onNotifDive: (owner: string, displayName: string, kind: 'owner' | 'starred') => void;
  onSortToggle: () => void;
  onRefresh: () => void;
  /** Switch secrets scanning for an org's repos on or off (overrides the automatic size rule). */
  onToggleOrgSecretScan: (orgLogin: string, enabled: boolean) => void;
  /** Called after an org setting changed on the main side (e.g. a large org was approved). */
  onOrgsChanged: () => void;
}

export function OrgPanel({
  orgs,
  directRepoCount,
  starredRepoCount,
  activeOrg,
  notifCounts,
  notifFetching,
  sortByNotifs,
  currentUserLogin,
  onSelectOrg,
  onNotifDive,
  onSortToggle,
  onRefresh,
  onToggleOrgSecretScan,
  onOrgsChanged,
}: OrgPanelProps) {
  const sorted = sortByNotifs && notifCounts
    ? [...orgs].sort((a, b) => {
        const na = notifCounts.perOrg[a.login] ?? 0;
        const nb = notifCounts.perOrg[b.login] ?? 0;
        return nb - na || a.login.localeCompare(b.login);
      })
    : orgs;

  const personalCount = currentUserLogin ? (notifCounts?.perOrg[currentUserLogin] ?? 0) : 0;
  const starredCount = notifCounts?.starredTotal ?? 0;
  const totalNotifs = notifCounts?.total ?? 0;
  const fetchedAt = notifCounts?.fetchedAt ?? null;

  return (
    <div class="org-panel">
      <div class="org-panel-header" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.6rem' }}>
        <span style={{ fontWeight: 700 }}>Organizations</span>
        <span style={{ flex: 1 }} />
        {notifFetching && (
          <span style={{ fontSize: '0.7rem', color: '#667', fontStyle: 'italic' }}>refreshing\u2026</span>
        )}
        {!notifFetching && fetchedAt && (
          <span style={{ fontSize: '0.7rem', color: '#556' }} title={`Last refreshed ${new Date(fetchedAt).toLocaleTimeString()}`}>
            {new Date(fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
        <button
          type="button"
          class={`notif-refresh-btn${notifFetching ? ' notif-refresh-btn-spinning' : ''}`}
          title={notifFetching ? 'Refreshing\u2026' : 'Refresh notifications'}
          aria-label={notifFetching ? 'Refreshing\u2026' : 'Refresh notifications'}
          aria-disabled={notifFetching}
          onClick={notifFetching ? undefined : onRefresh}
        >{'\u21BB'}</button>
        {totalNotifs > 0 && (
          <button
            type="button"
            class={`notif-badge notif-badge-large notif-badge-clickable${sortByNotifs ? ' notif-badge-active' : ''}`}
            title={sortByNotifs ? 'Sorting by notifications \u2014 click to reset' : `${totalNotifs} unread \u2014 click to sort`}
            aria-label={sortByNotifs ? 'Sorting by notifications \u2014 click to reset' : `${totalNotifs} unread \u2014 click to sort`}
            onClick={onSortToggle}
          >
            {'\uD83D\uDD14'} {totalNotifs}
          </button>
        )}
        {totalNotifs === 0 && notifCounts !== null && !notifFetching && (
          <span style={{ fontSize: '0.72rem', color: '#556' }}>{'\u2714\uFE0F'}</span>
        )}
      </div>

      <div class="org-list">
        {sorted.map((org) => {
          const nc = notifCounts?.perOrg[org.login] ?? 0;
          const scanOn = org.secretScanEnabled ?? false;
          const scanAuto = org.secretScanSetting === null || org.secretScanSetting === undefined;
          const scanTitle = scanOn
            ? `Secrets scan on${scanAuto ? ' (automatic: org has at most 200 repos)' : ''} — click to turn off`
            : `Secrets scan off${scanAuto ? ' (automatic: org has more than 200 repos)' : ''} — click to turn on`;
          return (
            <div
              key={org.login}
              class={`org-item${activeOrg === org.login ? ' active' : ''}`}
              onClick={() => onSelectOrg(org.login, org.login)}
            >
              {/* Keyboard target: its click bubbles to the row's onClick, so it needs no handler of its own. */}
              <button type="button" class="org-label card-title-btn">{org.login}</button>
              <span class="org-meta-combined">
                {nc > 0 && (
                  <button
                    type="button"
                    class="notif-badge notif-badge-clickable"
                    title={`${nc} unread \u2014 click to view`}
                    aria-label={`${nc} unread \u2014 click to view`}
                    onClick={(e: MouseEvent) => { e.stopPropagation(); onNotifDive(org.login, org.login, 'owner'); }}
                  >
                    {nc}
                  </button>
                )}
                <span class="org-repos-count">{formatNumber(org.repoCount)} repo{org.repoCount !== 1 ? 's' : ''}</span>
              </span>
              <button
                type="button"
                class={`fav-star${scanOn ? ' fav-star-active' : ''}`}
                title={scanTitle}
                aria-label={scanTitle}
                onClick={(e: MouseEvent) => { e.stopPropagation(); onToggleOrgSecretScan(org.login, !scanOn); }}
              >
                {scanOn ? '\u2605' : '\u2606'}
              </button>
              {org.largeOrg && !org.largeOrgApproved && (
                <button
                  style={{ fontSize: '0.68rem', padding: '0 0.4rem', cursor: 'pointer' }}
                  title="This org has more than 500 repos, so it is skipped. Click to allow scanning it on the next discovery run."
                  onClick={(e: MouseEvent) => {
                    e.stopPropagation();
                    window.jarvis.approveLargeOrg(org.login, true).then(onOrgsChanged);
                  }}
                >
                  Approve scan
                </button>
              )}
              <label class="toggle" onClick={(e: MouseEvent) => e.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={org.discoveryEnabled}
                  onChange={(e: Event) => {
                    e.stopPropagation();
                    window.jarvis.setOrgEnabled(org.login, (e.target as HTMLInputElement).checked);
                  }}
                />
                <span class="slider" />
              </label>
            </div>
          );
        })}

        {directRepoCount > 0 && (
          <div
            class={`org-item${activeOrg === '__direct__' ? ' active' : ''}`}
            onClick={() => onSelectOrg(null, 'Personal & collaborator')}
          >
            <button type="button" class="org-label card-title-btn" style={{ fontStyle: 'italic' }}>{'\uD83D\uDC64 Personal'}</button>
            <span class="org-meta-combined">
              {personalCount > 0 && (
                <button
                  type="button"
                  class="notif-badge notif-badge-clickable"
                  title={`${personalCount} unread \u2014 click to view`}
                  aria-label={`${personalCount} unread \u2014 click to view`}
                  onClick={(e: MouseEvent) => {
                    e.stopPropagation();
                    if (currentUserLogin) onNotifDive(currentUserLogin, 'Personal', 'owner');
                  }}
                >
                  {personalCount}
                </button>
              )}
              <span class="org-repos-count">{formatNumber(directRepoCount)} repo{directRepoCount !== 1 ? 's' : ''}</span>
            </span>
          </div>
        )}

        {starredRepoCount > 0 && (
          <div
            class={`org-item${activeOrg === '__starred__' ? ' active' : ''}`}
            onClick={() => onSelectOrg('__starred__', '\u2B50 Starred')}
          >
            <button type="button" class="org-label card-title-btn" style={{ fontStyle: 'italic' }}>{'\u2B50 Starred'}</button>
            <span class="org-meta-combined">
              {starredCount > 0 && (
                <button
                  type="button"
                  class="notif-badge notif-badge-clickable"
                  title={`${starredCount} unread \u2014 click to view`}
                  aria-label={`${starredCount} unread \u2014 click to view`}
                  onClick={(e: MouseEvent) => { e.stopPropagation(); onNotifDive('', '\u2B50 Starred', 'starred'); }}
                >
                  {starredCount}
                </button>
              )}
              <span class="org-repos-count">{formatNumber(starredRepoCount)} repo{starredRepoCount !== 1 ? 's' : ''}</span>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
