import { useState, useEffect, useCallback } from 'preact/hooks';
import { isIpcError, type NotificationDigest, type DigestRepoGroup, type DigestPrRow } from '../types';
import { apiUrlToWebUrl, repoWebUrl } from '../shared/github-urls';
import { relativeAge, notifDescription } from '../shared/utils';
import { startPolling } from '../shared/polling';

/** How often the panel re-asks the main process for a fresh digest. */
const DIGEST_POLL_MS = 60_000;

const LIGHT_TITLE: Record<string, string> = {
  green: 'All checks passed',
  red: 'Check failures',
  pending: 'Checks still running or unknown',
};

function prWebUrl(row: DigestPrRow, host: string | null | undefined): string {
  if (row.subjectUrl) {
    return apiUrlToWebUrl(row.subjectUrl).replace(/\/pulls\/(\d+)$/, '/pull/$1');
  }
  return `${repoWebUrl(row.repoFullName, host)}/pulls`;
}

function PrRow({ row, host }: { row: DigestPrRow; host: string | null | undefined }) {
  const light = row.checks.light;
  return (
    <div
      class="org-item digest-pr-row"
      style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '0.25rem', cursor: 'pointer' }}
      onClick={() => window.jarvis.openUrl(prWebUrl(row, host))}
      title={row.checks.detail}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', width: '100%' }}>
        <span class={`digest-light digest-light--${light}`} title={`${LIGHT_TITLE[light]}: ${row.checks.label}`} />
        <button type="button" class="org-label card-title-btn" style={{ flex: 1, fontWeight: 500, whiteSpace: 'normal', lineHeight: 1.35 }}>
          #{row.prNumber} {row.title}
        </button>
        <span class="repo-card-badge">{row.checks.label}</span>
      </div>
      <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap', paddingLeft: '1.1rem' }}>
        <span class="repo-card-badge">{notifDescription('PullRequest', row.reason)}</span>
        {row.actor && <span class="repo-card-badge">{row.actor}</span>}
        <span class="repo-card-date">{relativeAge(row.updatedAt)}</span>
        <span class="repo-card-date">open PR</span>
      </div>
    </div>
  );
}

function RepoGroup({ group, onOpenRepo }: { group: DigestRepoGroup; onOpenRepo: (repoFullName: string, host: string | null) => void }) {
  const reasonChips = Object.entries(group.byReason).sort((a, b) => b[1] - a[1]).slice(0, 4);
  return (
    <div class="digest-repo-group">
      <div
        class="org-item digest-repo-header"
        style={{ borderRadius: '6px 6px 0 0', marginBottom: 0, cursor: 'pointer' }}
        onClick={() => onOpenRepo(group.repoFullName, group.host)}
      >
        <button type="button" class="org-label card-title-btn">{group.repoFullName}</button>
        <span class="notif-badge">{group.total}</span>
      </div>
      {reasonChips.length > 0 && (
        <div class="digest-repo-chips">
          {reasonChips.map(([reason, count]) => (
            <span key={reason} class="repo-card-badge">{reason} ×{count}</span>
          ))}
          {group.actors.slice(0, 3).map((a) => (
            <span key={a.login} class="repo-card-badge" title={`${a.count} notification(s) from ${a.login}`}>{a.login}</span>
          ))}
        </div>
      )}
      {group.prs.map((p) => (
        <PrRow key={p.prKey} row={p} host={group.host} />
      ))}
      {group.others.map((o) => (
        <div
          key={o.id}
          class="org-item"
          style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '0.25rem', cursor: 'pointer' }}
          onClick={() => { if (o.subjectUrl) window.jarvis.openUrl(apiUrlToWebUrl(o.subjectUrl)); }}
        >
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', width: '100%' }}>
            <button type="button" class="org-label card-title-btn" style={{ flex: 1, fontWeight: 400, whiteSpace: 'normal', lineHeight: 1.35 }}>{o.title}</button>
          </div>
          <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap', paddingLeft: '1.1rem' }}>
            <span class="repo-card-badge">{notifDescription(o.subjectType, o.reason)}</span>
            <span class="repo-card-date">{relativeAge(o.updatedAt)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

interface DigestPanelProps {
  onClose: () => void;
  onOpenRepo?: (repoFullName: string, host: string | null) => void;
}

export function DigestPanel({ onClose, onOpenRepo }: DigestPanelProps) {
  const [digest, setDigest] = useState<NotificationDigest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      const d = await window.jarvis.getNotificationDigest();
      if (isIpcError(d)) {
        setError(d.error);
      } else {
        setError(null);
        setDigest(d);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const stop = startPolling(() => { void load(); }, DIGEST_POLL_MS);
    const off = window.jarvis.onNotificationDigestUpdated((d) => setDigest(d));
    return () => { stop(); off(); };
  }, [load]);

  const handleOpenRepo = onOpenRepo ?? ((repoFullName: string, host: string | null) => { void window.jarvis.openUrl(repoWebUrl(repoFullName, host)); });

  return (
    <div class="repo-panel digest-panel">
      <div class="repo-panel-header">
        <span class="repo-panel-title">
          {'\uD83D\uDCCB'} Digest
          {digest && digest.total > 0 && (
            <span class="notif-badge notif-badge-large" style={{ marginLeft: '0.4rem' }}>{digest.total}</span>
          )}
        </span>
        <button
          type="button"
          class={`notif-refresh-btn${refreshing ? ' notif-refresh-btn-spinning' : ''}`}
          title={refreshing ? 'Refreshing…' : 'Recompute the digest now'}
          aria-label={refreshing ? 'Refreshing…' : 'Recompute the digest now'}
          aria-disabled={refreshing}
          onClick={refreshing ? undefined : () => void load(true)}
        >{'\u21BB'}</button>
        <button class="repo-panel-close" title="Close" aria-label="Close" onClick={onClose}>&times;</button>
      </div>

      {digest?.rateLimited && (
        <div class="digest-banner">GitHub rate limit hit while fetching some PR checks — shown as unknown.</div>
      )}

      {loading && <div style={{ color: '#99a', fontSize: '0.85rem', padding: '0.5rem' }}>Computing digest…</div>}
      {error && <div style={{ color: '#f88', fontSize: '0.85rem', padding: '0.5rem' }}>Digest failed: {error}</div>}
      {!loading && !error && digest && digest.total === 0 && (
        <div style={{ color: '#99a', fontSize: '0.85rem', padding: '0.5rem' }}>No unread notifications — inbox zero.</div>
      )}
      {!loading && !error && digest && digest.repos.map((g) => (
        <RepoGroup key={g.repoFullName} group={g} onOpenRepo={handleOpenRepo} />
      ))}
      {digest && (
        <div class="digest-footer">
          {digest.prCount} PR{digest.prCount === 1 ? '' : 's'} · computed {relativeAge(digest.generatedAt)}
        </div>
      )}
    </div>
  );
}
