import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { discoverAoeSessions, sendAoeMessage, type AoeConfig, type AoeSessionStore } from '../../src/services/aoe-sessions';

const ID = '0123456789abcdef';
const TOKEN = 'test-token';
const row = {
  id: ID, title: 'Fix brakes', agent: 'claude', status: 'idle', path: '/home/dev/code/widget',
  repository: 'example-org/widget', branch: 'fix/brakes', pullRequest: { repository: 'example-org/widget', number: 7 },
  createdAt: '2026-03-01T10:00:00+00:00', updatedAt: '2026-03-01T11:00:00+00:00',
};

interface Seen { method?: string; url?: string; auth?: string; body: string }

let server: http.Server;
let config: AoeConfig;
let answer: { status: number; body: string; headers?: Record<string, string> };
let seen: Seen[];
let stored: string | null;
const store: AoeSessionStore = { read: () => stored, write: (value) => { stored = value; } };
const list = (...sessions: unknown[]): string => JSON.stringify({ version: 1, sessions });

beforeEach(async () => {
  seen = [];
  stored = null;
  answer = { status: 200, body: list(row) };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.writeHead(answer.status, answer.headers).end(answer.body);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  config = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN };
});

const stop = (): Promise<unknown> => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
afterEach(stop);

describe('discoverAoeSessions', () => {
  it('maps a session and sends the token', async () => {
    const { sessions, status } = await discoverAoeSessions(config, store);
    expect(seen).toEqual([{ method: 'GET', url: '/sessions', auth: `Bearer ${TOKEN}`, body: '' }]);
    expect(status).toEqual({ ok: true, count: 1 });
    expect(sessions[0]).toMatchObject({
      key: `aoe:${ID}`, provider: 'claude', origin: 'aoe', client: 'Agent of Empires · claude', title: 'Fix brakes',
      repoFullName: 'example-org/widget', branch: 'fix/brakes', activity: 'idle', steerable: true,
      linkedPr: { repoFullName: 'example-org/widget', number: 7 },
    });
  });

  it('keeps an http(s) session url and drops any other scheme', async () => {
    answer.body = list({ ...row, url: 'https://aoe.example.com/s/1' }, { ...row, id: 'abcdef0123456789', url: 'javascript:alert(1)' });
    const { sessions } = await discoverAoeSessions(config, store);
    expect(sessions[0].aoeUrl).toBe('https://aoe.example.com/s/1');
    expect(sessions[1].aoeUrl).toBeUndefined();
  });

  it.each([
    ['running', 'working', false], ['starting', 'working', false], ['waiting', 'waiting_for_user', false],
    ['stopped', 'idle', true], ['error', 'failed', false], ['something-new', 'unknown', false],
  ])('maps status %s to %s', async (status, activity, steerable) => {
    answer.body = list({ ...row, status });
    expect((await discoverAoeSessions(config, store)).sessions[0]).toMatchObject({ activity, steerable });
  });

  it('keeps a session without a repository, branch or known agent, and leaves out one being deleted', async () => {
    answer.body = list({ ...row, agent: 'codex', repository: null, branch: null, pullRequest: null }, { ...row, status: 'deleting' });
    const { sessions } = await discoverAoeSessions(config, store);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ provider: 'other', repoFullName: null, branch: null, linkedPr: null });
  });

  it('shows the last known sessions as offline when the machine does not answer', async () => {
    await discoverAoeSessions(config, store);
    await stop();
    const { sessions, status } = await discoverAoeSessions(config, store);
    expect(status).toEqual({ ok: true, offline: true, count: 1 });
    expect(sessions[0]).toMatchObject({ key: `aoe:${ID}`, offline: true, activity: 'unknown', steerable: false, branch: 'fix/brakes' });
  });

  it.each([
    [401, '{}', 'did not accept the token'],
    [503, '{"error":"aoe_unavailable"}', 'HTTP 503'],
    [200, '{"version":2}', 'cannot read'],
    [200, 'not json', 'cannot read'],
  ])('reports HTTP %s with body %s as an error and keeps the last known list', async (status, body, message) => {
    await discoverAoeSessions(config, store);
    const before = stored;
    answer = { status, body };
    const result = await discoverAoeSessions(config, store);
    expect(result.status).toMatchObject({ ok: false, count: 1, error: expect.stringContaining(message) });
    expect(result.sessions[0].offline).toBe(true);
    expect(stored).toBe(before);
  });

  it('does not follow a redirect with the token', async () => {
    answer = { status: 302, body: '', headers: { location: `${config.url}/elsewhere` } };
    expect((await discoverAoeSessions(config, store)).status.count).toBe(0);
    expect(seen.map((s) => s.url)).toEqual(['/sessions']);
  });
});

