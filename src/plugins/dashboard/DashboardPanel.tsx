import { useState, useEffect, useCallback } from 'preact/hooks';
import {
  isIpcError,
  type DashboardSummary,
  type RepoHealthStatus,
  type HealthWarning,
  type StoredNotification,
  type CiHealthReport,
  type CiWorkflowHealth,
} from '../types';
import { AgentSelector } from '../agents/AgentSelector';
import { FireBriefCard } from './FireBriefCard';
import { apiUrlToWebUrl, repoWebUrl } from '../shared/github-urls';
import { useTimeouts } from '../shared/timeouts';
// ── Failure hint helpers ──────────────────────────────────────────────────────────

interface FailureHint {
  failingJob: string | null;
  errorHint: string | null;
}

function extractErrorHint(logExcerpt: string | null): string | null {
  if (!logExcerpt) return null;
  const stripTs = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s*/;
  const errorRe = /##\[error\]|error:|failed to |exception:|fatal:/i;
  const lines = logExcerpt.split('\n');
  for (const raw of lines) {
    const line = raw.replace(stripTs, '').trim();
    if (line && errorRe.test(line)) return line.slice(0, 140);
  }
  for (const raw of lines) {
    const line = raw.replace(stripTs, '').trim();
    if (line) return line.slice(0, 140);
  }
  return null;
}
// ── Auto-dismiss summary banner ───────────────────────────────────────────────

interface AutoDismissRunResult {
  steps: Array<{ id: string; label: string; dismissed: number }>;
  total: number;
}

