import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGitHubApiStats, githubRequest, resetGitHubApiStats } from '../../src/services/github-api';
import { DEFAULT_TIMEOUT_MS, GitHubTimeoutError, githubFetch } from '../../src/services/github-fetch';

const URL_X = 'https://api.github.com/x';
const realFetch = globalThis.fetch;

/** A fetch that never answers; like the real one it rejects when its signal aborts. */
const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  });

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = realFetch;
});

describe('githubFetch timeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('throws GitHubTimeoutError after the default timeout, without retrying', async () => {
    const fn = vi.fn(hang);
    globalThis.fetch = fn as unknown as typeof fetch;
    let error: unknown;
    const p = githubFetch(URL_X, {}).catch((err: unknown) => { error = err; });
    await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS - 1);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(error).toBeInstanceOf(GitHubTimeoutError);
    expect(error).toMatchObject({ name: 'GitHubTimeoutError', url: URL_X, timeoutMs: DEFAULT_TIMEOUT_MS });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('honours timeoutMs and times out even if fetch ignores its signal', async () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const assertion = expect(githubFetch(URL_X, {}, { timeoutMs: 500 })).rejects.toBeInstanceOf(GitHubTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
  });

  it("rejects with the caller's reason when the caller aborts", async () => {
    globalThis.fetch = vi.fn(hang) as unknown as typeof fetch;
    const caller = new AbortController();
    const reason = new Error('window closed');
    const assertion = expect(githubFetch(URL_X, { signal: caller.signal })).rejects.toBe(reason);
    caller.abort(reason);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('still times out when the caller passes its own signal', async () => {
    globalThis.fetch = vi.fn(hang) as unknown as typeof fetch;
    const { signal } = new AbortController();
    const assertion = expect(githubFetch(URL_X, { signal }, { timeoutMs: 500 })).rejects.toBeInstanceOf(GitHubTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(signal.aborted).toBe(false);
  });

  it('does not send a request when the caller already aborted', async () => {
    const fn = vi.fn(hang);
    globalThis.fetch = fn as unknown as typeof fetch;
    await expect(githubFetch(URL_X, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fn).not.toHaveBeenCalled();
  });

  it('does not count the rate-limit wait and gives the retry a fresh timeout', async () => {
    const limited = () => new Response('{}', { status: 429, headers: { 'retry-after': '9' } });
    const slowOk = () => new Promise<Response>((resolve) => setTimeout(() => resolve(new Response('{}')), 900));
    const fn = vi.fn()
      .mockImplementationOnce(async () => limited())
      .mockImplementationOnce(slowOk);
    globalThis.fetch = fn as unknown as typeof fetch;
    // 10s rate-limit wait, then a 900ms answer: both fit a 1s per-attempt timeout.
    const p = githubFetch(URL_X, {}, { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(10_900);
    expect((await p).status).toBe(200);
    const signals = fn.mock.calls.map(([, init]) => (init as RequestInit).signal);
    expect(signals[0]).not.toBe(signals[1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a hung retry', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '0' } }))
      .mockImplementationOnce(hang);
    globalThis.fetch = fn as unknown as typeof fetch;
    const assertion = expect(githubFetch(URL_X, {}, { timeoutMs: 500 })).rejects.toBeInstanceOf(GitHubTimeoutError);
    await vi.advanceTimersByTimeAsync(1_500);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('leaves network errors untouched and no timer behind', async () => {
    const offline = new TypeError('fetch failed');
    globalThis.fetch = vi.fn(async () => { throw offline; }) as unknown as typeof fetch;
    await expect(githubFetch(URL_X, {})).rejects.toBe(offline);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is recorded by githubRequest as a failed call (status 0)', async () => {
    resetGitHubApiStats();
    globalThis.fetch = vi.fn(hang) as unknown as typeof fetch;
    const assertion = expect(githubRequest(URL_X, {}, { purpose: 'test', timeoutMs: 500 })).rejects.toBeInstanceOf(GitHubTimeoutError);
    await vi.advanceTimersByTimeAsync(500);
    await assertion;
    expect(getGitHubApiStats().recent[0]).toMatchObject({ status: 0, purpose: 'test', durationMs: 500 });
  });
});

describe('githubFetch body timeout (real connection)', () => {
  let server: Server;

  async function serve(handler: RequestListener): Promise<string> {
    server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('times out when the body stalls after the headers arrived', async () => {
    const url = await serve((_req, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"partial":');
    });
    await expect(githubFetch(url, {}, { timeoutMs: 300 })).rejects.toBeInstanceOf(GitHubTimeoutError);
  });

  it('aborts a stalled body when the caller aborts', async () => {
    const caller = new AbortController();
    const reason = new Error('cancelled');
    const url = await serve((_req, response) => {
      response.writeHead(200);
      response.write('partial');
      setTimeout(() => caller.abort(reason), 50);
    });
    await expect(githubFetch(url, { signal: caller.signal })).rejects.toBe(reason);
  });

  it('leaves a large body readable', async () => {
    const body = 'x'.repeat(5_000_000);
    const url = await serve((_req, response) => response.end(body));
    const response = await githubFetch(url, {}, { timeoutMs: 5_000 });
    expect((await response.clone().text()).length).toBe(body.length);
    expect((await response.text()).length).toBe(body.length);
  });

  it('passes empty responses through', async () => {
    const url = await serve((_req, response) => response.writeHead(204).end());
    expect((await githubFetch(url, {})).status).toBe(204);
  });
});
