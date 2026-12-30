import type { Database as SqlJsDatabase } from 'sql.js';
import { z } from 'zod';
import {
  ACTIVE_SESSION_SNAPSHOT_KEY,
  activeSessionSnapshotSchema,
  type CachedActiveSession,
} from '../../storage/active-session-snapshot.js';
import type { TriageResult } from './triage.js';

export const activeSessionQuerySchema = z.object({
  repo: z.string().trim().min(1).optional().describe('"owner/repo" or "owner"'),
  provider: z.enum(['copilot', 'claude']).optional(),
  sessionKey: z.string().min(1).optional().describe('Exact stable session key; unknown keys are errors'),
  attentionOnly: z.boolean().default(false).describe('Only sessions with failed checks or merge conflicts, including human-only guards'),
  limit: z.number().int().min(1).max(200).default(25),
  offset: z.number().int().nonnegative().default(0),
  maxAgeSeconds: z.number().int().min(1).max(3600).default(300),
  humanOnlyChecks: z.array(z.object({
    repo: z.string().trim().regex(/^[^/\s*]+\/[^/\s*]+$/).describe('Exact owner/repo; no wildcards'),
    checkName: z.string().min(1).describe('Exact, case-sensitive check name'),
    workflowPath: z.string().min(1).optional().describe('Optional exact workflow file path from checks.details'),
  })).max(100).default([]).describe('Caller-configured human-approval guards. These stay failed and must not be bypassed.'),
});

export type ActiveSessionQuery = z.input<typeof activeSessionQuerySchema> & { now?: number };
type Query = z.output<typeof activeSessionQuerySchema>;
type Snapshot = z.infer<typeof activeSessionSnapshotSchema>;
type Check = NonNullable<CachedActiveSession['pr']>['checks']['details'][number];

function checkClassification(check: Check, repo: string, rules: Query['humanOnlyChecks']) {
  const matchingNames = rules.filter((r) => r.repo.toLowerCase() === repo.toLowerCase() && r.checkName === check.name);
  if (check.conclusion === 'ACTION_REQUIRED' ||
      matchingNames.some((r) => !r.workflowPath || r.workflowPath === check.workflowPath)) return 'human_only' as const;
  if (!check.workflowPath && matchingNames.some((r) => r.workflowPath)) return 'unclassified' as const;
  return 'ci_failure' as const;
}

function isStale(at: string, now: number, maxAgeSeconds: number): boolean {
  const ageMs = now - Date.parse(at);
  return ageMs < 0 || ageMs > maxAgeSeconds * 1000;
}

function describeSession(entry: CachedActiveSession, snapshot: Snapshot, query: Query, now: number) {
  const { session, pr } = entry;
  const details = pr?.checks.details.map((check) => ({
    ...check,
    classification: check.outcome === 'failed' ? checkClassification(check, pr.repoFullName, query.humanOnlyChecks) : null,
  })) ?? [];
  const failed = details.filter((c) => c.outcome === 'failed');
  const attention: Array<'ci_failure' | 'merge_conflicts' | 'human_only_checks' | 'unclassified_checks'> = [];
  const actions: Array<'fix_checks' | 'resolve_conflicts'> = [];
  const deferredReasons: string[] = [];
  if (pr?.state === 'OPEN') {
    if (failed.some((c) => c.classification === 'ci_failure')) {
      attention.push('ci_failure');
      actions.push('fix_checks');
    }
    if (failed.some((c) => c.classification === 'human_only')) attention.push('human_only_checks');
    if (failed.some((c) => c.classification === 'unclassified') || pr.checks.failed > failed.length) {
      attention.push('unclassified_checks');
    }
    if (pr.mergeable === 'CONFLICTING') {
      attention.push('merge_conflicts');
      actions.push('resolve_conflicts');
    }
  }
  if (isStale(snapshot.refreshedAt, now, query.maxAgeSeconds)) deferredReasons.push('stale_snapshot');
  const source = session.origin === 'aoe' ? snapshot.sources.aoe :
    session.origin === 'cloud' ? snapshot.sources.copilotCloud :
    session.provider === 'claude' ? snapshot.sources.claudeLocal : snapshot.sources.copilotLocal;
  if (!source?.ok || source.skipped) deferredReasons.push('source_unavailable');
  // Always present for these sessions, so they are never eligible: a controller works on
  // local editor windows, and this session runs on another machine.
  if (session.origin === 'aoe') {
    deferredReasons.push('remote_aoe_session');
    if (session.offline) deferredReasons.push('remote_machine_offline');
  }
  if (session.origin !== 'local') deferredReasons.push('not_a_local_editor_session');
  if (session.activity !== 'idle' && session.activity !== 'completed') deferredReasons.push('agent_not_idle');
  if (!(session.origin === 'aoe' ? session.remotePath : session.cwd)) deferredReasons.push('worktree_unknown');
  if (entry.prLookupFailed) deferredReasons.push('pr_lookup_failed');
  if (!pr || pr.state !== 'OPEN') deferredReasons.push('no_open_pr');
  if (pr) {
    if (isStale(pr.checkedAt, now, query.maxAgeSeconds)) deferredReasons.push('stale_pr');
    if (!session.branch || session.branch !== pr.headRef) deferredReasons.push('branch_mismatch');
    if (!pr.checks.detailsComplete || details.length !== pr.checks.total ||
        failed.length !== pr.checks.failed || details.some((c) => !c.id || !c.name || c.outcome === 'unknown')) {
      deferredReasons.push('incomplete_checks');
    }
    if (pr.checks.blocking || pr.checks.pending > 0) deferredReasons.push('checks_pending');
    if (!pr.ready) deferredReasons.push('pr_not_ready');
    if (!pr.mergeable || pr.mergeable === 'UNKNOWN') deferredReasons.push('mergeability_unknown');
    if (pr.mergeable === 'CONFLICTING' && (!pr.baseSha || !pr.baseRef)) deferredReasons.push('base_revision_unknown');
    if (failed.some((c) => c.classification === 'unclassified')) deferredReasons.push('guard_identity_unavailable');
  }
  return {
    ...entry,
    pr: pr ? { ...pr, checks: { ...pr.checks, details } } : null,
    attention,
    followUp: {
      actions,
      eligible: actions.length > 0 && deferredReasons.length === 0,
      deferredReasons,
    },
  };
}

