/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import type { ActiveSessionEntry, ActiveSessionsSnapshot, PrCheckDetail } from '../../src/plugins/types';
import { getSchema } from '../../src/storage/schema';
import { ACTIVE_SESSION_SNAPSHOT_KEY, recordActiveSessionSnapshot } from '../../src/storage/active-session-snapshot';
import { triageActiveSessions, type ActiveSessionQuery } from '../../src/mcp-server/tools/active-sessions';
import { okOrError } from '../../src/mcp-server/results';

const AT = '2026-11-30T12:00:00Z';
const NOW = Date.parse(AT);
const GUARD = { repo: 'example-org/widget', checkName: 'approve-ai-config', workflowPath: '.github/workflows/guard-agent-config.yml' };

function check(name = 'build', workflowPath = '.github/workflows/ci.yml'): PrCheckDetail {
  return {
    id: `check-${name}`, name, kind: 'check_run', status: 'COMPLETED', conclusion: 'FAILURE', outcome: 'failed',
    url: 'https://github.com/example-org/widget/actions/runs/10/job/20',
    workflowPath, runId: 10, runAttempt: 2,
    runUrl: 'https://github.com/example-org/widget/actions/runs/10',
  };
}

function snapshot(checks = [check()]): ActiveSessionsSnapshot {
  const stage = { light: 'green' as const, label: 'done', detail: '', blocking: false };
  return {
    refreshedAt: AT,
    readyCount: 1,
    sources: {
      copilotLocal: { ok: true, count: 0 },
      claudeLocal: { ok: true, count: 1 },
      mistralVibeLocal: { ok: true, count: 0 },
      copilotCloud: { ok: true, count: 0 },
      aoe: { ok: true, count: 0, skipped: true },
    },
    entries: [{
      session: {
        key: 'local:claude:session-1', provider: 'claude', origin: 'local', client: 'Claude Code',
        sessionId: 'session-1', title: 'Widget fix', cwd: 'C:\\src\\widget',
        repoFullName: 'example-org/widget', branch: 'fix-widget', activity: 'idle',
        startedAt: AT, updatedAt: AT, entrypoint: 'claude-desktop',
      },
      pr: {
        repoFullName: 'example-org/widget', prNumber: 42, title: 'Fix widget',
        url: 'https://github.com/example-org/widget/pull/42', state: 'OPEN', isDraft: false,
        headSha: 'head-sha', headRef: 'fix-widget', baseRef: 'main', baseSha: 'base-sha', mergeable: 'MERGEABLE',
        checks: { ...stage, total: checks.length, pending: 0, passed: 0, failed: checks.length, details: checks, detailsComplete: true },
        copilotReview: { ...stage, status: 'completed' }, ready: true, waitingOn: [], checkedAt: AT,
      },
      agent: stage, verdict: 'ready', verdictLabel: 'Ready for review',
    }],
  };
}

/** The snapshot above plus one idle Agent of Empires session with the same failing PR. */
function withAoe(session: Partial<ActiveSessionEntry['session']> = {}): ActiveSessionsSnapshot {
  const value = snapshot();
  value.entries.push(aoeEntry(session));
  value.sources.aoe = { ok: true, count: 1 };
  return value;
}

function aoeEntry(session: Partial<ActiveSessionEntry['session']> = {}): ActiveSessionEntry {
  const base = structuredClone(snapshot().entries[0]);
  return {
    ...base,
    session: {
      ...base.session, key: 'aoe:0123456789abcdef', origin: 'aoe', client: 'Agent of Empires · claude',
      sessionId: '0123456789abcdef', cwd: '/home/dev/code/widget', entrypoint: undefined, steerable: true, ...session,
    },
  };
}

