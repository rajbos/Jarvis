/// <reference path="../../src/types/sql.js.d.ts" />
import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import type { ActiveSessionsSnapshot, PrReadiness } from '../../src/plugins/types';

const handlers = new Map<string, (...args: unknown[]) => unknown>();
const notificationShow = vi.fn();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  Notification: Object.assign(vi.fn().mockImplementation(function () { return { show: notificationShow }; }), { isSupported: () => true }),
  shell: { openExternal: vi.fn(async () => undefined) },
  clipboard: { writeText: vi.fn() },
}));

vi.mock('../../src/services/process-launch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/process-launch')>()),
  openTerminal: vi.fn(),
  resolveDirectory: vi.fn((p: string) => (p.startsWith('C:\missing') ? null : p)),
}));

vi.mock('../../src/services/copilot-session-message', () => ({
  sendCopilotSessionMessage: vi.fn(),
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/services/github-repo-access', () => ({
  accessForPrimary: vi.fn(async () => ({ id: 'me', host: 'github.com', login: 'me', token: 'tok', source: 'oauth', isPrimary: true })),
  // An org repo resolves to the org account.
  accessForRepo: vi.fn(async () => ({ id: 'me-org', host: 'github.com', login: 'me-org', token: 'tok-org', source: 'gh-cli', isPrimary: false })),
  ghCliFallbacks: vi.fn(async () => []),
}));

vi.mock('../../src/services/aoe-start', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/aoe-start')>()),
  startAoeMachine: vi.fn(),
}));

const vmReader = vi.hoisted(() => ({ status: vi.fn(), costs: vi.fn() }));
vi.mock('../../src/services/aoe-vm', () => ({ COST_DAYS: 7, createAoeVmReader: () => vmReader }));

vi.mock('../../src/services/active-sessions', () => ({
  collectActiveSessions: vi.fn(),
}));

import { Notification, shell, clipboard } from 'electron';
import { openTerminal } from '../../src/services/process-launch';
import { sendCopilotSessionMessage } from '../../src/services/copilot-session-message';
import { planAgentAction } from '../../src/services/agent-actions';
import {
  executeAgentAction,
  recordReadiness,
  refreshActiveSessions,
  registerHandlers,
  resetActiveSessionsState,
  runActiveSessionsSweep,
} from '../../src/plugins/active-sessions/handler';
import { collectActiveSessions } from '../../src/services/active-sessions';
import { getAoeConfig } from '../../src/agent/config';
import { resetVmCostCheck } from '../../src/plugins/active-sessions/aoe-setup';
import { startAoeMachine } from '../../src/services/aoe-start';
import { logger } from '../../src/services/logger';
import { getConfigValue, saveDatabase, setConfigValue } from '../../src/storage/database';
import { ghCliFallbacks } from '../../src/services/github-repo-access';
import { triageActiveSessions } from '../../src/mcp-server/tools/active-sessions';

function pr(overrides: Partial<PrReadiness> = {}): PrReadiness {
  const stage = { light: 'green' as const, label: 'ok', detail: 'ok', blocking: false };
  return {
    repoFullName: 'me/repo',
    prNumber: 1,
    title: 'Title',
    url: 'https://github.com/me/repo/pull/1',
    state: 'OPEN',
    isDraft: false,
    headSha: 'sha1',
    headRef: 'feature',
    checks: { ...stage, total: 1, pending: 0, failed: 0, passed: 1 },
    copilotReview: { ...stage, status: 'completed' },
    ready: true,
    waitingOn: [],
    checkedAt: '2026-03-01T00:00:00Z',
    ...overrides,
  };
}

function snapshotWith(prs: PrReadiness[]): ActiveSessionsSnapshot {
  return {
    entries: prs.map((p, i) => ({
      session: {
        key: `k${i}`, provider: 'copilot', origin: 'local', client: 'Copilot app', sessionId: `s${i}`, title: null,
        cwd: null, repoFullName: p.repoFullName, branch: p.headRef, activity: 'idle', startedAt: null, updatedAt: null,
        cloudTaskId: null, pid: 1,
      },
      agent: { light: 'green', label: 'Idle', detail: '', blocking: false },
      pr: p,
      prError: null,
      verdict: p.ready ? 'ready' : 'waiting',
      verdictLabel: p.ready ? 'Ready for review' : 'Waiting',
    })),
    sources: {
      copilotLocal: { ok: true, count: prs.length },
      claudeLocal: { ok: true, count: 0 },
      mistralVibeLocal: { ok: true, count: 0 },
      copilotCloud: { ok: false, count: 0, error: 'Agent tasks API 403' },
      aoe: { ok: true, count: 0, skipped: true },
    },
    readyCount: prs.filter((p) => p.ready).length,
    refreshedAt: '2026-03-01T00:00:00Z',
  };
}

let db: SqlJsDatabase;