function AutoDismissSummaryBanner({
  result,
  onAcknowledge,
  onViewHistory,
}: {
  result: AutoDismissRunResult;
  onAcknowledge: () => void;
  onViewHistory: () => void;
}) {
  if (result.total === 0) return null;
  return (
    <div class="dash-recoverable-banner dash-auto-dismiss-banner">
      <span class="dash-recoverable-icon">⚡</span>
      <div class="dash-recoverable-body">
        <span class="dash-recoverable-title">
          Auto-dismissed {result.total} notification{result.total !== 1 ? 's' : ''}
        </span>
        <span class="dash-recoverable-detail">
          {result.steps.filter((s) => s.dismissed > 0).map((s) =>
            `${s.label}: ${s.dismissed}`,
          ).join(' · ')}
        </span>
      </div>
      <button class="dash-recoverable-nav-btn" onClick={onViewHistory} title="View dismissed notifications">
        View dismissed ›
      </button>
      <button class="dash-recoverable-btn" onClick={onAcknowledge} title="Acknowledge and dismiss this banner">
        ✕ OK
      </button>
    </div>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function WarningIcon({ kind }: { kind: HealthWarning['kind'] }) {
  switch (kind) {
    case 'branch-no-upstream': return <span title="Unpushed branch">🔀</span>;
    case 'no-remote': return <span title="No remote">🚫</span>;
    case 'has-notifications': return <span title="Notifications">🔔</span>;
    case 'failed-workflows': return <span title="Failed runs">❌</span>;
    default: return <span>⚠️</span>;
  }
}

function subjectTypeIcon(subjectType: string): string {
  switch (subjectType) {
    case 'PullRequest': return '🔃';
    case 'Issue': return '🐛';
    case 'Release': return '🏷️';
    case 'Commit': return '📝';
    case 'Discussion': return '💬';
    case 'CheckSuite': return '⚙️';
    case 'RepositoryVulnerabilityAlert': return '🛡️';
    default: return '📌';
  }
}

function reasonLabel(reason: string): string {
  switch (reason) {
    case 'assign': return 'Assigned';
    case 'author': return 'Author';
    case 'comment': return 'Comment';
    case 'ci_activity': return 'CI';
    case 'invitation': return 'Invited';
    case 'manual': return 'Subscribed';
    case 'mention': return 'Mentioned';
    case 'review_requested': return 'Review requested';
    case 'security_alert': return 'Security';
    case 'state_change': return 'State change';
    case 'subscribed': return 'Watching';
    case 'team_mention': return 'Team mention';
    default: return reason;
  }
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

async function openNotificationSubject(n: StoredNotification): Promise<void> {
  if (n.subject_type === 'CheckSuite') {
    if (n.subject_url) {
      const runUrl = await window.jarvis.getRunUrlForCheckSuite(n.subject_url);
      window.jarvis.openUrl(runUrl ?? `${repoWebUrl(n.repo_full_name, n.host)}/actions`);
    } else {
      window.jarvis.openUrl(`${repoWebUrl(n.repo_full_name, n.host)}/actions`);
    }
    return;
  }

  if (n.subject_type === 'WorkflowRun') {
    const url = n.subject_url
      ? apiUrlToWebUrl(n.subject_url)
      : `${repoWebUrl(n.repo_full_name, n.host)}/actions`;
    window.jarvis.openUrl(url);
    return;
  }

  const url = n.subject_url
    ? apiUrlToWebUrl(n.subject_url)
        .replace(/\/pulls\/(\d+)$/, '/pull/$1')
        .replace(/\/issues\/(\d+)$/, '/issues/$1')
        .replace(/\/commits\/([a-f0-9]+)$/i, '/commit/$1')
        .replace(/\/releases\/(\d+)$/, '/releases')
    : repoWebUrl(n.repo_full_name, n.host);
  window.jarvis.openUrl(url);
}

function isWorkflowNotification(n: StoredNotification): boolean {
  return WORKFLOW_TYPES_DASH.has(n.subject_type) || n.reason === 'ci_activity';
}

const BOT_SUBJECT_TYPES = new Set(['RepositoryDependabotAlertsThread', 'RepositoryVulnerabilityAlert']);

function looksBotGenerated(n: StoredNotification): boolean {
  return n.subject_actor_type === 'Bot'
    || BOT_SUBJECT_TYPES.has(n.subject_type)
    || n.reason === 'security_alert'
    || /\b(dependabot|renovate|github-actions|codeql|copilot|bot)\b|\[bot\]/i.test(
      `${n.subject_actor_login ?? ''} ${n.subject_title} ${n.subject_url ?? ''}`,
    );
}

function classifyDashboardNotification(
  n: StoredNotification,
  currentUserLogin?: string | null,
): { bucket: 'people' | 'bot-self'; reason: string } {
  if (isWorkflowNotification(n)) return { bucket: 'bot-self', reason: 'workflow or CI activity' };
  if (currentUserLogin && n.subject_actor_login?.toLowerCase() === currentUserLogin.toLowerCase()) {
    return { bucket: 'bot-self', reason: `opened by you (${n.subject_actor_login})` };
  }
  if (n.reason === 'author') return { bucket: 'bot-self', reason: 'created by you' };
  if (looksBotGenerated(n)) {
    return { bucket: 'bot-self', reason: n.subject_actor_login ? `opened by bot ${n.subject_actor_login}` : 'bot-generated title or source' };
  }
  if (n.subject_actor_login) return { bucket: 'people', reason: `opened by ${n.subject_actor_login}` };
  return { bucket: 'people', reason: 'actor unavailable from subject API' };
}

// ── Notification grouping helpers (mirrored from NotifRepoPanel) ──────────────

const WORKFLOW_TYPES_DASH = new Set(['CheckSuite', 'WorkflowRun']);

function normalizeWorkflowName(title: string): string {
  const m = title.match(/^(.+?)\s+workflow\s+run/i);
  return m ? m[1].trim() : title;
}

/** Case-insensitive match of a notification group's workflow name against a CI health workflow name. */
export function sameWorkflow(groupName: string | null, workflowName: string): boolean {
  return !!groupName && groupName.trim().toLowerCase() === workflowName.trim().toLowerCase();
}

function extractBranchFromTitle(title: string): string | null {
  const m = title.match(/\bfor\s+(\S+)\s+branch\b/i);
  return m ? m[1] : null;
}

interface DashNotifGroup {
  workflowName: string | null;
  branch: string | null;
  notifications: StoredNotification[];
}

function groupDashNotifications(notifications: StoredNotification[]): { groups: DashNotifGroup[]; isGrouped: boolean } {
  const workflowNotifs = notifications.filter((n) => WORKFLOW_TYPES_DASH.has(n.subject_type));
  const otherNotifs    = notifications.filter((n) => !WORKFLOW_TYPES_DASH.has(n.subject_type));

  const byWorkflow = new Map<string, { notifs: StoredNotification[]; branch: string | null }>();
  for (const n of workflowNotifs) {
    const name = normalizeWorkflowName(n.subject_title);
    if (!byWorkflow.has(name)) byWorkflow.set(name, { notifs: [], branch: extractBranchFromTitle(n.subject_title) });
    byWorkflow.get(name)!.notifs.push(n);
  }

  // Show grouped view whenever there is at least one CI workflow notification
  const isGrouped = workflowNotifs.length >= 1 || otherNotifs.length > 0;

  if (!isGrouped) {
    return { groups: [{ workflowName: null, branch: null, notifications }], isGrouped: false };
  }

  const groups: DashNotifGroup[] = [];
  for (const [name, { notifs, branch }] of byWorkflow) {
    groups.push({ workflowName: name, branch, notifications: notifs });
  }
  if (otherNotifs.length > 0) {
    groups.push({ workflowName: null, branch: null, notifications: otherNotifs });
  }
  return { groups, isGrouped: true };
}

/** Lazily loads and displays notifications for a single repo, grouped by workflow. */
function NotificationList({ repoFullName, dismissedNotifIds, workflowFilter }: { repoFullName: string; dismissedNotifIds?: ReadonlySet<string>; workflowFilter?: string | null }) {
  const [notifications, setNotifications] = useState<StoredNotification[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [recoveryMap, setRecoveryMap] = useState<Map<string, boolean>>(new Map());
  const [checkingRecovery, setCheckingRecovery] = useState(false);
  const [failureHintMap, setFailureHintMap] = useState<Map<string, FailureHint>>(new Map());
  const [workflowPathMap, setWorkflowPathMap] = useState<Map<string, string | null>>(new Map());
  const [dismissingGroup, setDismissingGroup] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  // Ids currently mid-dismiss-animation — kept in the list one beat longer so the
  // row can fade/collapse out instead of vanishing instantly.
  const [dismissingIds, setDismissingIds] = useState<ReadonlySet<string>>(new Set());
  const timeouts = useTimeouts();

  useEffect(() => {
    if (!successMsg) return;
    const timer = setTimeout(() => setSuccessMsg(null), 3000);
    return () => clearTimeout(timer);
  }, [successMsg]);
    const [agentTarget, setAgentTarget] = useState<{ workflowFilter?: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await window.jarvis.listNotificationsForRepo(repoFullName);
      if (isIpcError(list)) {
        console.error('[Dashboard] Failed to load notifications:', list.error);
        setNotifications([]);
      } else {
        setNotifications(list);
      }
    } catch (err) {
      console.error('[Dashboard] Failed to load notifications:', err);
      setNotifications([]);
    } finally {
      setLoading(false);
    }
  }, [repoFullName]);

  useEffect(() => { void load(); }, [load]);

  // Recovery check: runs after notifications load
  useEffect(() => {
    if (!notifications || notifications.length === 0) return;
    const { groups: g, isGrouped: ig } = groupDashNotifications(notifications);
    const ciGroups = g.filter((gr) => gr.workflowName !== null);
    if (!ig || ciGroups.length === 0) return;

    let cancelled = false;
    setCheckingRecovery(true);

    const check = async () => {
      try {
        let summary = await window.jarvis.githubGetWorkflowSummary(repoFullName);
        if (isIpcError(summary)) return;
        if (summary.total_runs === 0) {
          await window.jarvis.githubFetchWorkflowRuns(repoFullName);
          const refreshed = await window.jarvis.githubGetWorkflowSummary(repoFullName);
          if (isIpcError(refreshed)) return;
          summary = refreshed;
        }
        if (cancelled) return;

        const newMap = new Map<string, boolean>();
        const newHints = new Map<string, FailureHint>();
        for (const group of ciGroups) {
          const latestNotifTime = Math.max(...group.notifications.map((n) => new Date(n.updated_at).getTime()));
          const recovered = summary.recent_runs.some(
            (r) =>
              r.workflow_name === group.workflowName &&
              (group.branch === null || r.head_branch === group.branch) &&
              r.conclusion === 'success' &&
              new Date(r.run_started_at).getTime() > latestNotifTime,
          );
          newMap.set(group.workflowName!, recovered);
          if (!recovered) {
            const failedRun = summary.recent_runs.find(
              (r) =>
                r.workflow_name === group.workflowName &&
                (group.branch === null || r.head_branch === group.branch) &&
                r.conclusion !== 'success',
            );
            if (failedRun) {
              const jobs = summary.jobs_by_run[failedRun.id] ?? [];
              const failedJob = jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'cancelled') ?? null;
              newHints.set(group.workflowName!, {
                failingJob: failedJob?.name ?? null,
                errorHint: extractErrorHint(failedJob?.log_excerpt ?? null),
              });
            }
          }
        }
        const newPathMap = new Map<string, string | null>();
        for (const run of summary.recent_runs) {
          if (run.workflow_name && !newPathMap.has(run.workflow_name)) {
            newPathMap.set(run.workflow_name, run.workflow_path ?? null);
          }
        }
        setRecoveryMap(newMap);
        setFailureHintMap(newHints);
        setWorkflowPathMap(newPathMap);
      } catch {
        // best-effort; ignore errors
      } finally {
        if (!cancelled) setCheckingRecovery(false);
      }
    };

    void check();
    return () => { cancelled = true; };
  }, [notifications]);

  const handleDismiss = async (id: string) => {
    setDismissingIds((prev) => new Set(prev).add(id));
    try {
      await window.jarvis.dismissNotification(id);
      setSuccessMsg('✓ Notification dismissed');
    } catch (err) {
      console.error('[Dashboard] Failed to dismiss notification:', err);
      setDismissingIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
      return;
    }
    // Let the exit transition play before actually removing the row.
    timeouts.set(`dismiss:${id}`, () => {
      setNotifications((prev) => prev?.filter((n) => n.id !== id) ?? null);
      setDismissingIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
    }, 260);
  };

  const handleDismissGroup = async (workflowName: string | null, ids: string[]) => {
    const key = workflowName ?? '__other__';
    setDismissingGroup(key);
    setDismissingIds((prev) => { const next = new Set(prev); for (const id of ids) next.add(id); return next; });
    let dismissed = 0;
    for (const id of ids) {
      try {
        await window.jarvis.dismissNotification(id);
        dismissed++;
      } catch (err) {
        console.error('[Dashboard] Failed to dismiss notification:', err);
      }
    }
    timeouts.set(`dismiss-group:${ids.join(',')}`, () => {
      setNotifications((prev) => prev?.filter((n) => !ids.includes(n.id)) ?? null);
      setDismissingIds((prev) => { const next = new Set(prev); for (const id of ids) next.delete(id); return next; });
    }, 260);
    setDismissingGroup(null);
    if (dismissed > 0) {
      setSuccessMsg(`✓ ${dismissed} notification${dismissed > 1 ? 's' : ''} dismissed`);
    }
  };

  const handleOpenOnGitHub = (n: StoredNotification) => {
    if (WORKFLOW_TYPES_DASH.has(n.subject_type)) {
      const wfName = normalizeWorkflowName(n.subject_title);
      const wfPath = workflowPathMap.get(wfName);
      if (wfPath) {
        const filename = wfPath.split('/').pop()!;
        window.jarvis.openUrl(`https://github.com/${repoFullName}/actions/workflows/${filename}`);
        return;
      }
    }
    void openNotificationSubject(n);
  };

  if (loading) {
    return <div class="dash-notif-loading">Loading notifications…</div>;
  }

  if (!notifications || notifications.length === 0) {
    return (
      <>
        {successMsg && <div class="dash-notif-success">{successMsg}</div>}
        <div class="dash-notif-empty">No notifications</div>
      </>
    );
  }

  // Filter out any notifications dismissed externally (e.g. from the agent chat panel)
  // Use String() coercion because sql.js returns numeric-looking TEXT IDs as JS numbers
  const visible = dismissedNotifIds?.size
    ? notifications.filter((n) => !dismissedNotifIds.has(String(n.id)))
    : notifications;

  if (dismissedNotifIds?.size) {
    console.log('[NotificationList] filtering', repoFullName, 'dismissed:', [...dismissedNotifIds], 'notifications:', notifications.map((n) => String(n.id)), 'visible:', visible.length);
  }

  if (visible.length === 0) {
    return <div class="dash-notif-empty">No notifications</div>;
  }

  const grouped = groupDashNotifications(visible);
  // CI health focus: keep only the focused workflow's group.
  const groups = workflowFilter
    ? grouped.groups.filter((g) => sameWorkflow(g.workflowName, workflowFilter))
    : grouped.groups;
  const isGrouped = grouped.isGrouped || !!workflowFilter;
  if (workflowFilter && groups.length === 0) {
    return <div class="dash-notif-empty">No notifications for {workflowFilter}</div>;
  }

  const renderRow = (n: StoredNotification) => (
    <div key={n.id} class={`dash-notif-item-wrap${dismissingIds.has(n.id) ? ' dash-notif-item-wrap--dismissing' : ''}`}>
    <div class={`dash-notif-item${dismissingIds.has(n.id) ? ' dash-notif-item--dismissing' : ''}`}>
      <span class="dash-notif-icon" title={n.subject_type}>{subjectTypeIcon(n.subject_type)}</span>
      <div class="dash-notif-body">
        <span class="dash-notif-title">{n.subject_title}</span>
        <span class="dash-notif-meta">
          <span class={`dash-notif-reason dash-reason-${n.reason}`}>{reasonLabel(n.reason)}</span>
          <span class="dash-notif-time">{timeAgo(n.updated_at)}</span>
        </span>
      </div>
      <div class="dash-notif-actions">
        <button
          class="dash-action-btn dash-notif-btn"
          onClick={(e) => { e.stopPropagation(); handleOpenOnGitHub(n); }}
          title="Open on GitHub" aria-label="Open on GitHub"
        >🌐</button>
        <button
          class="dash-action-btn dash-notif-btn"
          onClick={(e) => { e.stopPropagation(); void handleDismiss(n.id); }}
          disabled={dismissingIds.has(n.id)}
          title="Dismiss notification" aria-label="Dismiss notification"
        >✕</button>
      </div>
    </div>
    </div>
  );

  return (
    <>
    <div class="dash-notif-list">
      <div class="dash-notif-header">🔔 Notifications ({workflowFilter ? groups.reduce((n, g) => n + g.notifications.length, 0) : visible.length})</div>
      {successMsg && <div class="dash-notif-success">{successMsg}</div>}
      {isGrouped ? (
        groups.map((group) => (
          <div key={group.workflowName ?? '__other__'} class="dash-notif-group">
            <div class="dash-notif-group-header">
              <span class="dash-notif-group-icon">{group.workflowName ? '⚙️' : '📋'}</span>
              <span class="dash-notif-group-name">
                {group.workflowName ?? 'Other notifications'}
                {group.workflowName && group.branch && (
                  <span class="dash-notif-group-branch">{group.branch}</span>
                )}
              </span>
              <span class="dash-notif-group-count">{group.notifications.length}</span>
              {!group.workflowName && (
                <button
                  class={`dash-dismiss-group-btn${dismissingGroup === '__other__' ? ' dash-dismiss-group-btn--busy' : ''}`}
                  disabled={dismissingGroup === '__other__'}
                  onClick={() => void handleDismissGroup(null, group.notifications.map((n) => n.id))}
                >
                  {dismissingGroup === '__other__' ? <span class="dismiss-spinner" /> : 'Dismiss all'}
                </button>
              )}
              {group.workflowName && checkingRecovery && (
                <span class="dash-group-status dash-group-status--checking">checking…</span>
              )}
              {group.workflowName && !checkingRecovery && recoveryMap.get(group.workflowName) === false && (
                <>
                  <span class="dash-group-status dash-group-status--failing">✗ Still failing</span>
                  <button
                    class={`dash-dismiss-group-btn${dismissingGroup === group.workflowName ? ' dash-dismiss-group-btn--busy' : ''}`}
                    disabled={dismissingGroup === group.workflowName}
                    onClick={() => void handleDismissGroup(group.workflowName!, group.notifications.map((n) => n.id))}
                  >
                    {dismissingGroup === group.workflowName ? <span class="dismiss-spinner" /> : 'Dismiss all'}
                  </button>
                  <button
                    class="dash-analyse-btn"
                    title={`Analyse "${group.workflowName}" with an LLM agent`}
                    onClick={() => setAgentTarget({ workflowFilter: group.workflowName! })}
                  >
                    {'🤖 Analyse'}
                  </button>
                </>
              )}
              {group.workflowName && !checkingRecovery && recoveryMap.get(group.workflowName) === true && (
                <>
                  <span class="dash-group-status dash-group-status--recovered">✓ Recovered</span>
                  <button
                    class={`dash-dismiss-group-btn${dismissingGroup === group.workflowName ? ' dash-dismiss-group-btn--busy' : ''}`}
                    disabled={dismissingGroup === group.workflowName}
                    onClick={() => void handleDismissGroup(group.workflowName!, group.notifications.map((n) => n.id))}
                  >
                    {dismissingGroup === group.workflowName ? <span class="dismiss-spinner" /> : 'Dismiss all'}
                  </button>
                </>
              )}
            </div>
            {/* Failure hint: failing job + first error line from cached logs */}
            {group.workflowName && !checkingRecovery && recoveryMap.get(group.workflowName) === false && (() => {
              const hint = failureHintMap.get(group.workflowName!);
              if (!hint) return null;
              return (
                <div class="dash-failure-hint">
                  {hint.failingJob && <span class="dash-failure-hint-job">Job: {hint.failingJob}</span>}
                  {hint.errorHint && <code class="dash-failure-hint-error">{hint.errorHint}</code>}
                </div>
              );
            })()}
            {group.notifications.map(renderRow)}
          </div>
        ))
      ) : (
        visible.map(renderRow)
      )}
    </div>

    {agentTarget !== null && (
      <AgentSelector
        repoFullName={repoFullName}
        workflowFilter={agentTarget.workflowFilter}
        onClose={() => setAgentTarget(null)}
        onSessionStarted={() => setAgentTarget(null)}
      />
    )}
  </>
  );
}

type TriageMode = 'people' | 'bot-self' | 'all';

function DashboardNotificationTriage({
  notifications,
  loading,
  currentUserLogin,
  onDismissed,
}: {
  notifications: StoredNotification[];
  loading: boolean;
  currentUserLogin: string | null;
  onDismissed: (id: string) => void;
}) {
  const [mode, setMode] = useState<TriageMode>('people');
  const [dismissingId, setDismissingId] = useState<string | null>(null);

  const sortedItems = notifications
    .map((notification) => ({ notification, triage: classifyDashboardNotification(notification, currentUserLogin) }))
    .sort((a, b) => {
      if (a.triage.bucket !== b.triage.bucket) return a.triage.bucket === 'people' ? -1 : 1;
      return new Date(b.notification.updated_at).getTime() - new Date(a.notification.updated_at).getTime();
    });
  const peopleCount = sortedItems.filter((item) => item.triage.bucket === 'people').length;
  const botSelfCount = sortedItems.length - peopleCount;
  const visibleItems = mode === 'all'
    ? sortedItems
    : sortedItems.filter((item) => item.triage.bucket === mode);

  const handleDismiss = async (id: string) => {
    setDismissingId(id);
    try {
      await window.jarvis.dismissNotification(id);
      onDismissed(id);
    } catch (err) {
      console.error('[Dashboard] Failed to dismiss notification:', err);
    } finally {
      setDismissingId(null);
    }
  };

  if (loading) {
    return <div class="dash-notif-loading">Loading notification triage...</div>;
  }

  if (!currentUserLogin) {
    return <div class="dash-empty">Sign in with GitHub to split notifications for your own repos.</div>;
  }

  return (
    <div class="dash-triage-panel">
      <div class="dash-triage-summary">
        <div>
          <div class="dash-triage-kicker">Own repos</div>
          <div class="dash-triage-title">People first notification triage</div>
        </div>
        <div class="dash-triage-tabs" role="tablist">
          <button class={`dash-triage-tab${mode === 'people' ? ' dash-triage-tab--active' : ''}`} onClick={() => setMode('people')}>
            People <span>{peopleCount}</span>
          </button>
          <button class={`dash-triage-tab${mode === 'bot-self' ? ' dash-triage-tab--active' : ''}`} onClick={() => setMode('bot-self')}>
            Bot/self/CI <span>{botSelfCount}</span>
          </button>
          <button class={`dash-triage-tab${mode === 'all' ? ' dash-triage-tab--active' : ''}`} onClick={() => setMode('all')}>
            All <span>{sortedItems.length}</span>
          </button>
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <div class="dash-empty">
          {mode === 'people'
            ? 'No people-driven notifications in your own repos right now.'
            : mode === 'bot-self'
              ? 'No bot, self-authored, or CI notifications in your own repos right now.'
              : 'No unread notifications in your own repos right now.'}
        </div>
      ) : (
        <div class="dash-triage-list">
          {visibleItems.map(({ notification, triage }) => (
            <div key={notification.id} class={`dash-triage-item dash-triage-item--${triage.bucket}`}>
              <div class="dash-triage-item-main">
                <span class="dash-notif-icon" title={notification.subject_type}>{subjectTypeIcon(notification.subject_type)}</span>
                <div class="dash-triage-item-body">
                  <div class="dash-triage-item-title">{notification.subject_title}</div>
                  <div class="dash-triage-item-meta">
                    <span class="dash-triage-repo">{notification.repo_full_name}</span>
                    {notification.subject_actor_login && <span>Actor: {notification.subject_actor_login}</span>}
                    <span class={`dash-notif-reason dash-reason-${notification.reason}`}>{reasonLabel(notification.reason)}</span>
                    <span>{notification.subject_type}</span>
                    <span>{timeAgo(notification.updated_at)}</span>
                  </div>
                </div>
                <div class="dash-notif-actions">
                  <button
                    class="dash-action-btn dash-notif-btn"
                    onClick={() => void openNotificationSubject(notification)}
                    title="Open notification subject in browser"
                  >Open</button>
                  <button
                    class="dash-action-btn dash-notif-btn"
                    disabled={dismissingId === notification.id}
                    onClick={() => void handleDismiss(notification.id)}
                    title="Dismiss notification"
                  >{dismissingId === notification.id ? '...' : 'Dismiss'}</button>
                </div>
              </div>
              <div class="dash-triage-details">
                <span><strong>Bucket:</strong> {triage.bucket === 'people' ? 'Other users' : 'Bots, CI, or myself'}</span>
                <span><strong>Why:</strong> {triage.reason}</span>
                <span><strong>Updated:</strong> {new Date(notification.updated_at).toLocaleString()}</span>
                <span><strong>Actor:</strong> {notification.subject_actor_login ? `${notification.subject_actor_login}${notification.subject_actor_type ? ` (${notification.subject_actor_type})` : ''}` : 'not resolved'}</span>
                <span><strong>Subject API:</strong> {notification.subject_url ?? 'not provided'}</span>
                <span><strong>Thread ID:</strong> {notification.id}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** The active card filter drives what appears below the cards. */
type CardFilter = 'all' | 'healthy' | 'warnings' | 'notifications' | 'human-notifications' | 'failed-runs';

type SortMode = 'attention' | 'local-activity' | 'remote-activity';

function SummaryCards({
  summary,
  healthyCount,
  humanNotificationCount,
  humanNotificationLoading,
  active,
  onSelect,
}: {
  summary: DashboardSummary;
  healthyCount: number;
  humanNotificationCount: number | null;
  humanNotificationLoading: boolean;
  active: CardFilter;
  onSelect: (f: CardFilter) => void;
}) {
  const toggle = (f: CardFilter) => onSelect(active === f ? 'all' : f);

  // The button in each card is the keyboard target: its click bubbles to the card's onClick.
  return (
    <div class="dashboard-summary-cards">
      <div
        class={`dash-card dash-card-primary dash-card-clickable ${summary.reposWithWarnings > 0 ? 'dash-card-warn' : ''} ${active === 'warnings' ? 'dash-card-selected' : ''}`}
        onClick={() => toggle('warnings')}
      >
        <button type="button" class="card-title-btn" aria-pressed={active === 'warnings'}>
          <span class="dash-card-value">{summary.reposWithWarnings}</span>
          <span class="dash-card-label">Need Attention</span>
        </button>
        {active === 'warnings' && <span class="dash-card-selected-icon">▾</span>}
      </div>
      <div class="dashboard-summary-metrics">
        <div
          class={`dash-card dash-card-clickable ${summary.totalNotifications > 0 ? 'dash-card-info' : ''} ${active === 'notifications' ? 'dash-card-selected' : ''}`}
          onClick={() => toggle('notifications')}
        >
          <button type="button" class="card-title-btn" aria-pressed={active === 'notifications'}>
            <span class="dash-card-value">{summary.totalNotifications}</span>
            <span class="dash-card-label">Notifications</span>
          </button>
          {active === 'notifications' && <span class="dash-card-selected-icon">▾</span>}
        </div>
        <div
          class={`dash-card dash-card-clickable ${(humanNotificationCount ?? 0) > 0 ? 'dash-card-people' : ''} ${active === 'human-notifications' ? 'dash-card-selected' : ''}`}
          onClick={() => toggle('human-notifications')}
        >
          <button type="button" class="card-title-btn" aria-pressed={active === 'human-notifications'}>
            <span class="dash-card-value">{humanNotificationLoading && humanNotificationCount === null ? '...' : humanNotificationCount ?? 0}</span>
            <span class="dash-card-label">People First</span>
          </button>
          {active === 'human-notifications' && <span class="dash-card-selected-icon">▾</span>}
        </div>
        <div
          class={`dash-card dash-card-clickable ${summary.totalFailedRuns > 0 ? 'dash-card-danger' : ''} ${active === 'failed-runs' ? 'dash-card-selected' : ''}`}
          onClick={() => toggle('failed-runs')}
        >
          <button type="button" class="card-title-btn" aria-pressed={active === 'failed-runs'}>
            <span class="dash-card-value">{summary.totalFailedRuns}</span>
            <span class="dash-card-label">Failed Runs</span>
          </button>
          {active === 'failed-runs' && <span class="dash-card-selected-icon">▾</span>}
        </div>
        <div
          class={`dash-card dash-card-clickable ${healthyCount > 0 ? 'dash-card-ok' : ''} ${active === 'healthy' ? 'dash-card-selected' : ''}`}
          onClick={() => toggle('healthy')}
        >
          <button type="button" class="card-title-btn" aria-pressed={active === 'healthy'}>
            <span class="dash-card-value">{healthyCount}</span>
            <span class="dash-card-label">All Good</span>
          </button>
          {active === 'healthy' && <span class="dash-card-selected-icon">▾</span>}
        </div>
        <div
          class={`dash-card dash-card-clickable ${active === 'all' ? 'dash-card-selected' : ''}`}
          onClick={() => onSelect('all')}
        >
          <button type="button" class="card-title-btn" aria-pressed={active === 'all'}>
            <span class="dash-card-value">{summary.totalRepos}</span>
            <span class="dash-card-label">Local Repos</span>
          </button>
          {active === 'all' && <span class="dash-card-selected-icon">▾</span>}
        </div>
      </div>
    </div>
  );
}

function RepoHealthRow({
  status,
  warnings,
  expanded,
  pushState,
  onToggle,
  onOpenFolder,
  onOpenTerminal,
  onOpenGitHub,
  onPushBranch,
  onDismiss,
  dismissedNotifIds,
  workflowFilter,}: {
  status: RepoHealthStatus;
  warnings: HealthWarning[];
  expanded: boolean;
  pushState?: 'idle' | 'pushing' | 'done' | 'error';
  onToggle: () => void;
  onOpenFolder: (localPath: string) => void;
  onOpenTerminal: (localPath: string) => void;
  onOpenGitHub: (repoFullName: string) => void;
  onPushBranch: (localPath: string, branch: string) => void;
  onDismiss: (status: RepoHealthStatus) => void;
  dismissedNotifIds?: ReadonlySet<string>;
  workflowFilter?: string | null;}) {
  return (
    <div id={`dash-repo-${status.localRepoId}`} class={`dash-repo-row ${warnings.length > 0 ? 'dash-repo-warn' : ''} ${expanded ? 'dash-repo-expanded' : ''}`}>
      <div class="dash-repo-summary" onClick={onToggle} title="Click to expand">
        <div class="dash-repo-main">
          <span class="dash-repo-chevron" aria-hidden="true">{expanded ? '▾' : '▸'}</span>
          {/* Keyboard target: its click bubbles to the row's onClick, so it needs no handler of its own. */}
          <button type="button" class="card-title-btn" aria-expanded={expanded}>
            <span class="dash-repo-name">{status.repoName}</span>
          </button>
          {status.currentBranch && (
            <span class="dash-repo-branch" title={status.upstreamRef ? `→ ${status.upstreamRef}` : 'no upstream'}>
              🌿 {status.currentBranch}
              {status.hasUpstream && <span class="dash-upstream-ok" title={`Tracking ${status.upstreamRef}`}> ✓</span>}
            </span>
          )}
          {status.linkedGithubRepo && (
            <span class="dash-repo-link" title={status.linkedGithubRepo}>
              🔗 {status.linkedGithubRepo}
            </span>
          )}
        </div>
        <div class="dash-repo-warnings">
          {warnings.map((w, i) => (
            <span key={i} class={`dash-warning-pill dash-warning-${w.kind}`} title={w.message}>
              {w.kind === 'has-notifications' && status.notificationCount > 0 && (
                <span class="dash-pill-count">{status.notificationCount}</span>
              )}
              <WarningIcon kind={w.kind} />
            </span>
          ))}
          {warnings.length === 0 && (
            <span class="dash-ok-pill">✅</span>
          )}
        </div>
      </div>

      {expanded && (
        <div class="dash-repo-detail">
          {/* Info bar — single horizontal line */}
          <div class="dash-detail-bar">
            <span class="dash-detail-chip dash-detail-path" title={status.localPath}>📂 local repo</span>
            {status.currentBranch && (
              <span class="dash-detail-chip">
                🌿 {status.currentBranch}
                {status.hasUpstream
                  ? <span class="dash-detail-ok"> → {status.upstreamRef}</span>
                  : <span class="dash-detail-problem"> (no upstream)</span>}
              </span>
            )}
            <span class="dash-detail-chip">
              🔌 {status.remoteCount > 0 ? `${status.remoteCount} remote${status.remoteCount > 1 ? 's' : ''}` : 'no remotes'}
            </span>
            {status.linkedGithubRepo && (
              <span class="dash-detail-chip">🔗 {status.linkedGithubRepo}</span>
            )}
            {status.notificationCount > 0 && (
              <span class="dash-detail-chip dash-detail-chip-warn">🔔 {status.notificationCount} unread</span>
            )}
            {status.failedWorkflowRuns > 0 && (
              <span class="dash-detail-chip dash-detail-chip-danger">❌ {status.failedWorkflowRuns} failed run{status.failedWorkflowRuns > 1 ? 's' : ''}</span>
            )}
          </div>

          {/* Inline notification list */}
          {status.notificationCount > 0 && status.linkedGithubRepo && (
            <NotificationList repoFullName={status.linkedGithubRepo} dismissedNotifIds={dismissedNotifIds} workflowFilter={workflowFilter} />          )}

          {/* Actionable guidance per warning */}
          {warnings.length > 0 && (
            <div class="dash-detail-actions-list">
              {warnings.map((w, i) => (
                <div key={i} class="dash-detail-action">
                  <WarningIcon kind={w.kind} />
                  <span class="dash-detail-action-text">{actionAdvice(w)}</span>
                  {w.kind === 'branch-no-upstream' && status.currentBranch && (
                    <button
                      class={`dash-action-btn dash-action-btn-inline ${pushState === 'done' ? 'dash-btn-done' : ''} ${pushState === 'error' ? 'dash-btn-error' : ''}`}
                      onClick={(e) => { e.stopPropagation(); onPushBranch(status.localPath, status.currentBranch!); }}
                      title={pushState === 'done' ? 'Pushed successfully!' : pushState === 'error' ? 'Push failed — click to retry' : `git push --set-upstream origin ${status.currentBranch}`}
                      disabled={pushState === 'pushing'}
                    >
                      {pushState === 'pushing' && '⏳ Pushing…'}
                      {pushState === 'done' && '✅ Pushed!'}
                      {pushState === 'error' && '❌ Failed — Retry'}
                      {(!pushState || pushState === 'idle') && '🚀 Push upstream'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Action buttons */}
          <div class="dash-detail-buttons">
            <button class="dash-action-btn" onClick={(e) => { e.stopPropagation(); onOpenFolder(status.localPath); }}>
              📂 Open folder
            </button>
            <button class="dash-action-btn" onClick={(e) => { e.stopPropagation(); onOpenTerminal(status.localPath); }}>
              💻 Open in terminal
            </button>
            {status.linkedGithubRepo && (
              <button class="dash-action-btn" onClick={(e) => { e.stopPropagation(); onOpenGitHub(status.linkedGithubRepo!); }}>
                🌐 Open on GitHub
              </button>
            )}
            {warnings.some(isDismissableWarning) && status.dismissKey && (
              <button
                class="dash-action-btn dash-action-btn-dismiss"
                onClick={(e) => { e.stopPropagation(); onDismiss(status); }}
                title="Stop flagging this repo for having no remote or an unpushed branch. Notifications and failed runs still show. Restore it from the list below."
              >
                🙈 Dismiss
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Git-only warnings the user can dismiss per repo (see dismissed-repos.ts). */
function isDismissableWarning(w: HealthWarning): boolean {
  return w.kind === 'branch-no-upstream' || w.kind === 'no-remote';
}

/** Collapsed footer listing dismissed repos, each with a Restore button. */
function DismissedReposFooter({ repos, onRestore }: { repos: RepoHealthStatus[]; onRestore: (status: RepoHealthStatus) => void }) {
  const [open, setOpen] = useState(false);
  if (repos.length === 0) return null;
  return (
    <div class="dash-dismissed">
      <button
        type="button"
        class="dash-dismissed-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span> 🙈 {repos.length} dismissed repo{repos.length !== 1 ? 's' : ''}
      </button>
      {open && (
        <ul class="dash-dismissed-list">
          {[...repos].sort((a, b) => a.repoName.localeCompare(b.repoName)).map((r) => (
            <li key={r.dismissKey} class="dash-dismissed-item">
              <span class="dash-dismissed-name" title={r.linkedGithubRepo ?? r.localPath}>{r.repoName}</span>
              <button class="dash-sort-btn" onClick={() => onRestore(r)} title="Show this repo's git warnings again">
                Restore
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Return actionable advice for each warning kind. */
function actionAdvice(w: HealthWarning): string {
  switch (w.kind) {
    case 'branch-no-upstream':
      return 'Push this branch upstream or switch to a tracked branch if the work is done.';
    case 'no-remote':
      return 'Add a remote (e.g. git remote add origin <url>) to back up this repo.';
    case 'has-notifications':
      return 'Check your GitHub notifications for this repo — reviews, issues, or CI updates waiting.';
    case 'failed-workflows':
      return 'Recent CI runs failed — check the Actions tab on GitHub for details.';
    default:
      return w.message;
  }
}

// ── Filtering helpers ─────────────────────────────────────────────────────────

function filterRepos(
  repos: RepoHealthStatus[],
  warningMap: Map<number, HealthWarning[]>,
  card: CardFilter,
): RepoHealthStatus[] {
  switch (card) {
    case 'healthy':
      return repos.filter((r) => (warningMap.get(r.localRepoId)?.length ?? 0) === 0);
    case 'warnings':
      return repos.filter((r) => {
        const w = warningMap.get(r.localRepoId) ?? [];
        return w.some((h) => h.kind === 'branch-no-upstream' || h.kind === 'no-remote');
      });
    case 'notifications':
      return repos.filter((r) => r.notificationCount > 0);
    case 'human-notifications':
      return [];
    case 'failed-runs':
      return repos.filter((r) => r.failedWorkflowRuns > 0);
    default:
      // Default 'all' view: hide healthy repos — use the 'healthy' filter to see them
      return repos.filter((r) => (warningMap.get(r.localRepoId)?.length ?? 0) > 0);
  }
}

function sectionTitle(card: CardFilter, count: number): string {
  switch (card) {
    case 'healthy': return `✅ Healthy Repos (${count})`;
    case 'warnings': return `⚠️ Repos Needing Attention (${count})`;
    case 'notifications': return `🔔 Repos with Notifications (${count})`;
    case 'human-notifications': return '👥 People First Notifications';
    case 'failed-runs': return `❌ Repos with Failed Runs (${count})`;
    default: return `🗂️ Repos Needing Attention (${count})`;
  }
}

function emptyMessage(card: CardFilter): string {
  switch (card) {
    case 'healthy': return 'No repos without warnings right now.';
    case 'warnings': return 'No repos with warnings — all clear! 🎉';
    case 'notifications': return 'No unread notifications — inbox zero! 📭';
    case 'human-notifications': return 'No people-driven notifications in your own repos right now.';
    case 'failed-runs': return 'No failed runs — everything is green! ✅';
    default: return 'No repos with warnings, notifications or failed runs — all clear! 🎉';
  }
}

// Whether the empty state for this filter is genuinely good news (queue cleared)
// vs. just neutral/empty (e.g. "no healthy repos" is not something to celebrate).
function isEmptyStatePositive(card: CardFilter): boolean {
  return card === 'warnings' || card === 'notifications' || card === 'failed-runs' || card === 'all';
}

// ── Main Dashboard ────────────────────────────────────────────────────────────

function formatDuration(ms: number | null): string {
  if (ms === null) return '—';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export interface CiFocus { repoFullName: string; workflowName: string }

function isFocused(focus: CiFocus | null, w: CiWorkflowHealth): boolean {
  return !!focus && focus.repoFullName.toLowerCase() === w.repoFullName.toLowerCase() && focus.workflowName === w.workflowName;
}

function CiHealthList({ title, rows, metric, empty, focus, onFocus }: {
  title: string;
  rows: CiWorkflowHealth[];
  metric: (w: CiWorkflowHealth) => string;
  empty: string;
  focus: CiFocus | null;
  onFocus: (focus: CiFocus | null) => void;
}) {
  return (
    <div class="ci-health-group">
      <h4>{title}</h4>
      {rows.length === 0 && <div class="ci-health-empty">{empty}</div>}
      {rows.map((w) => (
        <button
          type="button"
          class={`ci-health-row${isFocused(focus, w) ? ' ci-health-row--active' : ''}`}
          key={`${w.repoFullName}|${w.workflowId}`}
          aria-pressed={isFocused(focus, w)}
          title={isFocused(focus, w) ? 'Clear the filter' : 'Show this repo and workflow in the list'}
          onClick={() => onFocus(isFocused(focus, w) ? null : { repoFullName: w.repoFullName, workflowName: w.workflowName })}
        >
          <span class="ci-health-name">
            <span class="ci-health-workflow">{w.workflowName}</span>
            <span class="ci-health-repo">{w.repoFullName}</span>
          </span>
          <span class="ci-health-metric">{metric(w)}</span>
        </button>
      ))}
    </div>
  );
}

/** Drill-in panel rendered to the right of the dashboard (append, never replace). */
function CiHealthPanel({ onClose, focus, onFocus }: { onClose: () => void; focus: CiFocus | null; onFocus: (focus: CiFocus | null) => void }) {
  const [report, setReport] = useState<CiHealthReport | null>(null);

  useEffect(() => {
    let cancelled = false;
    window.jarvis.dashboardGetCiHealth().then((r) => {
      if (!cancelled && !isIpcError(r)) setReport(r);
    }).catch(() => { /* leave the previous report in place */ });
    return () => { cancelled = true; };
  }, []);

  return (
    <aside class="ci-health-panel">
      <div class="ci-health-header">
        <h3>🩺 CI health: last 7 days</h3>
        <button class="dash-sort-btn" onClick={onClose} title="Close" aria-label="Close CI health">✕</button>
      </div>
      <p class="ci-health-note">Based on cached workflow runs. Click a workflow to filter the repo list.</p>
      {!report ? (
        <div class="dash-loading">Loading…</div>
      ) : (
        <>
          <CiHealthList
            title="Top failing"
            focus={focus}
            onFocus={onFocus}
            rows={report.topFailing}
            empty="No failing workflows 🎉"
            metric={(w) => `${Math.round(w.failureRate * 100)}% (${w.failedRuns}/${w.totalRuns})`}
          />
          <CiHealthList
            title="Top flaky (failed, then passed on the same commit)"
            focus={focus}
            onFocus={onFocus}
            rows={report.topFlaky}
            empty="No flaky workflows detected"
            metric={(w) => `${w.flakyShas} commit${w.flakyShas !== 1 ? 's' : ''}`}
          />
          <CiHealthList
            title="Getting slower"
            focus={focus}
            onFocus={onFocus}
            rows={report.topSlowing}
            empty="No duration drift detected"
            // Non-breaking spaces inside the brackets: a narrow panel wraps after the percentage only.
            metric={(w) => `+${Math.round((w.durationDrift ?? 0) * 100)}% ${`(${formatDuration(w.previousMedianDurationMs)} → ${formatDuration(w.medianDurationMs)})`.replace(/ /g, ' ')}`}
          />
        </>
      )}
    </aside>
  );
}

export function DashboardPanel({ dismissedNotifIds, onOpenHistory, onOpenTab }: { dismissedNotifIds?: ReadonlySet<string>; onOpenHistory?: () => void; onOpenTab?: (tab: 'agent-sessions' | 'dashboard' | 'setup') => void }) {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [cardFilter, setCardFilter] = useState<CardFilter>('all');
  const [sortMode, setSortMode] = useState<SortMode>('attention');
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [pushStates, setPushStates] = useState<Record<number, 'idle' | 'pushing' | 'done' | 'error'>>({});
  const [currentUserLogin, setCurrentUserLogin] = useState<string | null>(null);
  const [ownRepoNotifications, setOwnRepoNotifications] = useState<StoredNotification[]>([]);
  const [triageLoading, setTriageLoading] = useState(false);
  // Auto-dismiss pipeline state
  const [autoDismissResult, setAutoDismissResult] = useState<AutoDismissRunResult | null>(null);
  const [autoDismissAcknowledged, setAutoDismissAcknowledged] = useState(false);
  const [autoDismissDone, setAutoDismissDone] = useState(false);
  const [ciOpen, setCiOpen] = useState(false);
  const [ciFocus, setCiFocus] = useState<CiFocus | null>(null);
  const [pipelineStatus, setPipelineStatus] = useState<'idle' | 'running' | 'done'>('idle');
  const timeouts = useTimeouts();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sum, authStatus] = await Promise.all([
        window.jarvis.dashboardGetSummary(),
        window.jarvis.getGitHubOAuthStatus(),
      ]);
      setSummary(sum);
      if (isIpcError(authStatus)) {
        console.error('[Dashboard] Failed to load GitHub auth status:', authStatus.error);
        setCurrentUserLogin(null);
      } else {
        setCurrentUserLogin(authStatus.login ?? null);
      }
    } catch (err) {
      console.error('[Dashboard] Failed to load:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // The main process owns the recurring auto-dismiss scheduler so it continues
  // while this dashboard panel is not mounted. The dashboard only reflects the
  // most recent result and refreshes summary counts after dismissals.
  useEffect(() => {
    return window.jarvis.onAutoDismissComplete(({ result, logEntries }) => {
      if (logEntries.length > 0) void load();
      if (result.total > 0) setAutoDismissResult(result);
      setAutoDismissDone(true);
      setPipelineStatus('done');
    });
  }, [load]);

  useEffect(() => {
    if (!summary || !currentUserLogin || !autoDismissDone) {
      setOwnRepoNotifications([]);
      return;
    }

    const ownRepoNames = summary.repos
      .filter((repo) => {
        if (!repo.linkedGithubRepo || repo.notificationCount === 0) return false;
        const [owner] = repo.linkedGithubRepo.split('/');
        return owner.toLowerCase() === currentUserLogin.toLowerCase();
      })
      .map((repo) => repo.linkedGithubRepo!);

    if (ownRepoNames.length === 0) {
      setOwnRepoNotifications([]);
      return;
    }

    let cancelled = false;
    setTriageLoading(true);
    void Promise.all(ownRepoNames.map(async (repoFullName) => {
      try {
        await window.jarvis.fetchNotificationsForRepo(repoFullName);
      } catch (err) {
        console.warn('[Dashboard] Could not refresh notifications for triage:', repoFullName, err);
      }
      const list = await window.jarvis.listNotificationsForRepo(repoFullName);
      if (isIpcError(list)) {
        console.warn('[Dashboard] Could not list notifications for triage:', repoFullName, list.error);
        return [];
      }
      return list;
    }))
      .then((lists) => {
        if (cancelled) return;
        const dismissed = dismissedNotifIds ?? new Set<string>();
        setOwnRepoNotifications(
          lists.flat()
            .filter((notification) => !dismissed.has(String(notification.id)))
            // Deduplicate by notification ID (in case same notification appears in multiple repos)
            .filter((notification, index, self) =>
              index === self.findIndex((n) => String(n.id) === String(notification.id))
            )
            .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()),
        );
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('[Dashboard] Failed to load notification triage:', err);
          setOwnRepoNotifications([]);
        }
      })
      .finally(() => {
        if (!cancelled) setTriageLoading(false);
      });

    return () => { cancelled = true; };
  }, [summary, currentUserLogin, dismissedNotifIds, autoDismissDone]);

  const handleOpenFolder = (localPath: string) => {
    window.jarvis.localOpenFolder(localPath);
  };

  const handleOpenTerminal = (localPath: string) => {
    window.jarvis.localOpenTerminal(localPath);
  };

  const focusCi = (focus: CiFocus | null) => {
    setCiFocus(focus);
    if (!focus || !summary) return;
    const match = summary.repos.find((r) => r.linkedGithubRepo?.toLowerCase() === focus.repoFullName.toLowerCase());
    if (!match) return;
    setExpandedId(match.localRepoId);
    requestAnimationFrame(() => {
      document.getElementById(`dash-repo-${match.localRepoId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const handleOpenGitHub = (repoFullName: string) => {
    window.jarvis.openUrl(`https://github.com/${repoFullName}`);
  };

  const handlePushBranch = async (localPath: string, branch: string) => {
    // Find the repo id from the path
    const repo = summary?.repos.find((r) => r.localPath === localPath);
    const repoId = repo?.localRepoId ?? -1;

    setPushStates((prev) => ({ ...prev, [repoId]: 'pushing' }));
    try {
      const result = await window.jarvis.dashboardPushBranchUpstream(localPath, branch);
      if (result.ok) {
        setPushStates((prev) => ({ ...prev, [repoId]: 'done' }));
        // Refresh dashboard after a short delay so the warning clears
        timeouts.set('reload-after-push', () => { void load(); }, 2000);
      } else {
        console.error('[Dashboard] Push upstream failed:', result.error);
        setPushStates((prev) => ({ ...prev, [repoId]: 'error' }));
      }
    } catch (err) {
      console.error('[Dashboard] Push upstream error:', err);
      setPushStates((prev) => ({ ...prev, [repoId]: 'error' }));
    }
  };

  const handleDismissRepo = async (status: RepoHealthStatus) => {
    if (!status.dismissKey) return;
    // Optimistic: mute the git warnings locally so the row leaves the list at once.
    setSummary((prev) => {
      if (!prev) return prev;
      const repos = prev.repos.map((r) => r.localRepoId === status.localRepoId ? { ...r, attentionDismissed: true } : r);
      const warnings = prev.warnings
        .map((w) => w.repoId === status.localRepoId ? { ...w, warnings: w.warnings.filter((x) => !isDismissableWarning(x)) } : w)
        .filter((w) => w.warnings.length > 0);
      return {
        ...prev,
        repos,
        warnings,
        reposWithWarnings: warnings.filter((w) => w.warnings.some(isDismissableWarning)).length,
      };
    });
    if (expandedId === status.localRepoId) setExpandedId(null);
    try {
      const result = await window.jarvis.dashboardSetRepoDismissed(status.dismissKey, true);
      if (isIpcError(result) || !result.ok) void load();
    } catch (err) {
      console.error('[Dashboard] Failed to dismiss repo:', err);
      void load();
    }
  };

  const handleRestoreRepo = async (status: RepoHealthStatus) => {
    if (!status.dismissKey) return;
    try {
      await window.jarvis.dashboardSetRepoDismissed(status.dismissKey, false);
    } catch (err) {
      console.error('[Dashboard] Failed to restore repo:', err);
    }
    // The muted warnings only come back from a fresh scan.
    void load();
  };

  const handleNotifsDismissed = useCallback((repoId: number, count: number) => {
    setSummary((prev) => {
      if (!prev) return prev;
      const newRepos = prev.repos.map((r) => {
        if (r.localRepoId !== repoId) return r;
        return { ...r, notificationCount: Math.max(0, r.notificationCount - count) };
      });
      const newWarnings = prev.warnings.map((w) => {
        if (w.repoId !== repoId) return w;
        const updatedRepo = newRepos.find((r) => r.localRepoId === repoId);
        if (!updatedRepo || updatedRepo.notificationCount > 0) return w;
        return { ...w, warnings: w.warnings.filter((x) => x.kind !== 'has-notifications') };
      });
      return {
        ...prev,
        repos: newRepos,
        warnings: newWarnings,
        totalNotifications: Math.max(0, prev.totalNotifications - count),
        reposWithWarnings: newWarnings.filter((w) => w.warnings.length > 0).length,
      };
    });
  }, []);

  const handleTriageNotificationDismissed = useCallback((id: string) => {
    const dismissed = ownRepoNotifications.find((notification) => String(notification.id) === String(id));
    setOwnRepoNotifications((prev) => prev.filter((notification) => String(notification.id) !== String(id)));
    if (!dismissed || !summary) return;
    const repo = summary.repos.find((item) => item.linkedGithubRepo === dismissed.repo_full_name);
    if (repo) handleNotifsDismissed(repo.localRepoId, 1);
  }, [handleNotifsDismissed, ownRepoNotifications, summary]);

  if (loading && !summary) {
    return (
      <div class="dashboard-panel">
        <div class="dash-loading">Loading Repo Dashboard…</div>
      </div>
    );
  }

  if (!summary) {
    return (
      <div class="dashboard-panel">
        <div class="dash-empty">No local repos configured. Add scan folders in the Setup tab.</div>
      </div>
    );
  }

  // Build warnings lookup: repoId → warnings[]
  const warningMap = new Map<number, HealthWarning[]>();
  for (const w of summary.warnings) {
    warningMap.set(w.repoId, w.warnings);
  }

  // Count healthy repos (no warnings at all)
  const healthyCount = summary.repos.filter(
    (r) => (warningMap.get(r.localRepoId)?.length ?? 0) === 0,
  ).length;

  // Filter repos based on the selected card
  // A CI health focus overrides the card filter: show just that repo, healthy or not.
  const displayRepos = ciFocus
    ? summary.repos.filter((r) => r.linkedGithubRepo?.toLowerCase() === ciFocus.repoFullName.toLowerCase())
    : filterRepos(summary.repos, warningMap, cardFilter);
  const showTriage = cardFilter === 'human-notifications' && !ciFocus;
  const humanNotificationCount = ownRepoNotifications.filter(
    (notification) => classifyDashboardNotification(notification, currentUserLogin).bucket === 'people',
  ).length;

  // Sort based on selected mode
  const sorted = [...displayRepos].sort((a, b) => {
    if (sortMode === 'local-activity') {
      // Most recent local commit first; null goes to bottom
      const aT = a.lastCommitAt ? new Date(a.lastCommitAt).getTime() : 0;
      const bT = b.lastCommitAt ? new Date(b.lastCommitAt).getTime() : 0;
      return bT - aT;
    }
    if (sortMode === 'remote-activity') {
      // Most recent GitHub push first; null goes to bottom
      const aT = a.lastPushedAt ? new Date(a.lastPushedAt).getTime() : 0;
      const bT = b.lastPushedAt ? new Date(b.lastPushedAt).getTime() : 0;
      return bT - aT;
    }
    // 'attention': repos with warnings first, then alphabetical
    const aW = warningMap.get(a.localRepoId)?.length ?? 0;
    const bW = warningMap.get(b.localRepoId)?.length ?? 0;
    if (aW > 0 && bW === 0) return -1;
    if (aW === 0 && bW > 0) return 1;
    return a.repoName.localeCompare(b.repoName);
  });

  return (
    <div class="dash-with-side">
    <div class="dashboard-panel">
      <div class="dash-header">
        <h2>📊 Repo Dashboard</h2>
        <div class="dash-header-right">
          <button
            class={`dash-refresh-btn${ciOpen ? ' dash-sort-btn--active' : ''}`}
            onClick={() => setCiOpen((o) => !o)}
            title="CI failure rate, flaky workflows and duration drift"
          >
            🩺 CI health
          </button>
          <span class="dash-updated">Last updated: {new Date(summary.generatedAt).toLocaleTimeString()}</span>
          <button class="dash-refresh-btn" onClick={load} disabled={loading} title="Refresh">
            <svg
              class={loading ? 'dash-refresh-icon dash-refresh-icon--spinning' : 'dash-refresh-icon'}
              viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"
              stroke-linecap="round" stroke-linejoin="round"
            >
              <path d="M23 4v6h-6" />
              <path d="M1 20v-6h6" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <FireBriefCard onOpenTab={onOpenTab} />

      <SummaryCards
        summary={summary}
        healthyCount={healthyCount}
        humanNotificationCount={triageLoading && ownRepoNotifications.length === 0 ? null : humanNotificationCount}
        humanNotificationLoading={triageLoading}
        active={cardFilter}
        onSelect={setCardFilter}
      />

      {/* Pipeline in-progress banner — shown while auto-dismiss is checking notifications */}
      {pipelineStatus === 'running' && (
        <div class="dash-recoverable-banner dash-auto-dismiss-banner dash-pipeline-running">
          <span class="dash-recoverable-icon dash-pipeline-running-icon">⟳</span>
          <div class="dash-recoverable-body">
            <span class="dash-recoverable-title">Checking stale notifications…</span>
            <span class="dash-recoverable-detail">
              Verifying {summary.totalNotifications} notification{summary.totalNotifications !== 1 ? 's' : ''} against GitHub to auto-dismiss closed issues, merged PRs, and recovered workflows
            </span>
          </div>
        </div>
      )}

      {/* Auto-dismiss summary banner — shown after the pipeline runs and dismissed something */}
      {autoDismissResult && !autoDismissAcknowledged && (
        <AutoDismissSummaryBanner
          result={autoDismissResult}
          onAcknowledge={() => setAutoDismissAcknowledged(true)}
          onViewHistory={() => onOpenHistory?.()}
        />
      )}

      {/* Mini history button — shown when pipeline is done but banner is absent */}
      {autoDismissDone && (!autoDismissResult || autoDismissAcknowledged) && (
        <div class="dash-auto-dismiss-mini">
          <span class="dash-auto-dismiss-mini-label">
            {autoDismissResult
              ? `Auto-dismissed ${autoDismissResult.total} notification${autoDismissResult.total !== 1 ? 's' : ''}`
              : 'No notifications auto-dismissed'}
          </span>
          <button
            class="dash-auto-dismiss-mini-btn"
            onClick={() => onOpenHistory?.()}
            title="View auto-dismiss history"
          >
            History ›
          </button>
        </div>
      )}

      {/* Repo health list — filtered by selected card */}
      <div class="dash-section">
        <div class="dash-section-header">
          <h3>{ciFocus ? `🩺 ${ciFocus.workflowName}` : sectionTitle(cardFilter, sorted.length)}</h3>
          {!showTriage && !ciFocus && (
            <div class="dash-sort-controls">
              <span class="dash-sort-label">Sort:</span>
              {(['attention', 'local-activity', 'remote-activity'] as SortMode[]).map((mode) => (
                <button
                  key={mode}
                  class={`dash-sort-btn${sortMode === mode ? ' dash-sort-btn--active' : ''}`}
                  onClick={() => setSortMode(mode)}
                >
                  {mode === 'attention' ? '⚠️ Attention' : mode === 'local-activity' ? '💻 Local activity' : '☁️ Remote activity'}
                </button>
              ))}
            </div>
          )}
        </div>
        {ciFocus && (
          <div class="dash-ci-focus">
            <span>Filtered by CI health: <strong>{ciFocus.workflowName}</strong> in {ciFocus.repoFullName}</span>
            <button class="dash-sort-btn" onClick={() => focusCi(null)}>Clear filter</button>
          </div>
        )}
        {showTriage ? (
          <DashboardNotificationTriage
            notifications={ownRepoNotifications}
            loading={triageLoading}
            currentUserLogin={currentUserLogin}
            onDismissed={handleTriageNotificationDismissed}
          />
        ) : (
          <div class="dash-repo-list">
          {sorted.length === 0 && ciFocus && (
            <div class="dash-empty">
              {ciFocus.repoFullName} is not one of your local repos.{' '}
              <button class="dash-sort-btn" onClick={() => window.jarvis.openUrl(`https://github.com/${ciFocus.repoFullName}/actions`)}>Open Actions on GitHub</button>
            </div>
          )}
          {sorted.length === 0 && !ciFocus && (
            <div class={`dash-empty${isEmptyStatePositive(cardFilter) ? ' dash-empty--positive' : ''}`}>{emptyMessage(cardFilter)}</div>
          )}
          {sorted.map((repo) => (
            <RepoHealthRow
              key={repo.localRepoId}
              status={repo}
              warnings={warningMap.get(repo.localRepoId) ?? []}
              expanded={expandedId === repo.localRepoId}
              pushState={pushStates[repo.localRepoId] ?? 'idle'}
              onToggle={() => {
                const newId = expandedId === repo.localRepoId ? null : repo.localRepoId;
                setExpandedId(newId);
                if (newId !== null) {
                  requestAnimationFrame(() => {
                    document.getElementById(`dash-repo-${newId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  });
                }
              }}
              onOpenFolder={handleOpenFolder}
              onOpenTerminal={handleOpenTerminal}
              onOpenGitHub={handleOpenGitHub}
              onPushBranch={handlePushBranch}
              onDismiss={handleDismissRepo}
              dismissedNotifIds={dismissedNotifIds}
              workflowFilter={ciFocus?.workflowName ?? null}
            />
          ))}
          {!ciFocus && (cardFilter === 'all' || cardFilter === 'warnings') && (
            <DismissedReposFooter repos={summary.repos.filter((r) => r.attentionDismissed)} onRestore={handleRestoreRepo} />
          )}
          </div>
        )}
      </div>
    </div>
    {ciOpen && <CiHealthPanel onClose={() => { setCiOpen(false); focusCi(null); }} focus={ciFocus} onFocus={focusCi} />}
    </div>
  );
}
