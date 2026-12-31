import { StatusBadge, type StepBadgeStatus } from '../shared/StatusBadge';
import type { Group } from '../types';

interface GroupsStepProps {
  groups: Group[];
  /** Whether the panel this tile toggles is open. */
  open: boolean;
  onToggle: () => void;
}

export function groupsStepBadge(groupCount: number): { status: StepBadgeStatus; label: string } {
  return groupCount > 0 ? { status: 'completed', label: 'Ready' } : { status: 'pending', label: 'Configure' };
}

export function GroupsStep({ groups, open, onToggle }: GroupsStepProps) {
  const totalRepos = groups.reduce((s, g) => s + g.localRepoCount + g.githubRepoCount, 0);

  const { status: badgeStatus, label: badgeLabel } = groupsStepBadge(groups.length);
  let detail = 'Click to create source groups and assign repos to them.';

  if (groups.length > 0) {
    detail = `${groups.length} group${groups.length !== 1 ? 's' : ''} — ${totalRepos} repo${totalRepos !== 1 ? 's' : ''} assigned`;
  }

  return (
    <div
      class="step secrets-step secrets-step-clickable"
      id="groups-step"
      onClick={onToggle}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
        <h2 style={{ marginBottom: 0 }}>
          {/* Keyboard target: its click bubbles to the tile's onClick, so it needs no handler of its own. */}
          <button type="button" class="card-title-btn" aria-expanded={open}>Groups</button> <StatusBadge status={badgeStatus} label={badgeLabel} />
        </h2>
        <span style={{ color: '#99a', fontSize: '0.8rem' }}>{'›'}</span>
      </div>
      <div style={{ fontSize: '0.85rem', color: '#aaa' }}>{detail}</div>
    </div>
  );
}