beforeEach(async () => {
  vi.clearAllMocks();
  handlers.clear();
  resetActiveSessionsState();
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

describe('recordReadiness', () => {
  it('reports a PR as newly ready only once per head commit', () => {
    expect(recordReadiness(db, [pr()])).toHaveLength(1);
    expect(recordReadiness(db, [pr()])).toHaveLength(0);

    // New commit: not ready yet, then ready again → notify for the new sha
    expect(recordReadiness(db, [pr({ headSha: 'sha2', ready: false, waitingOn: ['checks'] })])).toHaveLength(0);
    const row = db.exec('SELECT head_sha, ready, waiting_on, ready_notified_sha FROM pr_readiness')[0].values[0];
    expect(row).toEqual(['sha2', 0, 'checks', 'sha1']);
    expect(recordReadiness(db, [pr({ headSha: 'sha2' })])).toHaveLength(1);
  });

  it('does not report PRs that are not ready', () => {
    expect(recordReadiness(db, [pr({ ready: false, waitingOn: ['copilot_review'] })])).toEqual([]);
  });

  it('holds the notification for held PRs without marking them notified', () => {
    expect(recordReadiness(db, [pr()], new Set(['me/repo#1']))).toEqual([]);
    expect(db.exec('SELECT ready, ready_notified_sha FROM pr_readiness')[0].values[0]).toEqual([1, null]);
    expect(recordReadiness(db, [pr()])).toHaveLength(1);
  });
});

describe('refreshActiveSessions', () => {
  it('publishes the sweep for MCP and replaces it even when the last session disappears', async () => {
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([pr()]));
    await refreshActiveSessions(db, () => null);
    const read = () => triageActiveSessions(db, { now: Date.parse('2026-03-01T00:00:00Z') });
    expect(read()).toMatchObject({ ok: true, value: { total: 1, items: [{ session: { sessionId: 's0' } }] } });
    expect(vi.mocked(collectActiveSessions).mock.calls[0][0].strict).toBe(true);

    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([]));
    vi.mocked(saveDatabase).mockClear();
    await refreshActiveSessions(db, () => null);
    expect(read()).toMatchObject({ ok: true, value: { total: 0, items: [] } });
    expect(saveDatabase).toHaveBeenCalledTimes(1);
  });

  it('persists readiness, notifies once and pushes the snapshot to the renderer', async () => {
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([pr(), pr({ prNumber: 2, ready: false, waitingOn: ['checks'] })]));
    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };

    const snap = await refreshActiveSessions(db, () => win as never);

    const opts = vi.mocked(collectActiveSessions).mock.calls[0][0];
    expect(opts).toMatchObject({ accessToken: 'tok', accessAccount: 'me' });
    const access = await opts.accessForRepo!('org/app');
    expect(access).toMatchObject({ token: 'tok-org', account: 'me-org' });
    // The GitHub CLI's logins back up a token that can't see the repo.
    vi.mocked(ghCliFallbacks).mockResolvedValueOnce([{ id: 'me', host: 'github.com', login: 'me', token: 'cli-me', source: 'gh-cli' }]);
    await expect(access!.fallbacks!()).resolves.toEqual([{ token: 'cli-me', account: 'me' }]);
    expect(saveDatabase).toHaveBeenCalled();
    expect(Notification).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Notification).mock.calls[0][0]).toMatchObject({ title: 'PR ready for your review' });
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('active-sessions:updated', snap);

    await refreshActiveSessions(db, () => null);
    expect(Notification).toHaveBeenCalledTimes(1);
  });

  it('waits to notify until the linked agent has stopped working', async () => {
    const working = snapshotWith([pr()]);
    working.entries[0].session.activity = 'working';
    vi.mocked(collectActiveSessions).mockResolvedValue(working);
    await refreshActiveSessions(db, () => null);
    expect(Notification).not.toHaveBeenCalled();

    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([pr()]));
    await refreshActiveSessions(db, () => null);
    expect(Notification).toHaveBeenCalledTimes(1);
  });

  it('shares one in-flight sweep between concurrent callers', async () => {
    let resolve!: (s: ActiveSessionsSnapshot) => void;
    vi.mocked(collectActiveSessions).mockReturnValue(new Promise((r) => { resolve = r; }));
    const a = refreshActiveSessions(db, () => null);
    const b = refreshActiveSessions(db, () => null);
    resolve(snapshotWith([]));
    expect(await a).toBe(await b);
    expect(collectActiveSessions).toHaveBeenCalledTimes(1);
  });
});

describe('runActiveSessionsSweep', () => {
  it('summarises the sweep for the task log', async () => {
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([pr(), pr({ prNumber: 2, ready: false, waitingOn: ['checks'] })]));
    expect(await runActiveSessionsSweep(db, () => null)).toEqual({
      sessions: 2, ready: 1, waiting: 1, errors: ['copilotCloud: Agent tasks API 403'],
    });
  });
});

