// ── Agent sessions view ───────────────────────────────────────────────────────
// Shows every running Copilot / Claude session (local or cloud), the PR it is
// working on, and traffic lights for the stages that gate human review:
//   Agent (informational) · Checks · Copilot review  →  verdict
import { useEffect, useState } from 'preact/hooks';
import { NewAoeSessionButton } from './AoeSessionStart';
import { AoeStartButton, type AoeStart } from './aoe-start-button';
import type {
  ActiveSessionEntry,
  ActiveSessionSourceStatus,
  ActiveSessionsSnapshot,
  AgentActionKind,
  AgentActionResult,
  AgentProvider,
  LocalSessionUsage,
  ReadinessStage,
} from '../types';
import type { CloudTaskSession } from '../../services/copilot-agent-tasks';
import { isIpcError } from '../types';
import { formatEstimatedUsd, formatPrCost, formatTokens } from './cost-format';
import { ClaudeIcon, CopilotIcon } from '../shared/BrandIcons';

function ProviderIcon({ provider }: { provider: AgentProvider }) {
  if (provider === 'claude') {
    return (
      <span class="as-provider as-provider--claude" title="Claude Code">
        <ClaudeIcon size={18} />
      </span>
    );
  }
  if (provider === 'mistral-vibe') {
    return (
      <span class="as-provider as-provider--vibe" title="Mistral Vibe" aria-label="Mistral Vibe">
        <svg viewBox="0 0 24 24" width={18} height={18} aria-hidden="true">
          <path fill="currentColor" d="M3 3h4v4H3zM17 3h4v4h-4zM7 7h4v4H7zM13 7h4v4h-4zM10 11h4v4h-4zM3 15h4v4H3zM17 15h4v4h-4z" />
        </svg>
      </span>
    );
  }
  if (provider === 'other') {
    return <span class="as-provider as-provider--other" title="Another agent" aria-label="Another agent">🤖</span>;
  }
  return (
    <span class="as-provider as-provider--copilot" title="GitHub Copilot">
      <CopilotIcon size={18} />
    </span>
  );
}

function Light({ name, stage }: { name: string; stage: ReadinessStage }) {
  return (
    <div class={`as-light as-light--${stage.light}${stage.blocking ? ' as-light--blocking' : ''}`} title={`${name}: ${stage.detail}`}>
      <span class="as-light-dot" />
      <span class="as-light-text">
        <span class="as-light-name">{name}</span>
        <span class="as-light-label">{stage.label}</span>
      </span>
    </div>
  );
}

const NO_PR_STAGE: ReadinessStage = { light: 'grey', label: '—', detail: 'No pull request linked yet.', blocking: false };

function formatCredits(usage: CloudTaskSession['usage']): string | null {
  if (!usage) return null;
  if (usage.kind === 'premium_requests') {
    return `${usage.amount % 1 === 0 ? usage.amount : usage.amount.toFixed(1)} premium req`;
  }
  return formatCreditAmount(usage.amount);
}

function formatCreditAmount(amount: number): string {
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(2)} credits`;
}

/** Chip text for a local or Agent of Empires session: exact Copilot credits, an estimated dollar cost, or tokens when no price is known. */
function formatLocalUsage(usage: LocalSessionUsage): { label: string; title: string } {
  const model = usage.primaryModel ?? 'session';
  const more = usage.models.length > 1 ? ` +${usage.models.length - 1}` : '';
  const tokens = `${formatTokens(usage.totalTokens)} tokens`;
  const calculated = usage.updatedAt ? `\nSub-agents included. Calculated ${new Date(usage.updatedAt).toLocaleString()}` : '';
  const models = `${usage.models.join(', ') || 'unknown model'}${calculated}`;
  if (usage.credits !== null) {
    return {
      label: `${model}${more} · ${formatCreditAmount(usage.credits)}`,
      title: `Billed so far (from the local session log): ${formatCreditAmount(usage.credits)}, ${tokens}
Models: ${models}`,
    };
  }
  if (usage.estimatedUsd === null) {
    return {
      label: `${model}${more} · ${tokens}`,
      title: `No cost estimate: no price known for this model yet
