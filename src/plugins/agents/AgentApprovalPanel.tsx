// ── Agent Approval Panel ──────────────────────────────────────────────────────
// Shows structured findings from a completed agent session with approve/reject buttons.
import { useState, useEffect } from 'preact/hooks';
import { isIpcError, type AgentFinding, type AgentSession, type CopilotAvailabilityResult } from '../types';

const FINDING_ICON: Record<string, string> = {
  ignore: '✅',
  investigate: '🔍',
  action_required: '⚠️',
};

const ACTION_LABEL: Record<string, string> = {
  close_notifications: 'Dismiss notifications',
  create_issue: 'Create GitHub issue',
  clone_repo: 'Clone repository',
  assign_copilot: 'Create issue & assign Copilot coding agent',
  none: '',
};

/** Human-readable reason shown when the "assign Copilot" action is disabled. */
function copilotUnavailableReason(availability: CopilotAvailabilityResult | undefined): string | null {
  if (!availability || availability.available) return null;
  switch (availability.reason) {
    case 'not_authenticated':
      return 'Not signed in to GitHub.';
    case 'not_enabled_or_no_seat':
      return 'Copilot coding agent is not assignable for this repo — enable it in GitHub Copilot settings and make sure your account has a Copilot seat.';
    case 'repo_not_found_or_no_access':
      return 'Your GitHub account/OAuth app cannot access this repository.';
    default:
      return availability.detail ? `Could not verify Copilot availability (${availability.detail}).` : 'Could not verify Copilot availability.';
  }
}

interface FindingRowProps {
  finding: AgentFinding;
  onApprove: () => void;
  onReject: () => void;
  copilotAvailability?: CopilotAvailabilityResult;
}