describe('IPC handlers', () => {
  it('returns null before the first sweep and the latest snapshot afterwards', async () => {
    registerHandlers(db, () => null);
    const get = handlers.get('active-sessions:get')!;
    const refresh = handlers.get('active-sessions:refresh')!;
    expect(await get({})).toBeNull();

    const snapshot = snapshotWith([pr()]);
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshot);
    expect(await refresh({})).toEqual(snapshot);
    expect(await get({})).toEqual(snapshot);
  });

  it('wraps sweep failures in the IPC error shape', async () => {
    registerHandlers(db, () => null);
    vi.mocked(collectActiveSessions).mockRejectedValue(new Error('boom'));
    expect(await handlers.get('active-sessions:refresh')!({})).toMatchObject({ ok: false, error: expect.stringContaining('boom') });
  });
});

describe('Agent of Empires setup', () => {
  const TOKEN = 'first-token';
  /** Another server, which refuses connections at once. */
  const OTHER = 'http://127.0.0.1:1';
  const SESSIONS_KEY = 'aoe_sessions_v1';
  const row = { id: '0123456789abcdef', status: 'idle' };
  let dir: string;
  let server: http.Server;
  let url: string;
  let seen: Array<string | undefined>;

  // Most tests save without anything to start.
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({}, ...args, ...(channel === 'aoe:save' && args.length === 2 ? ['', ''] : []));
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8'));
  const writeConfig = (value: unknown) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value));
  const stop = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  const sweeps = () => vi.mocked(collectActiveSessions).mock.calls.map(([options]) => options.discoverAoe);

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-aoe-'));
    vi.stubEnv('JARVIS_CONFIG_DIR', dir);
    seen = [];
    server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      const ok = req.headers.authorization === `Bearer ${TOKEN}`;
      res.writeHead(ok ? 200 : 401).end(ok ? JSON.stringify({ version: 1, sessions: [row] }) : '{}');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([]));
    registerHandlers(db, () => null);
  });

  afterEach(async () => {
    await stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is not set up at first', async () => {
    expect(await call('aoe:status')).toEqual({ state: 'not_configured', url: null, hasToken: false });
  });

  it('saves without a restart, keeps the other settings, and never gives or writes the token away', async () => {
    writeConfig({ custom: 'kept', preferences: { localRepoSortKey: 'notifs' } });
    const logged = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level).mockImplementation(() => {}));

    const status = await call('aoe:save', `${url}/`, ` ${TOKEN} `);

    expect(status).toEqual({ state: 'connected', sessionCount: 1, url, hasToken: true });
    expect(readConfig()).toEqual({ custom: 'kept', preferences: { localRepoSortKey: 'notifs' }, agentOfEmpires: { url } });
    expect(fs.readdirSync(dir).sort()).toEqual(['aoe-token.bin', 'config.json']);
    expect(fs.readFileSync(path.join(dir, 'aoe-token.bin'), 'utf-8')).not.toContain(TOKEN);
    await vi.waitFor(() => expect(sweeps()).toEqual([expect.any(Function)]));
    expect(JSON.stringify([status, ...logged.map((spy) => spy.mock.calls)])).not.toContain(TOKEN);
  });

  it('sweeps again after one that started with the old settings', async () => {
    let finish!: (snapshot: ActiveSessionsSnapshot) => void;
    vi.mocked(collectActiveSessions).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const running = call('active-sessions:refresh');
    await vi.waitFor(() => expect(sweeps()).toEqual([null]));
    await call('aoe:save', url, TOKEN);
    expect(sweeps()).toHaveLength(1);
    finish(snapshotWith([]));
    await running;
    await vi.waitFor(() => expect(sweeps()).toEqual([null, expect.any(Function)]));
  });

  it.each(['http://aoe.example.org', 'http://8.8.8.8:8090', 'ftp://10.0.0.4', '10.0.0.4:8090', 'http://user:pw@10.0.0.4', ''])('refuses the address %j', async (bad) => {
    expect(await call('aoe:save', bad, TOKEN)).toMatchObject({ ok: false, error: expect.stringMatching(/address/i) });
    expect(await call('aoe:test-connection', bad, TOKEN)).toMatchObject({ ok: false });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('reports an address in config.json that is not allowed, without calling it', async () => {
    writeConfig({ agentOfEmpires: { url: 'http://aoe.example.org', token: TOKEN } });
    expect(await call('aoe:status')).toEqual({ state: 'url_not_allowed', url: 'http://aoe.example.org', hasToken: true });
  });

  it('reports a refused token, and saves the one that replaces it', async () => {
    expect(await call('aoe:save', url, 'wrong')).toMatchObject({ state: 'token_refused', hasToken: true });
    expect(await call('aoe:save', url, TOKEN)).toMatchObject({ state: 'connected' });
  });

  it('refuses a token that cannot be sent, without repeating it', async () => {
    const result = await call('aoe:save', url, 'two words');
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('token') });
    expect(JSON.stringify(result)).not.toContain('two words');
  });

  it('saves while the machine is off', async () => {
    await stop();
    expect(await call('aoe:save', url, TOKEN)).toEqual({ state: 'offline', url, hasToken: true });
    expect(readConfig().agentOfEmpires).toEqual({ url });
  });

  it('tests a connection without saving anything', async () => {
    expect(await call('aoe:test-connection', url, TOKEN)).toEqual({ state: 'connected', sessionCount: 1 });
    expect(await call('aoe:test-connection', url, 'wrong')).toMatchObject({ state: 'token_refused' });
    expect(await call('aoe:test-connection', url, '')).toMatchObject({ ok: false, error: 'Enter the token.' });
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(sweeps()).toEqual([]);
  });

  it('uses the stored token for the same server only', async () => {
    await call('aoe:save', OTHER, TOKEN);
    seen = [];
    for (const channel of ['aoe:save', 'aoe:test-connection']) {
      expect(await call(channel, url, '')).toMatchObject({ ok: false, error: expect.stringContaining('another address') });
    }
    expect(seen).toEqual([]);
    expect(readConfig().agentOfEmpires).toEqual({ url: OTHER });

    await call('aoe:save', url, TOKEN);
    expect(await call('aoe:save', `${url}/base`, '')).toMatchObject({ url: `${url}/base`, hasToken: true, state: 'connected' });
  });

  it('changes nothing when the token file cannot be replaced', async () => {
    await call('aoe:save', OTHER, 'old-token');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('locked'); });
    expect(await call('aoe:save', url, TOKEN)).toMatchObject({ ok: false, error: 'locked' });
    expect(readConfig().agentOfEmpires).toEqual({ url: OTHER });
    expect(getAoeConfig()).toEqual({ url: OTHER, token: 'old-token' });
  });

  it('does not overwrite or quote a config.json it cannot read', async () => {
    const broken = '{ "agentOfEmpires": { "token": "pasted-secret" ';
    fs.writeFileSync(path.join(dir, 'config.json'), broken);
    for (const args of [['aoe:status'], ['aoe:save', url, TOKEN], ['aoe:save', url, ''], ['aoe:disconnect']] as const) {
      const [channel, ...rest] = args;
      const result = await call(channel, ...rest);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('not valid JSON') });
    }
    expect(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8')).toBe(broken);
  });

  it('forgets the remembered sessions of another server, but not of the same one', async () => {
    await call('aoe:save', url, TOKEN);
    setConfigValue(db, SESSIONS_KEY, 'remembered');
    await call('aoe:save', url, TOKEN);
    expect(getConfigValue(db, SESSIONS_KEY)).toBe('remembered');
    await call('aoe:save', OTHER, TOKEN);
    expect(getConfigValue(db, SESSIONS_KEY)).toBeNull();
  });

  it('disconnects: removes the address, the token file and the remembered sessions', async () => {
    writeConfig({ custom: 'kept' });
    await call('aoe:save', url, TOKEN);
    await vi.waitFor(() => expect(sweeps()).toHaveLength(1));
    const lateSweep = sweeps()[0]!;
    setConfigValue(db, SESSIONS_KEY, 'remembered');

    expect(await call('aoe:disconnect')).toEqual({ state: 'not_configured', url: null, hasToken: false });
    expect(readConfig()).toEqual({ custom: 'kept' });
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
    expect(getConfigValue(db, SESSIONS_KEY)).toBeNull();
    await vi.waitFor(() => expect(sweeps().at(-1)).toBeNull());

    // A sweep that was still waiting for its answer does not bring the list back.
    await lateSweep();
    expect(getConfigValue(db, SESSIONS_KEY)).toBeNull();
  });
});

