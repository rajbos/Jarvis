import { StatusBadge, type StepBadgeStatus } from '../shared/StatusBadge';
import type { ClaudeStatus, ClaudeRateLimit } from '../types';

interface ClaudeStepProps {
  status: ClaudeStatus | null;
  rateLimit: ClaudeRateLimit | null;
  /** Whether the panel this tile toggles is open. */
  open: boolean;
  onToggle: () => void;
}

export function claudeStepBadge(status: ClaudeStatus | null, rateLimit: ClaudeRateLimit | null): { status: StepBadgeStatus; label: string } {
  if (status === null) return { status: 'in-progress', label: 'Checking...' };
  if (!status.connected) return { status: 'pending', label: 'Not connected' };
  if (rateLimit?.limited) return { status: 'pending', label: 'Rate limited' };
  return { status: 'completed', label: 'Connected' };
}

export function ClaudeStep({ status, rateLimit, open, onToggle }: ClaudeStepProps) {
  const { status: badgeStatus, label: badgeLabel } = claudeStepBadge(status, rateLimit);
  let detail = 'Looking for Claude Code credentials…';

  if (status !== null) {
    if (status.connected) {
      const plan = status.subscriptionType ? ` (${status.subscriptionType})` : '';
      if (rateLimit?.limited) {
        detail = 'Claude usage limit reached — see the ticker below for the reset time.';
      } else {
        detail = `Using your Claude${plan} account via Claude Code credentials — click for rate limit details`;
      }
    } else {
      detail = 'Click to sign in with your Claude account.';
    }
  }

  return (
    <div
      class="step ollama-step-clickable"
      id="claude-step"
      onClick={status !== null ? onToggle : undefined}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.4rem' }}>
        <h2 style={{ marginBottom: 0 }}>
          {/* Keyboard target: its click bubbles to the tile's onClick, so it needs no handler of its own. */}
          {status !== null ? <button type="button" class="card-title-btn" aria-expanded={open}>Claude AI</button> : 'Claude AI'} <StatusBadge status={badgeStatus} label={badgeLabel} />
        </h2>
        {status !== null && (
          <span style={{ color: '#99a', fontSize: '0.8rem' }}>{'›'}</span>
        )}
      </div>
      <div style={{ fontSize: '0.85rem', color: '#aaa' }}>{detail}</div>
    </div>
  );
}