Models: ${models}`,
    };
  }
  return {
    label: `${model}${more} · ${formatEstimatedUsd(usage.estimatedUsd)}`,
    title: `Estimated at API list prices from ${tokens} — not a bill
Models: ${models}`,
  };
}

/** "14:32" for today, "Yesterday 14:32" / "Mon 14:32" / "12 Sep 14:32" otherwise. */
function formatLastActive(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const dayStart = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  if (days <= 0) return time;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

function openUrl(url: string) {
  void window.jarvis.openUrl(url);
}

/** What "Open" will do for this session, for the button tooltip. */
function openHint(entry: ActiveSessionEntry): string {
  const s = entry.session;
  if (s.origin === 'cloud') {
    if (s.cloudTaskId && s.repoFullName) return 'Open the task in the GitHub Copilot app';
    if (entry.pr) return 'Open the pull request on GitHub';
    return 'Open the task on github.com';
  }
  if (s.provider === 'copilot') return s.client.startsWith('Copilot app') ? 'Open this session in the GitHub Copilot app' : 'Resume this Copilot CLI session in a terminal';
  if (s.provider === 'mistral-vibe') return 'Mistral Vibe Desktop cannot open a session from outside the app — switch to it there';
  if (s.entrypoint === 'claude-desktop') return 'Claude Desktop cannot resume a session by link — opens a new Claude Code session in the same folder';
  return 'Resume this Claude Code session in a terminal';
}

function promptHint(kind: 'fix_checks' | 'resolve_conflicts', entry: ActiveSessionEntry): string {
  const s = entry.session;
  const what = kind === 'fix_checks' ? 'fix the failing checks' : 'resolve the merge conflicts';
  if (s.origin === 'cloud') return `Comment on the PR asking @copilot to ${what}`;
  if (s.origin === 'aoe') return `Send a prompt to this Agent of Empires session to ${what}`;
  if (s.provider === 'copilot') {
    if (s.steerable) return `Send a prompt into the running Copilot session to ${what}`;
    return s.client.startsWith('Copilot app')
      ? `Start a new Copilot app session on the PR with a prompt to ${what}`
      : `Resume the Copilot CLI session in a terminal with a prompt to ${what}`;
  }
  if (s.provider === 'mistral-vibe') {
    return s.orchestrator
      ? `Copy a prompt for the orchestrator session that started this one, asking it to ${what} — paste it there in Mistral Vibe`
      : `Copy a prompt to ${what} — paste it into this session in Mistral Vibe`;
  }
  if (s.entrypoint === 'claude-desktop') return `Open a new Claude Code session in this folder with a prompt to ${what} (press Enter to send)`;
  return `Resume the Claude Code session in a terminal with a prompt to ${what}`;
}

/** Row buttons: bring the session forward, or hand the agent a follow-up for a failing / conflicting PR. */
function SessionActions({ entry }: { entry: ActiveSessionEntry }) {
  const [busy, setBusy] = useState<AgentActionKind | null>(null);
  const [outcome, setOutcome] = useState<AgentActionResult | null>(null);
  const pr = entry.pr;
  const open = pr?.state === 'OPEN';
  const reachable = !entry.session.offline;
  const canFixChecks = reachable && open && pr.checks.pending === 0 && pr.checks.failed > 0;
  const canResolve = reachable && open && pr.mergeable === 'CONFLICTING';

  const run = async (kind: AgentActionKind) => {
    setBusy(kind);
    setOutcome(null);
    try {
      const result = await window.jarvis.runAgentSessionAction(entry.session.key, kind);
      setOutcome(result);
    } catch (err) {
      setOutcome({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div class="as-actions">
      {entry.session.origin !== 'aoe' && (
        <button class="as-action" disabled={busy !== null} title={openHint(entry)} onClick={() => void run('open')}>
          {busy === 'open' ? 'Opening…' : '↗ Open session'}
        </button>
      )}
      {entry.session.origin === 'aoe' && entry.session.aoeUrl && (
        <button class="as-action" title="Open this session in Agent of Empires" onClick={() => openUrl(entry.session.aoeUrl!)}>
          ↗ Open in aoe
        </button>
      )}
      {entry.session.steerable && (
        <button
          class="as-action"
          disabled={busy !== null}
          title={`Send “Where are we?” to the session — it answers in ${entry.session.origin === 'aoe' ? 'Agent of Empires' : 'its own window'}`}
          onClick={() => void run('nudge')}
        >
          {busy === 'nudge' ? 'Sending…' : '💬 Where are we?'}
        </button>
      )}
      {canFixChecks && (
        <button class="as-action as-action--fix" disabled={busy !== null} title={promptHint('fix_checks', entry)} onClick={() => void run('fix_checks')}>
          {busy === 'fix_checks' ? 'Sending…' : `🛠 Fix ${pr.checks.failed} failing check${pr.checks.failed === 1 ? '' : 's'}`}
        </button>
      )}
      {canResolve && (
        <button class="as-action as-action--fix" disabled={busy !== null} title={promptHint('resolve_conflicts', entry)} onClick={() => void run('resolve_conflicts')}>
          {busy === 'resolve_conflicts' ? 'Sending…' : '⚔ Resolve conflicts'}
        </button>
      )}
      {outcome && (
        <span
          class={`as-action-outcome${outcome.ok ? (outcome.kind === 'clipboard' ? ' as-action-outcome--todo' : '') : ' as-action-outcome--error'}`}
          title={outcome.ok ? outcome.prompt ?? outcome.message : outcome.error}
        >
          {outcome.ok ? `${outcome.kind === 'clipboard' ? '📋' : '✓'} ${outcome.message}` : `✗ ${outcome.error}`}
        </span>
      )}
    </div>
  );
}

const ORIGIN_LABELS: Record<ActiveSessionEntry['session']['origin'], string> = { local: '🖥 Local', cloud: '☁ Cloud', aoe: '🏰 AoE' };

function SessionRow({ entry, dimmed }: { entry: ActiveSessionEntry; dimmed: boolean }) {
  const { session, pr } = entry;
  const prCost = pr && entry.prCost ? formatPrCost(entry.prCost) : null;
  const folder = session.cwd?.split(/[\\/]/).filter(Boolean).pop() ?? null;
  const title = session.title ?? pr?.title ?? folder ?? session.sessionId.slice(0, 8);

  return (
    <div class={`as-row as-row--${entry.verdict}${dimmed ? ' as-row--dimmed' : ''}`} title={dimmed ? 'The Agent of Empires VM is not up, so this session cannot be worked on right now.' : undefined}>
      <ProviderIcon provider={session.provider} />
      <div class="as-row-main">
        <div class="as-row-title" title={title}>{title}</div>
        <div class="as-row-meta">
          <span class={`as-chip as-chip--${session.origin}`}>{ORIGIN_LABELS[session.origin]}</span>
          <span class="as-row-client">{session.client}</span>
          {session.repoFullName && <span class="as-row-repo">{session.repoFullName}</span>}
          {session.branch && <span class="as-row-branch" title="Branch">⎇ {session.branch}</span>}
          {session.branch && session.branchPushed === false && !pr && (
            <span class="as-chip as-chip--unpushed" title="This branch only exists locally — it has not been pushed to any remote yet.">
              ⚠ Not pushed
            </span>
          )}
          {(session.cloudSessions ?? []).slice(0, 3).map((cs, i) => (
            <span key={i} class="as-chip as-chip--model" title={`Copilot cloud agent session: ${cs.model ?? 'unknown model'}`}>
              {cs.model ?? 'session'}{formatCredits(cs.usage) ? ` · ${formatCredits(cs.usage)}` : ''}
            </span>
          ))}
          {session.localUsage && (() => {
            const { label, title } = formatLocalUsage(session.localUsage);
            return <span class="as-chip as-chip--model" title={title}>{label}</span>;
          })()}
          {(session.cloudSessions?.length ?? 0) > 3 && (
            <span class="as-chip as-chip--model" title={`${session.cloudSessions!.length} Copilot cloud agent sessions`}>
              +{session.cloudSessions!.length - 3} more
            </span>
          )}
          {session.updatedAt && (
            <span class="as-row-active" title={`Last active ${new Date(session.updatedAt).toLocaleString()}`}>
              🕒 {formatLastActive(session.updatedAt)}
            </span>
          )}
          {pr && (
            <button class="as-pr-link" title={`Open ${pr.url}`} onClick={() => openUrl(pr.url)}>
              #{pr.prNumber}
            </button>
          )}
          {prCost && <span class="as-chip as-chip--pr-cost" title={prCost.title}>{prCost.label}</span>}
          {pr?.isDraft && <span class="as-chip as-chip--draft">Draft</span>}
          {pr?.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && (
            <span class="as-chip as-chip--conflicts" title={`This PR has merge conflicts with ${pr.baseRef ?? 'its base branch'} and cannot be merged until they are resolved.`}>
              ⚔ Conflicts
            </span>
          )}
          {pr?.state === 'OPEN' && pr.newComments && (
            <button
              class="as-chip as-chip--comments"
              title={`Unresolved review comments since the last push, by ${pr.newComments.authors.map((a) => `@${a}`).join(', ')}. Opens the oldest.`}
              onClick={() => openUrl(pr.newComments!.url)}
            >
              💬 {pr.newComments.count} new comment{pr.newComments.count === 1 ? '' : 's'}
            </button>
          )}
          {entry.prAccount && (
            <span class="as-chip as-chip--account" title={`PR checked as @${entry.prAccount} — the account assigned to this repo or its owner (Settings → GitHub Accounts)`}>
              as @{entry.prAccount}
            </span>
          )}
        </div>
        {entry.prError && <div class="as-row-error" title={entry.prError}>PR lookup failed: {entry.prError}</div>}
        <SessionActions entry={entry} />
      </div>
      <div class="as-lights">
        <Light name="Agent" stage={entry.agent} />
        <Light name="Checks" stage={pr?.checks ?? NO_PR_STAGE} />
        <Light name="Copilot review" stage={pr?.copilotReview ?? NO_PR_STAGE} />
      </div>
      <div class={`as-verdict as-verdict--${entry.verdict}`}>{entry.verdictLabel}</div>
    </div>
  );
}

type StateFilter = 'all' | 'no_pr' | 'ready' | 'waiting' | 'attention';

const STATES: Array<{ key: Exclude<StateFilter, 'all'>; label: string; description: string }> = [
  { key: 'no_pr', label: 'No PR yet', description: 'Sessions that have not opened a pull request.' },
  { key: 'ready', label: 'Ready for review', description: 'Open PRs where every check has finished and Copilot (if attached) reviewed the latest commit.' },
  { key: 'waiting', label: 'Waiting', description: 'Open PRs still waiting on checks or the Copilot review.' },
  { key: 'attention', label: 'Needs attention', description: 'Open PRs with failed checks, merge conflicts or unresolved review comments.' },
];

function matchesState(entry: ActiveSessionEntry, state: StateFilter): boolean {
  if (state === 'all') return true;
  if (state === 'attention') {
    const pr = entry.pr;
    return !!pr && pr.state === 'OPEN' && (pr.checks.light === 'red' || pr.mergeable === 'CONFLICTING' || !!pr.newComments);
  }
  return entry.verdict === state;
}

const FILTER_STORAGE_KEY = 'active-sessions-filters';
interface StoredFilters { filter: SourceFilter; stateFilter: StateFilter; showMerged: boolean; showStale: boolean }

function loadFilters(): StoredFilters {
  const defaults: StoredFilters = { filter: 'all', stateFilter: 'all', showMerged: false, showStale: false };
  try {
    const raw = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) ?? 'null') as Partial<StoredFilters> | null;
    if (!raw || typeof raw !== 'object') return defaults;
    const sources: string[] = ['all', ...SOURCES.map((x) => x.key)];
    const states: string[] = ['all', ...STATES.map((x) => x.key)];
    return {
      filter: typeof raw.filter === 'string' && sources.includes(raw.filter) ? raw.filter as SourceFilter : 'all',
      stateFilter: typeof raw.stateFilter === 'string' && states.includes(raw.stateFilter) ? raw.stateFilter as StateFilter : 'all',
      showMerged: raw.showMerged === true,
      showStale: raw.showStale === true,
    };
  } catch {
    return defaults;
  }
}

function StatePills({ entries, state, onChange }: { entries: ActiveSessionEntry[]; state: StateFilter; onChange: (s: StateFilter) => void }) {
  return (
    <div class="as-pills" role="group" aria-label="Filter by session state">
      <button class={`as-pill${state === 'all' ? ' as-pill--active' : ''}`} aria-pressed={state === 'all'} onClick={() => onChange('all')}>
        Any state <span class="as-pill-count">{entries.length}</span>
      </button>
      {STATES.map(({ key, label, description }) => (
        <button
          key={key}
          class={`as-pill${state === key ? ' as-pill--active' : ''}`}
          aria-pressed={state === key}
          title={description}
          onClick={() => onChange(state === key ? 'all' : key)}
        >
          {label} <span class="as-pill-count">{entries.filter((e) => matchesState(e, key)).length}</span>
        </button>
      ))}
    </div>
  );
}

type SourceKey = keyof ActiveSessionsSnapshot['sources'];
type SourceFilter = 'all' | SourceKey;

const SOURCES: Array<{ key: SourceKey; label: string; description: string }> = [
  { key: 'copilotLocal', label: 'Copilot local', description: 'Running Copilot CLI / app sessions on this machine (~/.copilot/session-state).' },
  { key: 'claudeLocal', label: 'Claude local', description: 'Running Claude Code sessions on this machine (~/.claude/sessions).' },
  { key: 'mistralVibeLocal', label: 'Vibe local', description: 'Mistral Vibe Desktop sessions on this machine (~/.vibe/logs/session): open ones, plus ones that finished in the last 24h.' },
  { key: 'copilotCloud', label: 'Copilot cloud', description: 'Your Copilot cloud agent tasks from the GitHub agent tasks API (last 24h).' },
  { key: 'aoe', label: 'AoE', description: 'Agent of Empires sessions, from the machine set on the Setup tab.' },
];

function sourceOf(entry: ActiveSessionEntry): SourceKey {
  if (entry.session.origin === 'aoe') return 'aoe';
  if (entry.session.origin === 'cloud') return 'copilotCloud';
  if (entry.session.provider === 'mistral-vibe') return 'mistralVibeLocal';
  return entry.session.provider === 'claude' ? 'claudeLocal' : 'copilotLocal';
}

function sourceTooltip(description: string, s: ActiveSessionSourceStatus): string {
  const lines = [description];
  if (s.skipped) lines.push(`Skipped${s.error ? `: ${s.error}` : ''}`);
  else if (!s.ok) lines.push(`Error: ${s.error ?? 'unknown'}`);
  else if (s.offline) lines.push('Not connected: the machine is off or the VPN is down. Showing the last known sessions.');
  if (s.hidden) lines.push(`${s.hidden} finished task(s) hidden because their PR was closed without merging.`);
  return lines.join('\n');
}

function SourcePills({ snapshot, entries, filter, onChange, showMerged, mergedCount, onToggleMerged, showStale, staleCount, onToggleStale }: {
  snapshot: ActiveSessionsSnapshot;
  /** Entries that pass the merged filter; the pill counts are based on these. */
  entries: ActiveSessionEntry[];
  filter: SourceFilter;
  onChange: (f: SourceFilter) => void;
  showMerged: boolean;
  mergedCount: number;
  onToggleMerged: () => void;
  showStale: boolean;
  staleCount: number;
  onToggleStale: () => void;
}) {
  const counts: Record<SourceKey, number> = { copilotLocal: 0, claudeLocal: 0, mistralVibeLocal: 0, copilotCloud: 0, aoe: 0 };
  for (const entry of entries) counts[sourceOf(entry)]++;

  return (
    <div class="as-pills" role="group" aria-label="Filter by source">
      <button
        class={`as-pill${filter === 'all' ? ' as-pill--active' : ''}`}
        aria-pressed={filter === 'all'}
        onClick={() => onChange('all')}
      >
        All <span class="as-pill-count">{entries.length}</span>
      </button>
      {/* Agent of Empires is optional: no pill until it is configured. */}
      {SOURCES.filter(({ key }) => key !== 'aoe' || !snapshot.sources.aoe.skipped).map(({ key, label, description }) => {
        const status = snapshot.sources[key];
        const state = status.skipped ? ' as-pill--skipped' : !status.ok ? ' as-pill--error' : '';
        const active = filter === key;
        return (
          <button
            key={key}
            class={`as-pill${active ? ' as-pill--active' : ''}${state}`}
            aria-pressed={active}
            title={sourceTooltip(description, status)}
            onClick={() => onChange(active ? 'all' : key)}
          >
            {label}{' '}
            <span class="as-pill-count">
              {status.skipped ? 'off' : !status.ok ? '!' : counts[key]}
            </span>
            {status.hidden ? <span class="as-pill-hidden">+{status.hidden} hidden</span> : null}
          </button>
        );
      })}
      <button
        class={`as-pill as-pill--merged${showMerged ? ' as-pill--active' : ''}`}
        aria-pressed={showMerged}
        title={showMerged ? 'Showing sessions whose PR is merged — click to hide them.' : 'Sessions whose PR is merged are hidden — click to show them.'}
        onClick={onToggleMerged}
      >
        Merged <span class="as-pill-count">{mergedCount}</span>
      </button>
      <button
        class={`as-pill as-pill--stale${showStale ? ' as-pill--active' : ''}`}
        aria-pressed={showStale}
        title={showStale ? 'Showing idle cloud sessions that never produced a PR — click to hide them.' : 'Idle cloud sessions that never produced a PR (3+ days old) are hidden — click to show them.'}
        onClick={onToggleStale}
      >
        Stale <span class="as-pill-count">{staleCount}</span>
      </button>
    </div>
  );
}

/** Agent of Empires is invisible until it is set up, so say once that it exists. */
const AOE_HINT_DISMISSED_KEY = 'aoe-hint-dismissed';

function AoeHint({ onOpenSetup }: { onOpenSetup: () => void }) {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(AOE_HINT_DISMISSED_KEY) === 'true');
  if (dismissed) return null;
  return (
    <div class="as-hint">
      <span>Using Agent of Empires, here or on another machine?</span>
      <button class="as-hint-link" onClick={onOpenSetup}>Set it up to see its sessions</button>
      <button
        class="as-hint-close"
        title="Do not show this again"
        aria-label="Dismiss the Agent of Empires hint"
        onClick={() => { localStorage.setItem(AOE_HINT_DISMISSED_KEY, 'true'); setDismissed(true); }}
      >
        &times;
      </button>
    </div>
  );
}

export function ActiveSessionsPanel({ onOpenAoeSetup, aoeStart, aoeSetUp }: { onOpenAoeSetup: () => void; aoeStart: AoeStart; /** Known to be set up, even if the last sweep was before that. */ aoeSetUp: boolean }) {
  const [snapshot, setSnapshot] = useState<ActiveSessionsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stored] = useState(loadFilters);
  const [filter, setFilter] = useState<SourceFilter>(stored.filter);
  const [stateFilter, setStateFilter] = useState<StateFilter>(stored.stateFilter);
  const [showMerged, setShowMerged] = useState(stored.showMerged);
  const [showStale, setShowStale] = useState(stored.showStale);

  useEffect(() => {
    try {
      localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({ filter, stateFilter, showMerged, showStale }));
    } catch { /* storage unavailable: the filters just are not remembered */ }
  }, [filter, stateFilter, showMerged, showStale]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const result = await window.jarvis.refreshActiveSessions();
      if (isIpcError(result)) {
        setError(result.error);
      } else {
        setSnapshot(result);
        setError(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = window.jarvis.onActiveSessionsUpdated((s) => {
      if (!cancelled) setSnapshot(s);
    });
    window.jarvis.getActiveSessions()
      .then((cached) => {
        if (cancelled) return;
        if (cached && !isIpcError(cached)) {
          setSnapshot(cached);
          setLoading(false);
        } else {
          void refresh();
        }
      })
      .catch((err: unknown) => {
        console.error('[ActiveSessions] Failed to load snapshot:', err);
        void refresh();
      });
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  // After a start, this snapshot still says "not reachable" until the next sweep is done.
  const startable = snapshot && !(aoeStart.connectedAt > Date.parse(snapshot.refreshedAt)) && snapshot.sources.aoe.startable;
  const sourceErrors = snapshot
    ? Object.entries(snapshot.sources).filter(([, s]) => !s.ok && s.error).map(([name, s]) => `${name}: ${s.error}`)
    : [];
  const mergedCount = snapshot ? snapshot.entries.filter((e) => e.verdict === 'merged').length : 0;
  const staleCount = snapshot ? snapshot.entries.filter((e) => e.verdict === 'stale').length : 0;
  const listed = snapshot
    ? snapshot.entries.filter((e) => (showMerged || e.verdict !== 'merged') && (showStale || e.verdict !== 'stale'))
    : [];
  const sourceFiltered = listed.filter((e) => filter === 'all' || sourceOf(e) === filter);
  const visible = sourceFiltered.filter((e) => matchesState(e, stateFilter));
  // The VM is down: its sessions cannot be worked on, except that a ready PR can still be reviewed.
  const aoeDown = !!snapshot?.sources.aoe.offline;

  return (
    <div class="adh-panel as-panel">
      <div class="as-legend">
        A PR is <strong>ready for review</strong> once every check on its latest commit has finished and, when a
        Copilot code review is attached, Copilot has reviewed that latest commit.
      </div>

      {snapshot && (
        <div class="as-toolbar as-toolbar--states">
          <StatePills entries={sourceFiltered} state={stateFilter} onChange={setStateFilter} />
        </div>
      )}

      <div class="as-toolbar">
        {snapshot && (
          <SourcePills
            snapshot={snapshot}
            entries={listed}
            filter={filter}
            onChange={setFilter}
            showMerged={showMerged}
            mergedCount={mergedCount}
            onToggleMerged={() => setShowMerged((v) => !v)}
            showStale={showStale}
            staleCount={staleCount}
            onToggleStale={() => setShowStale((v) => !v)}
          />
        )}
        <NewAoeSessionButton />
        <div class="as-updated">
          {refreshing ? 'Checking…' : snapshot && `Updated ${new Date(snapshot.refreshedAt).toLocaleString()}`}
          <button class="as-refresh" disabled={refreshing} title="Refresh" aria-label="Refresh agent sessions" onClick={() => void refresh()}>↻</button>
        </div>
      </div>

      {snapshot?.sources.aoe.skipped && !aoeSetUp && <AoeHint onOpenSetup={onOpenAoeSetup} />}
      {startable && (
        <div class="as-start">
          <span>Agent of Empires is not reachable.</span>
          <AoeStartButton start={aoeStart} what={startable} />
        </div>
      )}

      {error && <div class="as-error">Refresh failed: {error}</div>}
      {sourceErrors.map((e) => <div key={e} class="as-error">{e}</div>)}

      {loading ? (
        <div class="adh-loading">Looking for active sessions…</div>
      ) : !snapshot || snapshot.entries.length === 0 ? (
        <div class="adh-empty">No active Copilot or Claude sessions found.</div>
      ) : visible.length === 0 ? (
        <div class="adh-empty">
          {listed.length === 0 && mergedCount + staleCount > 0
            ? `No open sessions — ${mergedCount} merged and ${staleCount} stale hidden.`
            : 'No sessions match these filters right now.'}
        </div>
      ) : (
        <div class="as-list">
          {visible.map((entry) => <SessionRow key={entry.session.key} entry={entry} dimmed={aoeDown && entry.session.origin === 'aoe' && entry.verdict !== 'ready'} />)}
        </div>
      )}

    </div>
  );
}