describe('starting the Agent of Empires machine', () => {
  const VM = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Compute/virtualMachines/vm-example';
  const URL = 'http://127.0.0.1:1';
  let dir: string;
  const send = vi.fn();
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } };
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
  const section = () => JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf-8')).agentOfEmpires;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-aoe-start-'));
    vi.stubEnv('JARVIS_CONFIG_DIR', dir);
    vi.mocked(startAoeMachine).mockReset();
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([]));
    registerHandlers(db, () => window as never);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps what to start next to the address, and removes it when it is emptied', async () => {
    expect(await call('aoe:save', URL, 'tok', ` ${VM} `, ' work-vpn ')).toEqual({ state: 'offline', url: URL, hasToken: true, vm: VM, vpn: 'work-vpn' });
    expect(section()).toEqual({ url: URL, vm: VM, vpn: 'work-vpn' });
    expect(await call('aoe:save', URL, '', '', '')).toEqual({ state: 'offline', url: URL, hasToken: true });
    expect(section()).toEqual({ url: URL });
  });

  it('saves nothing when the VM or the VPN name is not valid', async () => {
    expect(await call('aoe:save', URL, 'tok', 'my-vm', '')).toMatchObject({ ok: false, error: expect.stringContaining('resource ID') });
    expect(await call('aoe:save', URL, 'tok', '', '/disconnect')).toMatchObject({ ok: false, error: expect.stringContaining('VPN') });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('marks the unreachable source as startable only when there is something to start', async () => {
    const status = async () => {
      await call('active-sessions:refresh');
      return (await vi.mocked(collectActiveSessions).mock.calls.at(-1)![0].discoverAoe!()).status;
    };
    await call('aoe:save', URL, 'tok', '', '');
    expect(await status()).toEqual({ ok: true, offline: true, count: 0 });
    await call('aoe:save', URL, 'tok', '', 'work-vpn');
    expect(await status()).toMatchObject({ offline: true, startable: 'vpn' });
    await call('aoe:save', URL, 'tok', VM, 'work-vpn');
    expect(await status()).toMatchObject({ offline: true, startable: 'vm' });
  });

  it('starts once for two clicks, reports the steps, and sweeps afterwards', async () => {
    await call('aoe:save', URL, 'tok', VM, 'work-vpn');
    await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalledTimes(1));
    let finish!: () => void;
    vi.mocked(startAoeMachine).mockImplementation(async (_config, _target, onStep) => {
      onStep('vm');
      await new Promise<void>((resolve) => { finish = resolve; });
      return { state: 'connected', sessionCount: 2 };
    });
    const clicks = [call('aoe:start'), call('aoe:start')];
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith('aoe:start-step', 'vm'));
    finish();
    const connected = { state: 'connected', sessionCount: 2, url: URL, hasToken: true, vm: VM, vpn: 'work-vpn' };
    expect(await Promise.all(clicks)).toEqual([connected, connected]);
    expect(startAoeMachine).toHaveBeenCalledTimes(1);
    expect(vi.mocked(startAoeMachine).mock.calls[0].slice(0, 2)).toEqual([{ url: URL, token: 'tok' }, { vm: VM, vpn: 'work-vpn' }]);
    await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalledTimes(2));
  });

  it('can be tried again after a failure', async () => {
    await call('aoe:save', URL, 'tok', VM, '');
    vi.mocked(startAoeMachine).mockRejectedValueOnce(new Error('no capacity')).mockResolvedValueOnce({ state: 'connected', sessionCount: 0 });
    expect(await call('aoe:start')).toEqual({ ok: false, error: 'no capacity' });
    expect(await call('aoe:start')).toMatchObject({ state: 'connected' });
  });

  it('starts nothing without settings, or with a VM in config.json that is not valid', async () => {
    expect(await call('aoe:start')).toMatchObject({ ok: false, error: expect.stringContaining('first') });
    await call('aoe:save', URL, 'tok', '', '');
    expect(await call('aoe:start')).toMatchObject({ ok: false, error: expect.stringContaining('Azure VM') });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ agentOfEmpires: { url: URL, vm: '../other' } }));
    expect(await call('aoe:start')).toMatchObject({ ok: false, error: expect.stringContaining('resource ID') });
    expect(startAoeMachine).not.toHaveBeenCalled();
  });

  it('reports on the VM only when one is set up, and never starts anything for it', async () => {
    vmReader.status.mockResolvedValue({ name: 'vm-example', power: 'deallocated' });
    vmReader.costs.mockResolvedValue({ days: [], tables: [], fetchedAt: null });
    await call('aoe:save', URL, 'tok', '', 'work-vpn');
    expect(await call('aoe:vm-status')).toBeNull();
    expect(await call('aoe:vm-costs')).toBeNull();
    expect(vmReader.status).not.toHaveBeenCalled();

    await call('aoe:save', URL, 'tok', VM, '');
    expect(await call('aoe:vm-status')).toEqual({ name: 'vm-example', power: 'deallocated' });
    expect(await call('aoe:vm-costs')).toEqual({ days: [], tables: [], fetchedAt: null });
    expect(vmReader.status).toHaveBeenCalledWith(VM);
    expect(vmReader.costs).toHaveBeenCalledWith(VM);
    expect(startAoeMachine).not.toHaveBeenCalled();
  });

  describe('costs per PR', () => {
    const today = new Date().toISOString().slice(0, 10);
    const costs = {
      days: [{ date: today, incomplete: true }], fetchedAt: new Date().toISOString(),
      tables: [{ currency: 'EUR', resources: [], totals: [2] }],
    };
    const send = vi.fn();
    const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as Electron.BrowserWindow;
    const withUsage = (): ActiveSessionsSnapshot => {
      const snapshot = snapshotWith([pr()]);
      Object.assign(snapshot.entries[0].session, {
        origin: 'aoe', sessionId: '0123456789abcdef',
        localUsage: {
          primaryModel: null, models: [], totalTokens: 10, credits: null, estimatedUsd: 1,
          days: [{ date: today, totalTokens: 10, estimatedUsd: 1 }],
        },
      });
      return snapshot;
    };

    beforeEach(async () => {
      resetVmCostCheck();
      vmReader.costs.mockReset().mockResolvedValue(costs);
      await call('aoe:save', URL, 'tok', VM, '');
      await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalled());
      await refreshActiveSessions(db, () => null);
      vi.mocked(collectActiveSessions).mockImplementation(async () => withUsage());
      send.mockReset();
    });

    it('shows the token cost at once and adds the VM cost when Azure has answered', async () => {
      expect(vmReader.costs).not.toHaveBeenCalled();
      const snapshot = await refreshActiveSessions(db, () => window);
      expect(snapshot.entries[0].prCost).toMatchObject({ sessionCount: 1, days: [{ date: today, estimatedUsd: 1 }] });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(send.mock.calls[1][1].entries[0].prCost.days[0]).toMatchObject({ vm: [{ currency: 'EUR', amount: 2 }], vmIncomplete: true });
    });

    it('does not ask Azure on every sweep, nor after a restart when the stored costs are recent', async () => {
      await refreshActiveSessions(db, () => window);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      await refreshActiveSessions(db, () => window);
      resetVmCostCheck();
      await refreshActiveSessions(db, () => window);
      expect(vmReader.costs).toHaveBeenCalledTimes(1);
    });

    it('waits after a failure, and stores nothing of it', async () => {
      vmReader.costs.mockResolvedValue({ days: [], tables: [], fetchedAt: null, error: 'Run "az login"' });
      await refreshActiveSessions(db, () => window);
      await refreshActiveSessions(db, () => window);
      expect(vmReader.costs).toHaveBeenCalledTimes(1);
      expect(db.exec('SELECT * FROM aoe_vm_costs')).toEqual([]);
    });
  });
});

