import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARM, createAzureClient, type AzureDeps, type AzureError } from '../../src/services/azure';
import { logger } from '../../src/services/logger';
import type { ProcessResult } from '../../src/services/process-launch';

const SUBSCRIPTION = '00000000-0000-0000-0000-000000000000';
const URL_A = `${ARM}/subscriptions/${SUBSCRIPTION}/a`;
const HOUR = 60 * 60_000;
const options = { forbidden: 'no role' };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

function setup(answers: Response[] = [json({})]) {
  let time = 1_900_000_000_000;
  let issued = 0;
  const deps = {
    // Every run gives a new token that is valid for an hour.
    runAz: vi.fn<AzureDeps['runAz']>(async (): Promise<ProcessResult | null> =>
      ({ code: 0, stdout: JSON.stringify({ accessToken: `secret-${++issued}`, expires_on: (time + HOUR) / 1000 }), stderr: '' })),
    fetch: vi.fn<typeof fetch>(async () => (answers.length > 1 ? answers.shift()! : answers[0]).clone()),
    now: () => time,
  } satisfies AzureDeps;
  const client = createAzureClient(deps);
  return {
    deps,
    get: (url = URL_A) => client.request(SUBSCRIPTION, url, options),
    fail: () => client.request(SUBSCRIPTION, URL_A, options).then(() => { throw new Error('should fail'); }, (e: AzureError) => e),
    pass: (ms: number) => { time += ms; },
    sentTokens: () => deps.fetch.mock.calls.map(([, init]) => (init!.headers as Record<string, string>).Authorization),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('the Azure token', () => {
  it('is reused until shortly before it expires', async () => {
    const { deps, get, pass, sentTokens } = setup();
    await get();
    pass(54 * 60_000);
    await get();
    expect(deps.runAz).toHaveBeenCalledTimes(1);
    pass(2 * 60_000);
    await get();
    expect(sentTokens()).toEqual(['Bearer secret-1', 'Bearer secret-1', 'Bearer secret-2']);
  });

  it('is asked for once by callers at the same moment', async () => {
    const { deps, get } = setup();
    await Promise.all([get(), get()]);
    expect(deps.runAz).toHaveBeenCalledTimes(1);
  });

  it('is not kept when the Azure CLI does not say when it ends', async () => {
    const { deps, get } = setup();
    deps.runAz.mockResolvedValue({ code: 0, stdout: '{"accessToken":"secret"}', stderr: '' });
    await get();
    await get();
    expect(deps.runAz).toHaveBeenCalledTimes(2);
  });

  it('is replaced once when Azure no longer accepts it', async () => {
    const { get, sentTokens } = setup([json({}, 401), json({ fine: true })]);
    expect((await get()).body).toEqual({ fine: true });
    expect(sentTokens()).toEqual(['Bearer secret-1', 'Bearer secret-2']);

    const refused = setup([json({}, 401)]);
    expect(await refused.fail()).toMatchObject({ kind: 'signed_out' });
    expect(refused.deps.fetch).toHaveBeenCalledTimes(2);
  });

  it('is asked for again after a refusal, because the user may have signed in with another account', async () => {
    const { deps, get, fail } = setup([json({}, 403), json({})]);
    await fail();
    await get();
    expect(deps.runAz).toHaveBeenCalledTimes(2);
  });

  it('never leaves Azure', async () => {
    const { deps, get } = setup();
    for (const url of ['https://example.org/x', 'http://management.azure.com/x', 'https://management.azure.com.example.org/x']) {
      await expect(get(url)).rejects.toThrow('only sends');
    }
    expect(deps.runAz).not.toHaveBeenCalled();
    await get();
    expect(deps.fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });
});

describe('Azure errors', () => {
  it.each<[string, Response, Partial<AzureError>]>([
    ['no role', json({}, 403), { kind: 'forbidden', message: 'no role' }],
    ['no role, as Cost Management says it', json({ error: { code: 'RBACAccessDenied' } }, 401), { kind: 'forbidden', message: 'no role' }],
    ['throttled', json({}, 429, { 'retry-after': '5', 'x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after': '40' }), { kind: 'throttled', retryAfterMs: 40_000 }],
    ['throttled without a time', json({}, 429), { kind: 'throttled', retryAfterMs: undefined }],
    ['anything else', json({ error: { code: 'Oops', message: 'x\ny' } }, 500), { kind: 'other', message: 'Azure answered HTTP 500 (Oops): x' }],
  ])('%s', async (_name, answer, expected) => {
    const { fail } = setup([answer]);
    expect(await fail()).toMatchObject(expected);
  });

  it.each<[string, ProcessResult | null, string]>([
    ['cli_missing', null, 'not installed'],
    ['signed_out', { code: 1, stdout: '', stderr: "ERROR: Please run 'az login' to setup account." }, 'az login'],
    ['offline', { code: 1, stdout: '', stderr: 'Max retries exceeded with url' }, 'online'],
  ])('%s, when the Azure CLI gives no token', async (kind, result, message) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const { deps, fail } = setup();
    deps.runAz.mockResolvedValue(result);
    const error = await fail();
    expect(error.kind).toBe(kind);
    expect(error.message).toContain(message);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SUBSCRIPTION);
  });

  it('never have the token in the message or the log', async () => {
    const log = (['warn', 'error', 'info', 'debug'] as const).map((level) => vi.spyOn(logger, level).mockImplementation(() => undefined));
    const { deps, fail } = setup();
    deps.runAz.mockResolvedValue({ code: 0, stdout: '{"accessToken":"secret', stderr: 'secret' });
    expect((await fail()).message).not.toContain('secret');
    deps.runAz.mockResolvedValue({ code: 0, stdout: '{"accessToken":"secret"}', stderr: '' });
    deps.fetch.mockRejectedValue(new Error('failed with secret'));
    expect((await fail()).message).not.toContain('secret');
    expect(JSON.stringify(log.map((spy) => spy.mock.calls))).not.toContain('secret');
  });
});