describe('usage of a session', () => {
  const usage = {
    totalTokens: 1_250_000, estimatedUsd: 1.85, models: ['claude-sonnet-5.5', 'claude-haiku-5.5'], updatedAt: '2026-03-01T11:00:00Z',
    days: [{ date: '2026-03-01', totalTokens: 1_250_000, estimatedUsd: 1.85 }],
  };
  const localUsage = {
    primaryModel: 'claude-sonnet-5.5', models: usage.models, totalTokens: 1_250_000, credits: null, estimatedUsd: 1.85, updatedAt: usage.updatedAt, days: usage.days,
  };

  it('reads it, and keeps it while the machine is off', async () => {
    answer.body = list({ ...row, usage });
    expect((await discoverAoeSessions(config, store)).sessions[0].localUsage).toEqual(localUsage);
    await stop();
    expect((await discoverAoeSessions(config, store)).sessions[0]).toMatchObject({ offline: true, localUsage });
  });

  it('keeps the tokens when there is no price', async () => {
    answer.body = list({ ...row, usage: { ...usage, estimatedUsd: null, models: [], days: [] } });
    expect((await discoverAoeSessions(config, store)).sessions[0].localUsage).toMatchObject({ totalTokens: 1_250_000, estimatedUsd: null, primaryModel: null });
  });

  it.each([
    ['missing', undefined], ['null', null], ['text', 'free'], ['empty', {}], ['nothing used yet', { ...usage, totalTokens: 0 }],
    ['a negative amount', { ...usage, estimatedUsd: -1 }], ['days that are not a list', { ...usage, days: 'today' }],
    ['a day without a date', { ...usage, days: [{ totalTokens: 1, estimatedUsd: 1 }] }],
  ])('lists the session without usage when it is %s', async (_what, value) => {
    answer.body = list({ ...row, usage: value });
    const { sessions, status } = await discoverAoeSessions(config, store);
    expect(status).toEqual({ ok: true, count: 1 });
    expect(sessions[0]).toMatchObject({ key: `aoe:${ID}`, localUsage: null });
  });
});

describe('sendAoeMessage', () => {
  it('posts the message to the session', async () => {
    answer.body = '{"sent":true}';
    expect(await sendAoeMessage(config, ID, ' Fix the checks. ')).toEqual({ ok: true });
    expect(seen[0]).toMatchObject({ method: 'POST', url: `/sessions/${ID}/message`, auth: `Bearer ${TOKEN}` });
    expect(JSON.parse(seen[0].body)).toEqual({ message: 'Fix the checks.' });
  });

  it.each([
    [409, 'busy', 'working'], [409, 'needs_answer', 'waiting for an answer'], [404, 'not_found', 'no longer exists'],
    [502, 'delivery_unknown', 'No confirmation'], [409, 'something_new', 'HTTP 409'],
  ])('explains HTTP %s %s', async (status, error, message) => {
    answer = { status, body: JSON.stringify({ error }) };
    expect(await sendAoeMessage(config, ID, 'hi')).toEqual({ ok: false, error: expect.stringContaining(message) });
  });

  it('sends nothing for an empty message or an id that is not one', async () => {
    expect((await sendAoeMessage(config, ID, '  ')).ok).toBe(false);
    expect((await sendAoeMessage(config, '../sessions', 'hi')).ok).toBe(false);
    expect(seen).toEqual([]);
  });

  it('says when the machine is not reachable', async () => {
    await stop();
    expect(await sendAoeMessage(config, ID, 'hi')).toEqual({ ok: false, error: expect.stringContaining('not reachable') });
  });
});
