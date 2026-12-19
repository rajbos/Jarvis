import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { deriveVibeActivity, discoverMistralVibeLocalSessions } from '../../src/services/mistral-vibe-sessions';

const NOW = Date.parse('2026-03-01T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const startedLongAgo = async (pids: number[]) => new Map(pids.map((p) => [p, 0]));

const ID_WORKING = '11111111-1111-4111-8111-111111111111';
const ID_IDLE = '22222222-2222-4222-8222-222222222222';
const ID_DONE = '33333333-3333-4333-8333-333333333333';
const ID_OLD = '44444444-4444-4444-8444-444444444444';
const ID_ARCHIVED = '55555555-5555-4555-8555-555555555555';
const ID_CHILD = '66666666-6666-4666-8666-666666666666';

let home: string;

function touch(file: string, msAgo: number) {
  const t = new Date(NOW - msAgo);
  fs.utimesSync(file, t, t);
}

function session(id: string, opts: {
  leased?: boolean; journalAgo?: number; metaAgo?: number; meta?: Record<string, unknown>; pid?: number;
}) {
  const dir = path.join(home, 'logs', 'session', 'unified', id);
  fs.mkdirSync(path.join(dir, 'journal'), { recursive: true });
  const metaFile = path.join(dir, 'meta.json');
  fs.writeFileSync(metaFile, JSON.stringify({
    session_id: id,
    parent_session_id: null,
    start_time: '2026-03-01T10:00:00.000+00:00',
    end_time: '2026-03-01T11:00:00.000+00:00',
    title: `Session ${id.slice(0, 1)}`,
    archived_at: null,
    environment: { working_directory: 'C:\work\example-org\app' },
    artifacts: [],
    ...opts.meta,
  }));
  touch(metaFile, opts.metaAgo ?? 30 * MIN);
  if (opts.journalAgo !== undefined) {
    const j = path.join(dir, 'journal', '0000000000000001.jsonl');
    fs.writeFileSync(j, '{}\n');
    touch(j, opts.journalAgo);
  }
  if (opts.leased) {
    const activeDir = path.join(home, 'logs', 'session', 'active');
    fs.mkdirSync(activeDir, { recursive: true });
    const lock = path.join(activeDir, `${id}.lock.json`);
    fs.writeFileSync(lock, JSON.stringify({ process_id: opts.pid ?? 4242, session_id: id, lease_version: 1 }));
    touch(lock, HOUR);
  }
}

const discover = (extra: Record<string, unknown> = {}) => discoverMistralVibeLocalSessions({
  vibeHome: home,
  now: () => NOW,
  isPidAlive: (pid) => pid === 4242,
  getProcessStartTimes: startedLongAgo,
  ...extra,
});

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-vibe-')); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('deriveVibeActivity', () => {
  it('maps lease + journal recency to an activity', () => {
    expect(deriveVibeActivity(true, NOW - 10_000, NOW)).toBe('working');
    expect(deriveVibeActivity(true, NOW - 5 * MIN, NOW)).toBe('idle');
    expect(deriveVibeActivity(true, null, NOW)).toBe('unknown');
    expect(deriveVibeActivity(false, NOW - 1000, NOW)).toBe('completed');
  });
});