describe('MCP active-session snapshot', () => {
  let db: SqlJsDatabase;
  beforeEach(async () => {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });
  afterEach(() => db.close());

  function read(options: ActiveSessionQuery = {}) {
    const result = triageActiveSessions(db, { now: NOW, ...options });
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }

  function stored(): Record<string, unknown> & { entries: unknown[]; sources: Record<string, unknown> } {
    return JSON.parse(db.exec('SELECT value FROM config WHERE key = ?', [ACTIVE_SESSION_SNAPSHOT_KEY])[0].values[0][0] as string);
  }

  function store(value: unknown): void {
    db.run('INSERT OR REPLACE INTO config (key,value) VALUES (?,?)', [ACTIVE_SESSION_SNAPSHOT_KEY, JSON.stringify(value)]);
  }

  describe('Agent of Empires sessions', () => {
    it('returns them with their PR and attention, marked as remote and never eligible', () => {
      recordActiveSessionSnapshot(db, withAoe());
      const result = read({ attentionOnly: true });
      expect(result).toMatchObject({ total: 2, complete: true, sources: { aoe: { ok: true, count: 1, skipped: false, offline: false, omitted: 0 } } });
      const [local, remote] = result.items;
      expect(local.followUp.eligible).toBe(true);
      expect(remote).toMatchObject({
        session: { key: 'aoe:0123456789abcdef', origin: 'aoe', cwd: null, remotePath: '/home/dev/code/widget', offline: false },
        pr: { prNumber: 42, checks: { failed: 1, details: [{ name: 'build', classification: 'ci_failure' }] } },
        attention: ['ci_failure'],
      });
      // An idle session with a fixable PR: being remote is all that holds it back.
      expect(remote.followUp).toEqual({
        actions: ['fix_checks'], eligible: false, deferredReasons: ['remote_aoe_session', 'not_a_local_editor_session'],
      });
    });

    it('can be selected by key, repository and provider', () => {
      recordActiveSessionSnapshot(db, withAoe({ provider: 'copilot' }));
      for (const query of [{ sessionKey: 'aoe:0123456789abcdef' }, { provider: 'copilot' as const }, { repo: 'example-org/widget', offset: 1 }]) {
        expect(read(query).items.map((i) => i.session.key)).toEqual(['aoe:0123456789abcdef']);
      }
    });

    it('reports a source that is not set up, without calling the sweep incomplete', () => {
      recordActiveSessionSnapshot(db, snapshot());
      expect(read()).toMatchObject({ total: 1, complete: true, sources: { aoe: { ok: true, skipped: true } } });
    });

    it('marks the last known sessions when the machine is off', () => {
      const value = withAoe({ offline: true, activity: 'unknown' });
      value.sources.aoe = { ok: true, count: 1, offline: true, startable: 'vm' };
      recordActiveSessionSnapshot(db, value);
      const result = read();
      expect(result).toMatchObject({ complete: false, sources: { aoe: { ok: true, offline: true } } });
      expect(result.items[1]).toMatchObject({
        session: { offline: true }, attention: ['ci_failure'],
        followUp: { eligible: false, deferredReasons: expect.arrayContaining(['remote_aoe_session', 'remote_machine_offline']) },
      });
    });

    it('reports a source that failed', () => {
      const value = withAoe();
      value.sources.aoe = { ok: false, count: 1, error: 'SECRET-ERROR' };
      recordActiveSessionSnapshot(db, value);
      expect(read()).toMatchObject({ complete: false, sources: { aoe: { ok: false } } });
      expect(read().items[1].followUp.deferredReasons).toContain('source_unavailable');
      expect(read().items[0].followUp.eligible).toBe(true);
    });

    it('leaves out only the unsupported and malformed sessions, and says how many', () => {
      const value = withAoe();
      const malformed = aoeEntry({ key: 'aoe:3' });
      Object.assign(malformed.pr!, { headSha: '' });
      value.entries.push(
        aoeEntry({ key: 'aoe:1', provider: 'mistral-vibe' }),
        aoeEntry({ key: 'aoe:2', provider: 'other' }),
        malformed,
      );
      value.sources.aoe.count = 4;
      recordActiveSessionSnapshot(db, value);
      const result = read();
      expect(result.items.map((i) => i.session.key)).toEqual(['local:claude:session-1', 'aoe:0123456789abcdef']);
      expect(result).toMatchObject({ complete: false, sources: { aoe: { count: 4, omitted: 3 } } });
    });

    it('stores neither the session address nor anything else outside the allowlist', () => {
      const value = withAoe({ aoeUrl: 'https://aoe.example.com/?token=SECRET-TOKEN' });
      Object.assign(value.entries[1].session, { token: 'SECRET-TOKEN' });
      Object.assign(value.sources.aoe, { error: 'SECRET-ERROR', token: 'SECRET-TOKEN' });
      recordActiveSessionSnapshot(db, value);
      expect(stored().remoteEntries).toHaveLength(1);
      expect(JSON.stringify(stored())).not.toMatch(/SECRET-|aoe\.example\.com/);
    });

    it('reads a snapshot from before these sessions were included', () => {
      recordActiveSessionSnapshot(db, snapshot());
      const { remoteEntries: _remote, ...old } = stored();
      delete old.sources.aoe;
      store(old);
      const result = read();
      expect(result).toMatchObject({ total: 1, complete: false });
      expect(result.sources.aoe).toBeUndefined();
      expect(result.items[0].followUp.eligible).toBe(true);
    });

    it('keeps them out of `entries`, where an older MCP server rejects an unknown origin', () => {
      recordActiveSessionSnapshot(db, snapshot());
      const without = stored();
      recordActiveSessionSnapshot(db, withAoe());
      // An older server reads only these keys and strips the rest, so it sees no difference.
      expect(stored()).toMatchObject({ version: 1, entries: without.entries });
      expect(stored().entries).toHaveLength(1);
    });
  });

  it('round-trips an allowlisted snapshot to a separate read-only database reader', async () => {
    const value = snapshot();
    Object.assign(value.entries[0].session, { sessionFile: 'SECRET-TRANSCRIPT', accessToken: 'SECRET-TOKEN', cloudSessions: [{ secret: 'SECRET-PAYLOAD' }] });
    Object.assign(value.entries[0].pr!, { rawResponse: 'SECRET-RAW' });
    value.entries[0].prError = 'SECRET-ERROR';
    value.sources.claudeLocal.error = 'SECRET-SOURCE';
    recordActiveSessionSnapshot(db, value);

    const SQL = await initSqlJs();
    const reader = new SQL.Database(db.export());
    try {
      const before = reader.export();
      const result = triageActiveSessions(reader, { now: NOW });
      expect(reader.export()).toEqual(before);
      expect(JSON.stringify(result)).not.toContain('SECRET-');
      expect(result.ok && result.value.items[0]).toMatchObject({
        session: { key: 'local:claude:session-1', sessionId: 'session-1', cwd: 'C:\\src\\widget', entrypoint: 'claude-desktop' },
        prLookupFailed: true,
        pr: { headSha: 'head-sha', baseSha: 'base-sha', checks: { details: [{ runId: 10, runAttempt: 2, runUrl: expect.stringContaining('/runs/10') }] } },
        followUp: { eligible: false, deferredReasons: expect.arrayContaining(['pr_lookup_failed']) },
      });
    } finally { reader.close(); }
  });

  it('distinguishes never populated, malformed, unsupported and genuinely empty snapshots', () => {
    expect(okOrError(triageActiveSessions(db)).isError).toBe(true);
    for (const encoded of ['{', '{"version":99}', '{"version":1,"refreshedAt":"not-a-date"}']) {
      db.run('INSERT OR REPLACE INTO config (key,value) VALUES (?,?)', [ACTIVE_SESSION_SNAPSHOT_KEY, encoded]);
      expect(okOrError(triageActiveSessions(db)).isError).toBe(true);
    }
    recordActiveSessionSnapshot(db, snapshot());
    recordActiveSessionSnapshot(db, { ...snapshot(), entries: [], readyCount: 0 });
    expect(read()).toMatchObject({ total: 0, returned: 0, stale: false, truncated: false, items: [] });
    db.run('DROP TABLE config');
    expect(okOrError(triageActiveSessions(db)).isError).toBe(true);
  });

  it('saves the Copilot and Claude sessions when the sweep also holds a Mistral Vibe session', () => {
    const value = snapshot();
    const vibe = structuredClone(value.entries[0]);
    Object.assign(vibe.session, { key: 'local:mistral-vibe:session-2', provider: 'mistral-vibe', client: 'Mistral Vibe', sessionId: 'session-2' });
    vibe.pr = null;
    value.entries.push(vibe);
    value.sources.mistralVibeLocal = { ok: true, count: 1 };

    recordActiveSessionSnapshot(db, value);

    const result = read();
    expect(result).toMatchObject({ refreshedAt: AT, total: 1, unsupportedProviders: ['mistral-vibe'] });
    expect(result.items.map((item) => item.session.key)).toEqual(['local:claude:session-1']);
  });

  it('names the failing field, but not its value, when a snapshot is rejected', () => {
    const value = snapshot();
    Object.assign(value.entries[0].session, { activity: 'SECRET-ACTIVITY' });
    let message = '';
    try { recordActiveSessionSnapshot(db, value); } catch (err) { message = (err as Error).message; }
    expect(message).toContain('Invalid active-session snapshot; not persisted.');
    expect(message).toContain('entries.0.session.activity');
    expect(message).not.toContain('SECRET-');
  });

  it('identifies actionable CI failures without sending or executing anything', () => {
    recordActiveSessionSnapshot(db, snapshot());
    expect(read({ attentionOnly: true })).toMatchObject({
      refreshedAt: AT, stale: false, complete: true, unsupportedProviders: ['mistral-vibe'],
      items: [{
        attention: ['ci_failure'],
        followUp: { actions: ['fix_checks'], eligible: true, deferredReasons: [] },
      }],
    });
  });

  it('keeps exact human-only guards visible, and handles mixed failures without exempting ordinary security checks', () => {
    const guard = check(GUARD.checkName, GUARD.workflowPath);
    recordActiveSessionSnapshot(db, snapshot([guard]));
    const onlyGuard = read({ humanOnlyChecks: [GUARD], attentionOnly: true }).items[0];
    expect(onlyGuard.attention).toEqual(['human_only_checks']);
    expect(onlyGuard.followUp).toMatchObject({ actions: [], eligible: false });
    expect(onlyGuard.pr?.checks.failed).toBe(1);

    recordActiveSessionSnapshot(db, snapshot([guard, check('security-scan')]));
    const mixed = read({ humanOnlyChecks: [GUARD] }).items[0];
    expect(mixed.attention).toEqual(['ci_failure', 'human_only_checks']);
    expect(mixed.followUp.eligible).toBe(true);
    expect(mixed.pr?.checks.details.map((c) => c.classification)).toEqual(['human_only', 'ci_failure']);
    expect(read({ humanOnlyChecks: [{ ...GUARD, repo: 'other-org/widget' }] }).items[0].attention).toEqual(['ci_failure']);
    expect(read({ humanOnlyChecks: [{ ...GUARD, workflowPath: '.github/workflows/other.yml' }] }).items[0].attention).toEqual(['ci_failure']);

    guard.workflowPath = null;
    recordActiveSessionSnapshot(db, snapshot([guard]));
    expect(read({ humanOnlyChecks: [GUARD] }).items[0].followUp).toMatchObject({
      eligible: false, deferredReasons: expect.arrayContaining(['guard_identity_unavailable']),
    });
  });

  it('exposes conflicts against the exact base revision even when checks pass', () => {
    const value = snapshot([]);
    value.entries[0].pr!.mergeable = 'CONFLICTING';
    recordActiveSessionSnapshot(db, value);
    expect(read().items[0]).toMatchObject({
      attention: ['merge_conflicts'], followUp: { actions: ['resolve_conflicts'], eligible: true },
    });
    value.entries[0].pr!.baseSha = null;
    recordActiveSessionSnapshot(db, value);
    expect(read().items[0].followUp.deferredReasons).toContain('base_revision_unknown');
  });

  it('holds checks that explicitly require human action without needing a configured guard rule', () => {
    const approval = check('deployment-approval');
    approval.conclusion = 'ACTION_REQUIRED';
    recordActiveSessionSnapshot(db, snapshot([approval]));
    expect(read().items[0]).toMatchObject({
      attention: ['human_only_checks'],
      followUp: { eligible: false, actions: [] },
    });
  });

  it.each([
    ['agent_not_idle', (s: ActiveSessionsSnapshot) => { s.entries[0].session.activity = 'working'; }],
    ['agent_not_idle', (s: ActiveSessionsSnapshot) => { s.entries[0].session.activity = 'waiting_for_user'; }],
    ['branch_mismatch', (s: ActiveSessionsSnapshot) => { s.entries[0].session.branch = 'other-branch'; }],
    ['source_unavailable', (s: ActiveSessionsSnapshot) => { s.sources.claudeLocal.ok = false; }],
    ['worktree_unknown', (s: ActiveSessionsSnapshot) => { s.entries[0].session.cwd = null; }],
    ['incomplete_checks', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.checks.detailsComplete = false; }],
    ['incomplete_checks', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.checks.total = 101; }],
    ['checks_pending', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.checks.pending = 1; }],
    ['mergeability_unknown', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.mergeable = 'UNKNOWN'; }],
    ['stale_pr', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.checkedAt = '2026-11-29T12:00:00Z'; }],
    ['no_open_pr', (s: ActiveSessionsSnapshot) => { s.entries[0].pr!.state = 'MERGED'; }],
  ])('defers unsafe observations: %s', (reason, mutate) => {
    const value = snapshot();
    mutate(value);
    recordActiveSessionSnapshot(db, value);
    expect(read().items[0].followUp).toMatchObject({ eligible: false, deferredReasons: expect.arrayContaining([reason]) });
  });

  it('reports freshness boundaries, including future clocks, and keeps stale evidence non-actionable', () => {
    recordActiveSessionSnapshot(db, snapshot());
    expect(read({ now: NOW + 300_000 }).stale).toBe(false);
    expect(read({ now: NOW + 300_001 }).items[0].followUp).toMatchObject({
      eligible: false, deferredReasons: expect.arrayContaining(['stale_snapshot', 'stale_pr']),
    });
    expect(read({ now: NOW - 1 }).stale).toBe(true);
    expect(read({ now: NOW + 400_000, maxAgeSeconds: 600 }).stale).toBe(false);
  });

  it('filters by exact identity, repository and provider, and paginates without hiding human-only cases', () => {
    const value = snapshot();
    value.entries.push({
      ...value.entries[0],
      session: { ...value.entries[0].session, provider: 'copilot', key: 'local:copilot:session-2', sessionId: 'session-2' },
    });
    recordActiveSessionSnapshot(db, value);
    expect(read({ repo: 'EXAMPLE-ORG', limit: 1 })).toMatchObject({ total: 2, returned: 1, truncated: true, nextOffset: 1 });
    expect(read({ repo: 'example-org/widget', offset: 1, limit: 1 })).toMatchObject({
      total: 2, returned: 1, truncated: false, nextOffset: null,
      items: [{ session: { sessionId: 'session-2' } }],
    });
    expect(read({ provider: 'claude', sessionKey: 'local:claude:session-1' }).total).toBe(1);
    expect(read({ provider: 'copilot' }).items[0].session.sessionId).toBe('session-2');
    expect(triageActiveSessions(db, { sessionKey: 'missing' }).ok).toBe(false);
    expect(triageActiveSessions(db, { maxAgeSeconds: -1 }).ok).toBe(false);
    expect(triageActiveSessions(db, { limit: 0 }).ok).toBe(false);
    expect(triageActiveSessions(db, { humanOnlyChecks: [{ ...GUARD, repo: '*' }] }).ok).toBe(false);
    expect(read({ repo: 'other-org/widget' }).total).toBe(0);
  });

  it('distinguishes incomplete source coverage from a healthy target source', () => {
    const value = snapshot();
    value.sources.copilotCloud = { ok: true, skipped: true, count: 0 };
    recordActiveSessionSnapshot(db, value);
    expect(read()).toMatchObject({ complete: false, sources: { copilotCloud: { skipped: true } } });
    expect(read().items[0].followUp.eligible).toBe(true);
  });
});
