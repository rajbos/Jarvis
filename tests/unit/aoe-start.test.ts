import { describe, expect, it, vi } from 'vitest';
import { parseStartTarget, startAoeMachine, type AoeStartDeps } from '../../src/services/aoe-start';
import { createAzureClient, type AzureDeps } from '../../src/services/azure';
import type { ProcessResult } from '../../src/services/process-launch';
import type { AoeConnection } from '../../src/plugins/types';

const SUBSCRIPTION = '00000000-0000-0000-0000-000000000000';
const VM = `/subscriptions/${SUBSCRIPTION}/resourceGroups/rg-example/providers/Microsoft.Compute/virtualMachines/vm-example`;
const ARM = 'https://management.azure.com';
const OPERATION = `${ARM}/subscriptions/${SUBSCRIPTION}/operations/1`;
const TOKEN = 'azure-secret';
const config = { url: 'http://10.0.0.4:8090', token: 'aoe-secret' };

const done = (code: number | null, stdout = ''): ProcessResult => ({ code, stdout, stderr: '' });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
const power = (state: string) => json({ statuses: [{ code: 'ProvisioningState/succeeded' }, { code: `PowerState/${state}` }] });
const accepted = (operation = OPERATION) => new Response(null, { status: 202, headers: { 'Azure-AsyncOperation': operation } });

/** `answers` are Azure's replies in order; the last API check repeats. */
function setup(answers: Array<Response | Error> = [], checks: AoeConnection['state'][] = ['offline', 'connected']) {
  let time = 0;
  const steps: string[] = [];
  const requests: string[] = [];
  const azureDeps = {
    runAz: vi.fn<AzureDeps['runAz']>(async () => done(0, JSON.stringify({ accessToken: TOKEN }))),
    fetch: vi.fn<typeof fetch>(async (url, init) => {
      requests.push(`${init?.method} ${String(url).replace(ARM, '').replace(VM, '')}`);
      const answer = answers.length > 1 ? answers.shift()! : answers[0];
      if (answer instanceof Error) throw answer;
      return answer.clone();
    }),
    now: () => time,
  } satisfies AzureDeps;
  const deps = {
    ...azureDeps,
    azure: createAzureClient(azureDeps),
    runRasdial: vi.fn<AoeStartDeps['runRasdial']>(async () => done(0)),
    check: vi.fn(async (): Promise<AoeConnection> => ({ state: checks.length > 1 ? checks.shift()! : checks[0] })),
    sleep: vi.fn(async (ms: number) => { time += ms; }),
  } satisfies AoeStartDeps;
  const start = (target: { vm?: string; vpn?: string }) =>
    startAoeMachine(config, { vm: target.vm ?? null, vpn: target.vpn ?? null }, (step) => steps.push(step), deps);
  return { deps, steps, requests, start };
}

describe('parseStartTarget', () => {
  it('trims, and is null when there is nothing to start', () => {
    expect(parseStartTarget(undefined, ' ')).toBeNull();
    expect(parseStartTarget(` ${VM} `, '')).toEqual({ vm: VM, vpn: null });
    expect(parseStartTarget('', ' Work VPN ')).toEqual({ vm: null, vpn: 'Work VPN' });
  });

  it.each([
    'vm-example', `${VM}/start`, `${VM}?x=1`, `https://example.org${VM}`, VM.replace('rg-example', '..'), VM.replace('vm-example', '..'),
    VM.replace(SUBSCRIPTION, '& calc'), VM.replace('Microsoft.Compute', 'Microsoft.Other'),
  ])('refuses the VM %j', (vm) => {
    expect(() => parseStartTarget(vm, '')).toThrow('resource ID');
  });

  it.each(['/disconnect', '-x', 'a"b', 'a\nb', 'x'.repeat(256)])('refuses the VPN name %j', (vpn) => {
    expect(() => parseStartTarget('', vpn)).toThrow('VPN');
  });
});

