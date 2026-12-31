import { StatusBadge, type StepBadgeStatus } from '../shared/StatusBadge';

interface SecretsStepProps {
  scanned: boolean;
  scanning: boolean;
  secretCount: number;
  repoCount: number;
  /** Whether the panel this tile toggles is open. */
  open: boolean;
  onToggle: () => void;
}

export function secretsStepBadge(scanned: boolean, scanning: boolean): { status: StepBadgeStatus; label: string } {
  if (scanning) return { status: 'in-progress', label: 'Scanning' };
  if (scanned) return { status: 'completed', label: 'Scanned' };
  return { status: 'pending', label: 'Not scanned' };
}

export function SecretsStep({
  scanned,
  scanning,
  secretCount,
  repoCount,
  open,
  onToggle,
}: SecretsStepProps) {
  const { status: badgeStatus, label: badgeLabel } = secretsStepBadge(scanned, scanning);
  let detail = 'Click to scan your personal and org repos for GitHub Actions secrets.';

  if (scanning) {
    detail = 'Scanning repositories for secrets…';
  } else if (scanned) {
    detail = secretCount === 0
      ? `No secrets found across ${repoCount} repo${repoCount !== 1 ? 's' : ''}`
      : `${secretCount} secret${secretCount !== 1 ? 's' : ''} across ${repoCount} repo${repoCount !== 1 ? 's' : ''}`;
  }

  return (
    <div
      class="step secrets-step secrets-step-clickable"
      id="secrets-step"
      onClick={onToggle}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
        <h2 style={{ marginBottom: 0 }}>
          {/* Keyboard target: its click bubbles to the tile's onClick, so it needs no handler of its own. */}
          <button type="button" class="card-title-btn" aria-expanded={open}>Secrets</button> <StatusBadge status={badgeStatus} label={badgeLabel} />
        </h2>
        <span style={{ color: '#99a', fontSize: '0.8rem' }}>{'›'}</span>
      </div>
      <div style={{ fontSize: '0.85rem', color: '#aaa' }}>{detail}</div>
    </div>
  );
}