function FindingRow({ finding, onApprove, onReject, copilotAvailability }: FindingRowProps) {
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const icon = FINDING_ICON[finding.finding_type] ?? '❓';
  const notifCount = (finding.action_data?.notification_ids as unknown[] | undefined)?.length ?? 0;
  const actionLabel = (() => {
    if (finding.action_type === 'close_notifications') {
      return notifCount > 0 ? `Dismiss ${notifCount} notification${notifCount === 1 ? '' : 's'}` : 'Dismiss notifications';
    }
    return ACTION_LABEL[finding.action_type] ?? finding.action_type;
  })();
  const hasAction = finding.action_type !== 'none';
  const isAssignCopilot = finding.action_type === 'assign_copilot';
  const copilotBlockedReason = isAssignCopilot ? copilotUnavailableReason(copilotAvailability) : null;
  const approveDisabled = busy || copilotBlockedReason !== null;

  const handleApprove = async () => {
    setBusy(true);
    try { await onApprove(); } finally { setBusy(false); }
  };

  const handleReject = async () => {
    setBusy(true);
    try { await onReject(); } finally { setBusy(false); }
  };

  const stateLabel = (() => {
    if (finding.execution_error) return `⚠ Failed: ${finding.execution_error}`;
    if (finding.executed_at) return '✓ Done';
    if (finding.approved === 0) return '✗ Skipped';
    if (finding.approved === 1 && !finding.executed_at) return '⏳ Executing…';
    return null;
  })();

  return (
    <div class={`agent-finding agent-finding--${finding.finding_type}`}>
      <div class="agent-finding-header">
        <span class="agent-finding-icon">{icon}</span>
        <span class="agent-finding-subject">{finding.subject}</span>
        <span class={`agent-finding-badge agent-finding-badge--${finding.finding_type}`}>
          {finding.finding_type}
        </span>
      </div>

      <p class="agent-finding-reason">{finding.reason}</p>

      {finding.pattern && (
        <p class="agent-finding-pattern">
          <strong>Pattern:</strong> {finding.pattern}
        </p>
      )}

      {(finding.action_type === 'create_issue' || isAssignCopilot) && finding.action_data && (
        <div class="agent-finding-issue-preview">
          <div class="agent-finding-issue-title">
            <strong>Issue title:</strong> {String(finding.action_data.issue_title ?? '')}
          </div>
          {finding.action_data.issue_body && (
            <div class="agent-finding-issue-toggle">
              <button class="agent-toggle-body-btn" onClick={() => setExpanded(!expanded)}>
                {expanded ? 'Hide issue body ▲' : 'Preview issue body ▼'}
              </button>
              {expanded && (
                <pre class="agent-issue-body">{String(finding.action_data.issue_body)}</pre>
              )}
            </div>
          )}
        </div>
      )}

      {isAssignCopilot && !stateLabel && (
        <p class="agent-finding-copilot-warning">
          ⚠ This creates a <strong>public GitHub issue</strong> and assigns the <strong>Copilot coding agent</strong>,
          which will open a pull request. This writes to GitHub — review the issue body above before approving.
        </p>
      )}

      {isAssignCopilot && copilotBlockedReason && !stateLabel && (
        <p class="agent-finding-copilot-blocked">🚫 Unavailable: {copilotBlockedReason}</p>
      )}

      {hasAction && (
        <div class="agent-finding-actions">
          {stateLabel ? (
            <span class={`agent-finding-state${finding.executed_at ? ' done' : finding.approved === 0 ? ' skipped' : ''}`}>
              {stateLabel}
            </span>
          ) : (
            <>
              <span class="agent-action-label">Proposed: {actionLabel}</span>
              <div class="agent-finding-btns">
                <button
                  class="agent-approve-btn"
                  onClick={() => void handleApprove()}
                  disabled={approveDisabled}
                  title={copilotBlockedReason ?? `Approve: ${actionLabel}`}
                >
                  {busy ? '…' : '✓ Yes, do it'}
                </button>
                <button
                  class="agent-reject-btn"
                  onClick={() => void handleReject()}
                  disabled={busy}
                  title="Skip this action"
                >
                  {busy ? '…' : '✗ Skip'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

// ── Escalate to Claude ────────────────────────────────────────────────────────
// Deeper analysis tier: hands the session's repo (as a local clone) to a
// read-only Claude Agent SDK session that can read workflow YAML, walk git
// history, and pull logs on demand — instead of reasoning over the fixed
// text blob the local Ollama tier gets. Gated on clone presence, the
// `claude` CLI being installed, and the account not being rate limited.
interface EscalateButtonProps {
  session: AgentSession;
}

function EscalateButton({ session }: EscalateButtonProps) {
  const [readiness, setReadiness] = useState<{ ok: boolean; reason?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setReadiness(null);
    window.jarvis.agentsEscalationReadiness(session.scope_value)
      .then((result) => {
        if (cancelled) return;
        if (isIpcError(result)) {
          setReadiness({ ok: false, reason: result.error });
          return;
        }
        setReadiness(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setReadiness({ ok: false, reason: err instanceof Error ? err.message : String(err) });
      });
    return () => { cancelled = true; };
  }, [session.scope_value]);

  const handleEscalate = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await window.jarvis.agentsEscalate(session.id);
      if (!result.ok) setError(result.error ?? 'Escalation failed');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const disabled = busy || !readiness || !readiness.ok;
  const title = !readiness
    ? 'Checking readiness…'
    : readiness.ok
      ? 'Run a deeper investigation with Claude, using this repo’s local clone'
      : readiness.reason;

  return (
    <div class="agent-escalate">
      <button class="agent-escalate-btn" onClick={() => void handleEscalate()} disabled={disabled} title={title}>
        {busy ? '…' : '🧠 Escalate to Claude'}
      </button>
      {readiness && !readiness.ok && <span class="agent-escalate-reason">{readiness.reason}</span>}
      {error && <span class="agent-escalate-reason agent-escalate-error">{error}</span>}
    </div>
  );
}

/** Sub-cent amounts keep four decimals so a cheap run doesn't read as free. */
function SessionCost({ costUsd }: { costUsd: number | null }) {
  if (costUsd === null) return null;
  return (
    <span class="agent-approval-meta agent-session-cost" title="Cost of this session as reported by the Claude CLI">
      {`Cost: $${costUsd.toFixed(costUsd > 0 && costUsd < 0.01 ? 4 : 2)}`}
    </span>
  );
}

interface AgentApprovalPanelProps {
  session: AgentSession;
  onFindingUpdate: (sessionId: number) => void;
  onNotificationsDismissed?: (ids: string[]) => void;
}

export function AgentApprovalPanel({ session, onFindingUpdate, onNotificationsDismissed }: AgentApprovalPanelProps) {
  const actionableFindings = session.findings.filter((f) => f.action_type !== 'none');
  const infoFindings = session.findings.filter((f) => f.action_type === 'none');
  const canEscalate = session.scope_type === 'repo' && session.provider !== 'claude-agent-sdk';

  const hasAssignCopilotFinding = session.findings.some((f) => f.action_type === 'assign_copilot');
  const [copilotAvailability, setCopilotAvailability] = useState<CopilotAvailabilityResult | undefined>(undefined);

  useEffect(() => {
    if (!hasAssignCopilotFinding || session.scope_type !== 'repo') return;
    let cancelled = false;
    void window.jarvis.agentsCheckCopilotAvailability(session.scope_value).then((result) => {
      if (cancelled) return;
      if (isIpcError(result)) {
        console.error('[AgentApproval] Copilot availability check failed:', result.error);
        return;
      }
      setCopilotAvailability(result);
    });
    return () => { cancelled = true; };
  }, [hasAssignCopilotFinding, session.scope_type, session.scope_value]);

  const handleApprove = async (finding: AgentFinding) => {
    await window.jarvis.agentsApproveFinding(finding.id);
    const execResult = await window.jarvis.agentsExecuteFinding(finding.id);
    if (!execResult.ok && execResult.error) {
      console.error('[AgentApproval] Execution failed:', execResult.error);
    }
    // Use the server-confirmed dismissed IDs (avoids relying on LLM-generated action_data)
    if (execResult.ok && finding.action_type === 'close_notifications') {
      // Fall back to action_data IDs if the server returned an empty array
      const serverIds = execResult.dismissedIds ?? [];
      const ids = serverIds.length > 0
        ? serverIds
        : (finding.action_data?.notification_ids as string[] | undefined) ?? [];
      console.log('[AgentApproval] close_notifications executed, dismissedIds:', ids);
      if (ids.length > 0) {
        onNotificationsDismissed?.(ids);
        // Auto-reject any other pending close_notifications findings that overlap
        // the same IDs — they're now stale and would be no-ops if executed.
        const dismissedSet = new Set(ids);
        for (const other of session.findings) {
          if (other.id === finding.id) continue;
          if (other.action_type !== 'close_notifications') continue;
          if (other.approved !== null || other.executed_at) continue; // already decided
          const otherIds = (other.action_data?.notification_ids as string[] | undefined) ?? [];
          if (otherIds.some((id) => dismissedSet.has(id))) {
            await window.jarvis.agentsRejectFinding(other.id);
          }
        }
      }
    }
    onFindingUpdate(session.id);
  };

  const handleReject = async (finding: AgentFinding) => {
    await window.jarvis.agentsRejectFinding(finding.id);
    onFindingUpdate(session.id);
  };

  if (session.findings.length === 0) {
    return (
      <div class="agent-approval-panel">
        <p class="agent-no-findings">No structured findings were produced by the agent.</p>
        <SessionCost costUsd={session.cost_usd} />
        {canEscalate && <EscalateButton session={session} />}
      </div>
    );
  }

  return (
    <div class="agent-approval-panel">
      <div class="agent-approval-header">
        <span class="agent-approval-title">{'🔎 Agent Findings'}</span>
        <span class="agent-approval-meta">
          {session.agent_name} · {session.scope_value}
        </span>
        <SessionCost costUsd={session.cost_usd} />
      </div>

      {canEscalate && <EscalateButton session={session} />}

      {actionableFindings.length > 0 && (
        <div class="agent-findings-section">
          <h4 class="agent-findings-section-title">Proposed Actions</h4>
          {actionableFindings.map((f) => (
            <FindingRow
              key={f.id}
              finding={f}
              onApprove={() => handleApprove(f)}
              onReject={() => handleReject(f)}
              copilotAvailability={f.action_type === 'assign_copilot' ? copilotAvailability : undefined}
            />
          ))}
        </div>
      )}

      {infoFindings.length > 0 && (
        <div class="agent-findings-section">
          <h4 class="agent-findings-section-title">Informational Findings</h4>
          {infoFindings.map((f) => (
            <FindingRow
              key={f.id}
              finding={f}
              onApprove={() => Promise.resolve()}
              onReject={() => Promise.resolve()}
            />
          ))}
        </div>
      )}
    </div>
  );
}
