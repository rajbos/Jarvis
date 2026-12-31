import { StatusBadge } from '../shared/StatusBadge';
import type { AoeStatus } from '../types';

interface AoeStepProps {
  status: AoeStatus | null;
  /** Why the status could not be read at all. */
  error: string | null;
  /** How many of the sessions have a merged PR, as of the last sweep. */
  mergedCount: number;
  /** Whether the panel this tile toggles is open. */
  open: boolean;
  onToggle: () => void;
}

type Badge = 'pending' | 'completed' | 'in-progress' | 'error';

/** Names the merged ones, because Agent Sessions leaves those out. */
export function sessionCountLabel(count: number, mergedCount: number): string {
  // The sweep may be older than the count.
  const merged = Math.min(count, mergedCount);
  return `${count} session${count === 1 ? '' : 's'}${merged > 0 ? `, ${merged} merged` : ''}`;
}

function describe(status: AoeStatus, mergedCount: number): { badge: Badge; label: string; detail: string } {
  switch (status.state) {
    case 'not_configured':
      return { badge: 'pending', label: 'Not set up', detail: 'Optional: show the agent sessions of Agent of Empires, also from another machine.' };
    case 'connected':
      return { badge: 'completed', label: 'Connected', detail: `${sessionCountLabel(status.sessionCount ?? 0, mergedCount)} on ${status.url}` };
    case 'offline':
      return { badge: 'in-progress', label: 'Not reachable', detail: 'The machine is off or the VPN is down. Jarvis shows the last known sessions and connects when it is back.' };
    case 'token_refused':
      return { badge: 'error', label: 'Token refused', detail: 'The machine answers, but does not accept the token. Click to enter a new one.' };
    case 'token_missing':
      return { badge: 'error', label: 'Token missing', detail: 'There is an address, but no readable token. Click to enter it.' };
    case 'url_not_allowed':
      return { badge: 'error', label: 'Address not allowed', detail: 'Use https, or http to this machine or a private address. Click to change it.' };
    case 'error':
      return { badge: 'error', label: 'Error', detail: status.error ?? 'The Agent of Empires API did not answer as expected.' };
  }
}

export function aoeStepBadge(status: AoeStatus | null, error: string | null): { status: Badge; label: string } {
  if (error) return { status: 'error', label: 'Error' };
  if (!status) return { status: 'in-progress', label: 'Checking...' };
  const { badge, label } = describe(status, 0);
  return { status: badge, label };
}

export function AoeStep({ status, error, mergedCount, open, onToggle }: AoeStepProps) {
  let view: ReturnType<typeof describe> = { badge: 'in-progress', label: 'Checking...', detail: 'Looking for the Agent of Empires sessions API…' };
  if (error) view = { badge: 'error', label: 'Error', detail: error };
  else if (status) view = describe(status, mergedCount);
  const ready = status !== null || error !== null;

  return (
    <div class="step ollama-step-clickable" id="aoe-step" onClick={ready ? onToggle : undefined}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
        <h2 style={{ marginBottom: 0 }}>
          {/* Keyboard target: its click bubbles to the tile's onClick, so it needs no handler of its own. */}
          {ready ? <button type="button" class="card-title-btn" aria-expanded={open}>Agent of Empires</button> : 'Agent of Empires'}{' '}
          <StatusBadge status={view.badge} label={view.label} />
        </h2>
        {ready && <span style={{ color: '#99a', fontSize: '0.8rem' }}>{'›'}</span>}
      </div>
      <div style={{ fontSize: '0.85rem', color: '#aaa', overflowWrap: 'anywhere' }}>{view.detail}</div>
    </div>
  );
}