describe('active-sessions:run-action', () => {
  const failing = pr({
    ready: true,
    checks: { light: 'red', label: '2 failed', detail: '', blocking: false, total: 3, pending: 0, failed: 2, passed: 1, failedNames: ['build', 'lint'] },
    baseRef: 'main',
    mergeable: 'CONFLICTING',
  });

  async function snapshotReady(entryPatch: Partial<ActiveSessionsSnapshot['entries'][number]['session']> = {}) {
    const snapshot = snapshotWith([failing]);
    Object.assign(snapshot.entries[0].session, entryPatch);
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshot);
    registerHandlers(db, () => null);
    await handlers.get('active-sessions:refresh')!({});
    return snapshot.entries[0].session.key;
  }

  it('rejects bad arguments and unknown sessions', async () => {
    registerHandlers(db, () => null);
    expect(await handlers.get('active-sessions:run-action')!({}, 'k0', 'nope')).toEqual({ ok: false, error: 'Invalid arguments' });
    expect(await handlers.get('active-sessions:run-action')!({}, 'k0', 'open')).toMatchObject({ ok: false, error: expect.stringContaining('refresh') });
  });

  it('opens Copilot app sessions through a ghapp:// deep link', async () => {
    const key = await snapshotReady({ client: 'Copilot app', sessionId: 'app-1' });
    const result = await handlers.get('active-sessions:run-action')!({}, key, 'open');
    expect(result).toMatchObject({ ok: true, kind: 'deep-link' });
    expect(vi.mocked(shell.openExternal)).toHaveBeenCalledWith('ghapp://sessions/app-1');
    expect(vi.mocked(clipboard.writeText)).not.toHaveBeenCalled();
  });

  it('nudges a steerable Copilot CLI session in place', async () => {
    const key = await snapshotReady({ client: 'Copilot CLI', sessionId: 'cli-1', steerable: true });
    vi.mocked(sendCopilotSessionMessage).mockResolvedValueOnce({ ok: true, targetSessionName: 'brakes' });
    expect(await handlers.get('active-sessions:run-action')!({}, key, 'nudge')).toMatchObject({ ok: true, kind: 'session-message', prompt: 'Where are we?' });
    expect(vi.mocked(sendCopilotSessionMessage)).toHaveBeenCalledWith('cli-1', 'Where are we?');
    expect(vi.mocked(openTerminal)).not.toHaveBeenCalled();

    vi.mocked(sendCopilotSessionMessage).mockResolvedValueOnce({ ok: false, error: 'The Copilot session is no longer listening' });
    expect(await handlers.get('active-sessions:run-action')!({}, key, 'nudge')).toEqual({ ok: false, error: 'The Copilot session is no longer listening' });
  });

  it('refuses to nudge a session that does not accept messages', async () => {
    const key = await snapshotReady({ client: 'Copilot CLI', sessionId: 'cli-2' });
    expect(await handlers.get('active-sessions:run-action')!({}, key, 'nudge')).toMatchObject({ ok: false, error: expect.stringContaining('sessionManagementTools') });
    expect(vi.mocked(sendCopilotSessionMessage)).not.toHaveBeenCalled();
  });

  it('resumes Claude Code in a terminal with the fix-checks prompt', async () => {
    const key = await snapshotReady({ provider: 'claude', client: 'Claude Code', sessionId: 'c-1', cwd: 'C:\src\repo' });
    const result = await handlers.get('active-sessions:run-action')!({}, key, 'fix_checks');
    expect(result).toMatchObject({ ok: true, kind: 'terminal', prompt: expect.stringContaining('build, lint') });
    const [cwd, command] = vi.mocked(openTerminal).mock.calls[0];
    expect(cwd).toBe('C:\src\repo');
    expect(command).toMatchObject({ file: 'claude', args: ['--resume', 'c-1', expect.stringContaining('build, lint')] });
  });

  it('puts a prompt that cannot cross the command line safely on the clipboard', async () => {
    const hostile = pr({ headRef: 'x"&echo&"', state: 'OPEN', checks: { light: 'red', label: 'x', detail: 'x', blocking: true, total: 1, pending: 0, failed: 1, passed: 0, failedNames: ['%PATH%'] } });
    const entry = { ...snapshotWith([hostile]).entries[0] };
    entry.session = { ...entry.session, provider: 'claude', client: 'Claude Code', sessionId: 'c-1', cwd: 'C:/src/repo' };
    const result = await executeAgentAction(db, entry, planAgentAction('fix_checks', entry));
    expect(result).toMatchObject({ ok: true, kind: 'terminal', message: expect.stringContaining('clipboard') });
    expect(vi.mocked(openTerminal).mock.calls[0][1]).toEqual({ file: 'claude', args: ['--resume', 'c-1'] });
    expect(vi.mocked(clipboard.writeText)).toHaveBeenCalledWith(expect.stringContaining('%PATH%'));
  });

  it('copies a Mistral Vibe prompt for its orchestrator to the clipboard without opening anything', async () => {
    const key = await snapshotReady({
      provider: 'mistral-vibe', client: 'Mistral Vibe', sessionId: 'v-1', cwd: 'C:/src/repo',
      orchestrator: { sessionId: 'v-0', title: 'Open issues sweep' },
    });
    const result = await handlers.get('active-sessions:run-action')!({}, key, 'fix_checks');
    expect(result).toMatchObject({ ok: true, kind: 'clipboard', message: expect.stringContaining('orchestrator “Open issues sweep”') });
    expect(vi.mocked(clipboard.writeText)).toHaveBeenCalledWith(expect.stringMatching(/^The session you started, .*build, lint/));
    expect(vi.mocked(shell.openExternal)).not.toHaveBeenCalled();
    expect(vi.mocked(openTerminal)).not.toHaveBeenCalled();
  });

  it('reports a refused terminal launch instead of throwing', async () => {
    vi.mocked(openTerminal).mockImplementationOnce(() => { throw new Error('refused'); });
    const key = await snapshotReady({ provider: 'claude', client: 'Claude Code', cwd: 'C:/src/repo' });
    expect(await handlers.get('active-sessions:run-action')!({}, key, 'open')).toEqual({ ok: false, error: 'Could not open a terminal: refused' });
  });

  it('fails cleanly when the session folder is gone', async () => {
    const key = await snapshotReady({ provider: 'claude', client: 'Claude Code', cwd: 'C:\missing\repo' });
    expect(await handlers.get('active-sessions:run-action')!({}, key, 'open')).toMatchObject({ ok: false, error: expect.stringContaining('missing') });
    expect(vi.mocked(openTerminal)).not.toHaveBeenCalled();
  });

  it('asks @copilot to resolve conflicts on a cloud task via a PR comment', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const key = await snapshotReady({ origin: 'cloud', client: 'Copilot cloud agent', cloudTaskId: 't1', cwd: null });
    const result = await handlers.get('active-sessions:run-action')!({}, key, 'resolve_conflicts');
    expect(result).toMatchObject({ ok: true, kind: 'pr-comment', message: expect.stringContaining('as @me-org') });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(url).toBe('https://api.github.com/repos/me/repo/issues/1/comments');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer tok-org');
    expect(JSON.parse(init.body)).toEqual({ body: expect.stringMatching(/^@copilot The pull request .*merge conflicts/) });
    vi.unstubAllGlobals();
  });

  it('reports why a prompt action is unavailable instead of doing anything', async () => {
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([pr()]));
    registerHandlers(db, () => null);
    await handlers.get('active-sessions:refresh')!({});
    expect(await handlers.get('active-sessions:run-action')!({}, 'k0', 'fix_checks')).toEqual({ ok: false, error: 'No failing checks.' });
    expect(vi.mocked(shell.openExternal)).not.toHaveBeenCalled();
  });
});

