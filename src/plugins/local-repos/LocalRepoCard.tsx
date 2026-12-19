import { normalizeGitHubUrl } from '../shared/utils';
import { parseGitHubRemoteUrl } from '../shared/github-urls';
import type { LocalRepo } from '../types';

interface LocalRepoCardProps {
  repo: LocalRepo;
  notifCount?: number;
  /** All local paths for this deduplicated repo group (only passed when 2+). */
  allLocalPaths?: string[];
  /** Called when the user opens a specific local path (only used when allLocalPaths is passed). */
  onOpenPath?: (path: string) => void;
  onClick: () => void;
  /** Opens the branch cleanup panel for this repo. */
  onPrune?: () => void;
  /** Opens the Copilot settings panel for a GitHub remote of this repo. */
  onCopilotSettings?: (repoFullName: string, host: string | null) => void;
}

export function LocalRepoCard({ repo, notifCount, allLocalPaths, onOpenPath, onClick, onPrune, onCopilotSettings }: LocalRepoCardProps) {
  // Collect unique GitHub full-names from all remotes
  const githubRemotes = repo.remotes
    .map((r) => ({ name: r.name, fullName: normalizeGitHubUrl(r.url) }))
    .filter((r): r is { name: string; fullName: string } => r.fullName !== null);
  // `origin` is the repo the user works in; another GitHub remote (e.g. `upstream`) otherwise.
  // Parsed separately so every SSH form local discovery accepts counts.
  const copilotRemotes = repo.remotes
    .map((r) => ({ name: r.name, parsed: parseGitHubRemoteUrl(r.url) }))
    .filter((r): r is { name: string; parsed: { host: string; fullName: string } } => r.parsed !== null);
  const copilotRemote = (copilotRemotes.find((r) => r.name === 'origin') ?? copilotRemotes[0])?.parsed;

  const isMultiPath = allLocalPaths != null && allLocalPaths.length > 1;

  return (
    <div class="repo-card" onClick={onClick}>
      {/* Keyboard target: its click bubbles to the card's onClick, so it needs no handler of its own. */}
      <div class="repo-card-name" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <button type="button" class="card-title-btn">{repo.name}</button>
        {notifCount != null && notifCount > 0 && (
          <span
            class="notif-badge"
            title={`${notifCount} unread notification${notifCount !== 1 ? 's' : ''}`}
          >
            {notifCount}
          </span>
        )}
      </div>
      {isMultiPath ? (
        <div style={{ marginTop: '0.2rem' }}>
          <span style={{ color: '#8899aa', fontSize: '0.74rem' }}>
            {'\uD83D\uDCC1'} {allLocalPaths.length} local copies:
          </span>
          {allLocalPaths.map((p) => (
            <div
              key={p}
              style={{ display: 'flex', alignItems: 'center', gap: '0.3rem', marginTop: '0.12rem' }}
            >
              <span style={{ color: '#8899aa', fontSize: '0.74rem', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={p}>{p}</span>
              {onOpenPath && (
                <button
                  title={`Open ${p}`}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '0 0.2rem', color: '#8899aa', fontSize: '0.8rem' }}
                  onClick={(e: Event) => { e.stopPropagation(); onOpenPath(p); }}
                >
                  {'\uD83D\uDCC2'}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : (
        <div class="repo-card-desc" style={{ color: '#8899aa', fontSize: '0.74rem' }}>{repo.localPath}</div>
      )}
      <div class="repo-card-meta">
        {repo.remotes.map((r) => (
          <span key={r.name} class="repo-card-badge" title={r.url}>{r.name}</span>
        ))}
        {repo.lastScanned && (
          <span class="repo-card-date">
            scanned {new Date(repo.lastScanned).toLocaleDateString()}
          </span>
        )}
      </div>
      {(onPrune || (onCopilotSettings && copilotRemote)) && (
        <div class="repo-card-actions">
          {onPrune && (
            <button
              class="btn-link"
              title="Find merged branches and idle worktrees to delete"
              onClick={(e: Event) => { e.stopPropagation(); onPrune(); }}
            >
              Clean up branches…
            </button>
          )}
          {onCopilotSettings && copilotRemote && (
            <button
              class="btn-link"
              title={`Copilot cloud agent, Memory and Dreaming settings of ${copilotRemote.fullName}`}
              onClick={(e: Event) => { e.stopPropagation(); onCopilotSettings(copilotRemote.fullName, copilotRemote.host); }}
            >
              Copilot settings…
            </button>
          )}
        </div>
      )}
      {githubRemotes.length > 0 && (
        <div class="repo-card-meta" style={{ marginTop: '0.25rem' }}>
          {githubRemotes.map((r) => (
            <span key={r.name} class="local-linked-badge" title={`Remote: ${r.name}`}>
              {'\uD83D\uDD17'} {r.fullName}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
