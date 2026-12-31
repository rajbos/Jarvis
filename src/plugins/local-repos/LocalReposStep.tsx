import { StatusBadge, type StepBadgeStatus } from '../shared/StatusBadge';
import { formatNumber } from '../shared/utils';
import type { ScanFolder, LocalScanProgress } from '../types';

interface LocalReposStepProps {
  folders: ScanFolder[] | null;
  scanProgress: LocalScanProgress | null;
  scanFinished: boolean;
  /** Whether the panel this tile toggles is open. */
  open: boolean;
  onToggle: () => void;
}

export function localReposStepBadge(
  folders: ScanFolder[] | null,
  scanProgress: LocalScanProgress | null,
  scanFinished: boolean,
): { status: StepBadgeStatus; label: string } {
  const configured = folders !== null && folders.length > 0;
  if (configured && (scanFinished || scanProgress?.phase === 'done')) return { status: 'completed', label: 'Ready' };
  if (configured && scanProgress?.phase === 'scanning') return { status: 'in-progress', label: 'Scanning' };
  if (configured) return { status: 'in-progress', label: 'Ready' };
  return { status: 'pending', label: 'Configure' };
}

export function LocalReposStep({
  folders,
  scanProgress,
  scanFinished,
  open,
  onToggle,
}: LocalReposStepProps) {
  const configured = folders !== null && folders.length > 0;
  const totalRepos = folders?.reduce((s, f) => s + (f.repoCount ?? 0), 0) ?? 0;
  const scanning = scanProgress?.phase === 'scanning';

  const { status: badgeStatus, label: badgeLabel } = localReposStepBadge(folders, scanProgress, scanFinished);
  let detail = 'Click to configure local repository folders.';

  if (configured && (scanFinished || scanProgress?.phase === 'done')) {
    detail = `${formatNumber(totalRepos)} local repo${totalRepos !== 1 ? 's' : ''} found`;
    const removed = scanProgress?.removed ?? 0;
    if (removed > 0) detail += ` · ${formatNumber(removed)} removed (no longer on disk)`;
  } else if (configured && scanning) {
    detail = scanProgress?.currentFolder
      ? `Scanning ${scanProgress.currentFolder}…`
      : `Scanning… (${scanProgress?.reposFound ?? 0} repos found)`;
  } else if (configured) {
    detail = `${folders!.length} folder${folders!.length !== 1 ? 's' : ''} configured — click to browse`;
  }

  return (
    <div
      class={`step local-repos-step${configured ? ' local-repos-step-clickable' : ''}`}
      id="local-repos-step"
      onClick={onToggle}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
        <h2 style={{ marginBottom: 0 }}>
          {/* Keyboard target: its click bubbles to the tile's onClick, so it needs no handler of its own. */}
          <button type="button" class="card-title-btn" aria-expanded={open}>Local Repositories</button> <StatusBadge status={badgeStatus} label={badgeLabel} />
        </h2>
        {configured && <span style={{ color: '#99a', fontSize: '0.8rem' }}>{'›'}</span>}
      </div>
      <div style={{ fontSize: '0.85rem', color: '#aaa' }}>{detail}</div>
    </div>
  );
}