describe('starting an Agent of Empires session', () => {
  const VM = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Compute/virtualMachines/vm-example';
  const TOKEN = 'secret-token';
  const PROMPT = 'Fix the secret brakes';
  const input = { repository: 'example-org/widget', prompt: PROMPT, title: ' Brakes ', attemptId: '7b3f8f0e-6f0f-4c55-9a9e-0a2b6d1c3e4f' };
  let dir: string;
  let server: http.Server;
  let url: string;
  let repositories: { status: number; body: unknown };
  let started: { status: number; body: unknown };
  let posts: unknown[];
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({}, ...args);
  const stop = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-aoe-new-'));
    vi.stubEnv('JARVIS_CONFIG_DIR', dir);
    posts = [];
    repositories = { status: 200, body: { repositories: [{ repository: 'example-org/widget' }] } };
    started = { status: 201, body: { id: '0123456789abcdef', url: 'http://localhost:18080/session/0123456789abcdef' } };
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.method === 'POST') posts.push(JSON.parse(body));
        const answer = req.method === 'POST' ? started : req.url === '/repositories' ? repositories : { status: 200, body: { version: 1, sessions: [] } };
        res.writeHead(answer.status).end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.mocked(collectActiveSessions).mockResolvedValue(snapshotWith([]));
    registerHandlers(db, () => null);
    await call('aoe:save', url, TOKEN, VM, '');
    await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalledTimes(1));
  });
  afterEach(async () => {
    await stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('remembers the repositories while the VM is off, and forgets them on disconnect', async () => {
    expect(await call('aoe:repositories')).toEqual({ state: 'ok', repositories: ['example-org/widget'] });
    await stop();
    expect(await call('aoe:repositories')).toEqual({ state: 'offline', repositories: ['example-org/widget'], startable: 'vm' });
    expect(startAoeMachine).not.toHaveBeenCalled();
    await call('aoe:disconnect');
    expect(await call('aoe:repositories')).toEqual({ state: 'not_configured', repositories: [] });
    expect(getConfigValue(db, 'aoe_repositories_v1')).toBeNull();
  });

  it('has no repositories for an API that cannot start sessions', async () => {
    await call('aoe:repositories');
    repositories = { status: 404, body: { error: 'not_found' } };
    expect(await call('aoe:repositories')).toEqual({ state: 'outdated', repositories: [] });
  });

  it('starts one, refreshes the list, and logs neither the prompt nor the token', async () => {
    const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level).mockImplementation(() => undefined));
    await call('aoe:repositories');
    expect(await call('aoe:start-session', { ...input, repository: 'Example-Org/Widget' }))
      .toEqual({ ok: true, id: '0123456789abcdef', url: 'http://localhost:18080/session/0123456789abcdef' });
    expect(posts).toEqual([{ repository: 'example-org/widget', prompt: PROMPT, title: 'Brakes' }]);
    await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalledTimes(2));
    started = { status: 502, body: { error: 'start_failed' } };
    await call('aoe:start-session', input);
    await call('aoe:start-session', { ...input, prompt: PROMPT.repeat(1000) });
    const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    expect(logged).toContain('example-org/widget');
    expect(logged).not.toContain(PROMPT);
    expect(logged).not.toContain(TOKEN);
  });

  it('also refreshes the list when the session may have started, but not when it did not', async () => {
    await call('aoe:repositories');
    started = { status: 429, body: { error: 'too_many_sessions' } };
    expect(await call('aoe:start-session', input)).toMatchObject({ ok: false });
    started = { status: 502, body: { error: 'delivery_unknown' } };
    expect(await call('aoe:start-session', input)).toMatchObject({ ok: false, uncertain: true });
    await vi.waitFor(() => expect(collectActiveSessions).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['an unknown repository', { repository: 'example-org/other' }],
    ['an empty prompt', { prompt: ' \n ' }],
    ['a prompt that is too long', { prompt: 'x'.repeat(8001) }],
    ['a title that is too long', { title: 'x'.repeat(101) }],
    ['an attempt without a UUID', { attemptId: 'again' }],
    ['a prompt that is not text', { prompt: { text: 'x' } }],
  ])('refuses %s without asking the VM', async (_name, change) => {
    await call('aoe:repositories');
    expect(await call('aoe:start-session', { ...input, ...change })).toMatchObject({ ok: false, error: expect.any(String) });
    expect(posts).toEqual([]);
  });

  it('accepts 8000 emoji, like the API', async () => {
    await call('aoe:repositories');
    expect(await call('aoe:start-session', { ...input, prompt: '🏰'.repeat(8000) })).toMatchObject({ ok: true });
  });
});
