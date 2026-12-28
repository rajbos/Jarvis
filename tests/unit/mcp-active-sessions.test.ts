/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import type { ActiveSessionsSnapshot, PrCheckDetail } from '../../src/plugins/types';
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

  it('leaves Agent of Empires sessions out: readers act on local editor sessions', () => {
    const value = snapshot();
    value.entries.push({ ...value.entries[0], session: { ...value.entries[0].session, key: 'aoe:0123456789abcdef', origin: 'aoe' } });
    recordActiveSessionSnapshot(db, value);
    expect(read().items.map((i) => i.session.origin)).toEqual(['local']);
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
