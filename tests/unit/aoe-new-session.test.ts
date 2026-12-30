import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import { fetchAoeRepositories, startAoeSession, START_TIMEOUT_MS } from '../../src/services/aoe-new-session';
import type { AoeConfig } from '../../src/services/aoe-sessions';

const TOKEN = 'test-token';
const ID = '0123456789abcdef';
const ATTEMPT = '7b3f8f0e-6f0f-4c55-9a9e-0a2b6d1c3e4f';
const input = { repository: 'example-org/widget', prompt: 'Fix the brakes', title: 'Brakes', attemptId: ATTEMPT };

interface Seen { method?: string; url?: string; auth?: string; key?: string | string[]; body: string }

let server: http.Server;
let config: AoeConfig;
let answer: { status: number; body: string; headers?: Record<string, string> } | 'hang up';
let seen: Seen[];

beforeEach(async () => {
  seen = [];
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, key: req.headers['idempotency-key'], body });
      if (answer === 'hang up') req.socket.destroy();
      else res.writeHead(answer.status, answer.headers).end(answer.body);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  config = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN };
});

const stop = (): Promise<unknown> => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
afterEach(async () => {
  vi.restoreAllMocks();
  await stop();
});

describe('fetchAoeRepositories', () => {
  it('reads the names, with the token', async () => {
    answer = { status: 200, body: '{"repositories":[{"repository":"example-org/widget"},{"repository":"example-org/my.repo"}]}' };
    expect(await fetchAoeRepositories(config)).toEqual({ state: 'ok', repositories: ['example-org/widget', 'example-org/my.repo'] });
    expect(seen).toMatchObject([{ method: 'GET', url: '/repositories', auth: `Bearer ${TOKEN}` }]);
  });

  it.each([
    [404, '{"error":"not_found"}', { state: 'outdated' }],
    [401, '{"error":"unauthorized"}', { state: 'error', error: expect.stringContaining('token') }],
    [500, '{"error":"internal"}', { state: 'error', error: expect.stringContaining('HTTP 500') }],
    [200, 'not json', { state: 'error', error: expect.stringContaining('cannot read') }],
    [200, '{"repositories":[{"repository":"../etc"}]}', { state: 'error', error: expect.stringContaining('cannot read') }],
  ])('understands HTTP %s with %s', async (status, body, expected) => {
    answer = { status, body };
    expect(await fetchAoeRepositories(config)).toEqual(expected);
  });

  it('says so when the machine is off', async () => {
    await stop();
    expect(await fetchAoeRepositories(config)).toEqual({ state: 'offline' });
  });
});

describe('startAoeSession', () => {
  it('sends the prompt once with the key of the attempt, and gives back the link', async () => {
    answer = { status: 201, body: JSON.stringify({ id: ID, url: `http://localhost:18080/session/${ID}` }) };
    expect(await startAoeSession(config, input)).toEqual({ ok: true, id: ID, url: `http://localhost:18080/session/${ID}` });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/sessions', auth: `Bearer ${TOKEN}`, key: ATTEMPT });
    expect(JSON.parse(seen[0].body)).toEqual({ repository: 'example-org/widget', prompt: 'Fix the brakes', title: 'Brakes' });
  });

  it('leaves out an empty title', async () => {
    answer = { status: 201, body: JSON.stringify({ id: ID, url: null }) };
    await startAoeSession(config, { ...input, title: '' });
    expect(JSON.parse(seen[0].body)).not.toHaveProperty('title');
  });

  it.each(['javascript:alert(1)', 'file:///c:/x', 'nonsense', undefined])('drops the link %s, but the session did start', async (url) => {
    answer = { status: 201, body: JSON.stringify({ id: ID, url }) };
    expect(await startAoeSession(config, input)).toEqual({ ok: true, id: ID, url: null });
  });

  it.each([
    [404, 'unknown_repository', 'does not have this repository'],
    [400, 'prompt_empty', 'Enter a prompt'],
    [413, 'prompt_too_long', 'too long'],
    [429, 'too_many_sessions', 'maximum number'],
    [503, 'aoe_unavailable', 'not running'],
    [502, 'start_failed', 'hooks'],
    [401, 'unauthorized', 'token'],
    [400, 'invalid_json', 'could not read'],
    [404, 'not_found', 'too old'],
    [400, 'constructor', 'HTTP 400'],
  ])('explains HTTP %s %s, as certainly not started', async (status, error, message) => {
    answer = { status, body: JSON.stringify({ error }) };
    expect(await startAoeSession(config, input)).toEqual({ ok: false, error: expect.stringContaining(message) });
  });

  it.each([
    ['delivery_unknown', { status: 502, body: '{"error":"delivery_unknown"}' }],
    ['internal', { status: 500, body: '{"error":"internal"}' }],
    ['a proxy error', { status: 504, body: '<html>' }],
    ['an unreadable answer', { status: 201, body: 'not json' }],
    ['a lost connection', 'hang up' as const],
  ])('says that the session may exist after %s', async (_name, reply) => {
    answer = reply;
    expect(await startAoeSession(config, input)).toEqual({ ok: false, uncertain: true, error: expect.stringContaining('may have started') });
  });

  it('waits longer than the API does, and is not certain after that', async () => {
    expect(START_TIMEOUT_MS).toBeGreaterThanOrEqual(100_000);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('late', 'TimeoutError')));
    expect(await startAoeSession(config, input)).toMatchObject({ ok: false, uncertain: true });
    expect(timeout).toHaveBeenCalledWith(START_TIMEOUT_MS);
  });

  it('is certain that nothing started when it could not connect', async () => {
    await stop();
    expect(await startAoeSession(config, input)).toEqual({ ok: false, error: expect.stringContaining('not reachable') });
  });

  it('does not follow a redirect with the token and the prompt', async () => {
    answer = { status: 307, body: '', headers: { location: `${config.url}/elsewhere` } };
    expect(await startAoeSession(config, input)).toMatchObject({ ok: false });
    expect(seen.map((s) => s.url)).toEqual(['/sessions']);
  });
});