describe('discoverMistralVibeLocalSessions', () => {
  it('returns nothing when Vibe is not installed', async () => {
    expect(await discover()).toEqual([]);
  });

  it('classifies leased sessions as working/idle and unleased recent ones as completed', async () => {
    session(ID_WORKING, { leased: true, journalAgo: 20_000 });
    session(ID_IDLE, { leased: true, journalAgo: 10 * MIN });
    session(ID_DONE, { journalAgo: 2 * HOUR, metaAgo: 2 * HOUR, meta: { end_time: '2026-03-01T09:00:00.000+00:00' } });
    const byId = new Map((await discover()).map((s) => [s.sessionId, s]));
    expect(byId.get(ID_WORKING)?.activity).toBe('working');
    expect(byId.get(ID_IDLE)?.activity).toBe('idle');
    expect(byId.get(ID_DONE)?.activity).toBe('completed');
    const working = byId.get(ID_WORKING)!;
    expect(working).toMatchObject({
      provider: 'mistral-vibe', origin: 'local', client: 'Mistral Vibe', cwd: 'C:\work\example-org\app',
      key: `local:mistral-vibe:${ID_WORKING}`,
    });
    expect(working.startedAt).toBe('2026-03-01T10:00:00.000Z');
  });

  it('ignores a lease whose process is gone', async () => {
    session(ID_WORKING, { leased: true, journalAgo: 20_000, pid: 999 });
    const [s] = await discover();
    expect(s.activity).toBe('completed');
  });

  it('drops finished sessions outside the window, archived ones and sub-sessions', async () => {
    session(ID_OLD, { journalAgo: 48 * HOUR, metaAgo: 48 * HOUR, meta: { end_time: '2026-02-26T09:00:00.000+00:00' } });
    session(ID_ARCHIVED, { journalAgo: HOUR, meta: { archived_at: '2026-03-01T11:30:00.000+00:00' } });
    session(ID_CHILD, { leased: true, journalAgo: 1000, meta: { parent_session_id: ID_WORKING } });
    expect(await discover()).toEqual([]);
  });

  it('links the newest pull request artifact', async () => {
    session(ID_WORKING, {
      leased: true,
      journalAgo: 1000,
      meta: {
        artifacts: [
          { kind: 'pull_request', external_key: 'github.com/example-org/app/pull/3' },
          { kind: 'branch', external_key: 'x' },
          { kind: 'pull_request', external_key: 'github.com/example-org/app/pull/7' },
        ],
      },
    });
    const [s] = await discover();
    expect(s.linkedPr).toEqual({ repoFullName: 'example-org/app', number: 7 });
  });

  it('names the orchestrator session that started a session', async () => {
    session(ID_IDLE, { leased: true, journalAgo: 10 * MIN, meta: { title: 'Open issues sweep' } });
    session(ID_WORKING, { leased: true, journalAgo: 1000, meta: { spawned_by_session_id: ID_IDLE, started_by_session_id: ID_IDLE } });
    session(ID_DONE, { journalAgo: HOUR, meta: { started_by_session_id: ID_IDLE } });
    const byId = new Map((await discover()).map((s) => [s.sessionId, s]));
    expect(byId.get(ID_WORKING)?.orchestrator).toEqual({ sessionId: ID_IDLE, title: 'Open issues sweep' });
    expect(byId.get(ID_DONE)?.orchestrator).toEqual({ sessionId: ID_IDLE, title: 'Open issues sweep' });
    expect(byId.get(ID_IDLE)?.orchestrator).toBeNull();
  });

  it('drops an orchestrator that is archived, missing or not a session id', async () => {
    session(ID_ARCHIVED, { journalAgo: HOUR, meta: { archived_at: '2026-03-01T11:30:00.000+00:00' } });
    session(ID_WORKING, { leased: true, journalAgo: 1000, meta: { spawned_by_session_id: ID_ARCHIVED } });
    session(ID_IDLE, { leased: true, journalAgo: 1000, meta: { spawned_by_session_id: ID_OLD } });
    session(ID_DONE, { journalAgo: HOUR, meta: { spawned_by_session_id: '../../etc' } });
    for (const s of await discover()) expect(s.orchestrator).toBeNull();
  });

  it('skips folders and lock files whose names are not session uuids', async () => {
    session(ID_WORKING, { leased: true, journalAgo: 1000 });
    fs.mkdirSync(path.join(home, 'logs', 'session', 'unified', '..evil'), { recursive: true });
    fs.writeFileSync(path.join(home, 'logs', 'session', 'active', 'x.lock.json'), JSON.stringify({ process_id: 4242, session_id: '../../etc' }));
    expect((await discover()).map((s) => s.sessionId)).toEqual([ID_WORKING]);
  });

  it('survives a half-written meta.json', async () => {
    session(ID_WORKING, { leased: true, journalAgo: 1000 });
    fs.writeFileSync(path.join(home, 'logs', 'session', 'unified', ID_WORKING, 'meta.json'), '{"session_id": ');
    expect(await discover()).toEqual([]);
  });
});