describe('startAoeMachine', () => {
  it('does nothing when the API already answers', async () => {
    const { deps, steps, start } = setup([], ['token_refused']);
    expect(await start({ vm: VM, vpn: 'v' })).toEqual({ state: 'token_refused' });
    expect(steps).toEqual([]);
    expect(deps.runAz).not.toHaveBeenCalled();
    expect(deps.runRasdial).not.toHaveBeenCalled();
  });

  it('starts the VM, connects the VPN and waits for the API', async () => {
    const { deps, steps, requests, start } = setup(
      [power('deallocated'), accepted(), json({ status: 'InProgress' }), json({ status: 'Succeeded' })], ['offline', 'offline', 'connected']);
    expect(await start({ vm: VM, vpn: 'Work VPN' })).toEqual({ state: 'connected' });
    expect(steps).toEqual(['vm', 'vpn', 'api']);
    expect(requests).toEqual([
      expect.stringMatching(/^GET \/instanceView\?/), expect.stringMatching(/^POST \/start\?/),
      `GET /subscriptions/${SUBSCRIPTION}/operations/1`, `GET /subscriptions/${SUBSCRIPTION}/operations/1`,
    ]);
    expect(deps.runAz.mock.calls[0][0]).toEqual(expect.arrayContaining(['get-access-token', '--subscription', SUBSCRIPTION]));
    expect(deps.fetch.mock.calls[0][1]).toMatchObject({ headers: { Authorization: `Bearer ${TOKEN}` }, redirect: 'error' });
    expect(deps.runRasdial).toHaveBeenCalledWith(['Work VPN']);
  });

  it('does not start a VM that is running', async () => {
    const { requests, start } = setup([power('running')]);
    await start({ vm: VM });
    expect(requests).toHaveLength(1);
  });

  it('tries again while the VM is still being turned off', async () => {
    const { requests, start } = setup([power('deallocating'), json({ error: { code: 'Conflict' } }, 409), accepted(), json({ status: 'Succeeded' })]);
    await start({ vm: VM });
    expect(requests.filter((r) => r.startsWith('POST'))).toHaveLength(2);
  });

  it('never sends the token to the address of an operation outside Azure', async () => {
    const { deps, start } = setup([power('deallocated'), accepted('https://example.org/steal'), power('starting'), power('running')]);
    await start({ vm: VM });
    for (const [url] of deps.fetch.mock.calls) expect(new URL(String(url)).origin).toBe(ARM);
  });

  it.each<[string, Array<Response | Error>, string]>([
    ['Azure has no capacity', [power('deallocated'), accepted(), json({ status: 'Failed', error: { code: 'AllocationFailed', message: 'No room.\nDetails' } })], '(AllocationFailed): No room.'],
    ['the account may not start it', [json({}, 403)], 'may not start'],
    ['the VM does not exist', [json({}, 404)], 'does not know this VM'],
    ['Azure has a problem', [json({ error: { code: 'Oops', message: 'x' } }, 500)], 'HTTP 500 (Oops): x'],
    ['there is no network', [new Error(`fetch failed ${TOKEN}`)], 'online'],
    ['the start never finishes', [power('deallocated'), accepted(), json({ status: 'InProgress' })], 'in time'],
    ['the VM stays busy', [power('deallocating'), json({ error: { message: 'busy' } }, 409)], 'refused to start the VM: busy'],
  ])('stops with a clear message when %s', async (_name, answers, message) => {
    const { deps, start } = setup(answers);
    const error = await start({ vm: VM, vpn: 'v' }).then(() => null, (e: Error) => e);
    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain(TOKEN);
    expect(deps.runRasdial).not.toHaveBeenCalled();
  });

  it.each<[string, ProcessResult | null, string]>([
    ['is not installed', null, 'not installed'],
    ['is not signed in', done(1), 'az login'],
    ['prints something else', done(0, `{"accessToken": "${TOKEN}`), 'az login'],
  ])('says so when the Azure CLI %s', async (_name, result, message) => {
    const { deps, start } = setup();
    deps.runAz.mockResolvedValue(result);
    const error = await start({ vm: VM }).then(() => null, (e: Error) => e);
    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain(TOKEN);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('dials again when the VPN is not ready yet, but not for ever', async () => {
    const { deps, steps, start } = setup();
    deps.runRasdial.mockResolvedValueOnce(done(809)).mockResolvedValueOnce(done(0));
    await start({ vpn: 'v' });
    expect(deps.runRasdial).toHaveBeenCalledTimes(2);
    expect(steps).toEqual(['vpn', 'api']);
    expect(deps.runAz).not.toHaveBeenCalled();

    const failing = setup();
    failing.deps.runRasdial.mockResolvedValue(done(809));
    await expect(failing.start({ vpn: 'v' })).rejects.toThrow('error 809');
    expect(failing.deps.runRasdial).toHaveBeenCalledTimes(6);
  });

  it.each([[623, 'no VPN connection named "v"'], [798, 'no certificate']])('does not repeat rasdial error %i', async (code, message) => {
    const { deps, start } = setup();
    deps.runRasdial.mockResolvedValue(done(code));
    await expect(start({ vpn: 'v' })).rejects.toThrow(message);
    expect(deps.runRasdial).toHaveBeenCalledTimes(1);
  });

  it('gives up when the API stays silent', async () => {
    await expect(setup([], ['offline']).start({ vpn: 'v' })).rejects.toThrow('does not answer');
  });
});