/**
 * Whether the sweep covered every source. Agent of Empires is optional, so "not set up" is
 * complete; an older snapshot without it, last known sessions or left-out sessions are not.
 */
function isComplete({ aoe, ...others }: Snapshot['sources']): boolean {
  return Object.values(others).every((s) => s.ok && !s.skipped) &&
    !!aoe && aoe.ok && !aoe.offline && aoe.omitted === 0;
}

export function triageActiveSessions(db: SqlJsDatabase, options: ActiveSessionQuery = {}) {
  const query = activeSessionQuerySchema.safeParse(options);
  if (!query.success) {
    return { ok: false, error: 'Invalid active-session filters. Check provider, pagination, freshness and exact humanOnlyChecks rules.' } as const;
  }
  const now = options.now ?? Date.now();
  let encoded: unknown;
  try {
    const row = db.exec('SELECT value FROM config WHERE key = ?', [ACTIVE_SESSION_SNAPSHOT_KEY])[0]?.values[0]?.[0];
    if (typeof row !== 'string') {
      return { ok: false, error: 'No active-session snapshot available. Start an updated Jarvis app and wait for its session sweep.' } as const;
    }
    encoded = JSON.parse(row);
  } catch {
    return { ok: false, error: 'Cannot read the active-session snapshot. Start an updated Jarvis app and refresh active sessions.' } as const;
  }
  const parsed = activeSessionSnapshotSchema.safeParse(encoded);
  if (!parsed.success) {
    return { ok: false, error: 'Unsupported or invalid active-session snapshot. Update Jarvis and refresh active sessions.' } as const;
  }
  const snapshot = parsed.data;
  const q = query.data;
  const sessions: CachedActiveSession[] = [...snapshot.entries, ...snapshot.remoteEntries];
  if (q.sessionKey && !sessions.some((e) => e.session.key === q.sessionKey)) {
    return { ok: false, error: 'The requested session key is not in the latest snapshot. Refresh and select an existing session.' } as const;
  }
  let entries = sessions.filter((entry) => {
    if (q.sessionKey && entry.session.key !== q.sessionKey) return false;
    if (q.provider && entry.session.provider !== q.provider) return false;
    if (!q.repo) return true;
    const repo = (entry.pr?.repoFullName ?? entry.session.repoFullName)?.toLowerCase();
    const wanted = q.repo.toLowerCase();
    return wanted.includes('/') ? repo === wanted : repo?.split('/')[0] === wanted;
  }).map((entry) => describeSession(entry, snapshot, q, now));
  if (q.attentionOnly) entries = entries.filter((entry) => entry.attention.length > 0);
  const items = entries.slice(q.offset, q.offset + q.limit);
  const nextOffset = q.offset + items.length;
  const value = {
    refreshedAt: snapshot.refreshedAt,
    ageSeconds: Math.max(0, Math.floor((now - Date.parse(snapshot.refreshedAt)) / 1000)),
    stale: isStale(snapshot.refreshedAt, now, q.maxAgeSeconds),
    maxAgeSeconds: q.maxAgeSeconds,
    sources: snapshot.sources,
    complete: isComplete(snapshot.sources),
    unsupportedProviders: ['mistral-vibe'],
    humanOnlyChecks: q.humanOnlyChecks,
    total: entries.length,
    returned: items.length,
    truncated: nextOffset < entries.length,
    nextOffset: nextOffset < entries.length ? nextOffset : null,
    items,
  };
  return { ok: true, value } satisfies TriageResult<typeof value>;
}
