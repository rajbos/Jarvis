import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAoeVmReader } from '../../src/services/aoe-vm';
import { AzureError, type AzureClient } from '../../src/services/azure';
import { logger } from '../../src/services/logger';
import { formatCost, isChanging, powerLabel } from '../../src/plugins/active-sessions/aoe-vm-format';

const GROUP = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example';
const VM = `${GROUP}/providers/Microsoft.Compute/virtualMachines/vm-example`;
const DISK = `${GROUP}/providers/Microsoft.Compute/disks/disk-example`;
const IP = `${GROUP}/providers/Microsoft.Network/publicIPAddresses/ip-example`;
const ARM = 'https://management.azure.com';
const HOUR = 60 * 60_000;
const NOW = Date.UTC(2030, 0, 16, 14, 32);

const COLUMNS = [{ name: 'Cost', type: 'Number' }, { name: 'UsageDate', type: 'Number' }, { name: 'ResourceId', type: 'String' }, { name: 'Currency', type: 'String' }];
const costs = (rows: unknown[][], nextLink: string | null = null) => ({ properties: { columns: COLUMNS, rows, nextLink } });

function setup(...answers: unknown[]) {
  let time = NOW;
  const request = vi.fn<AzureClient['request']>(async () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return { response: new Response(), body: answer };
  });
  return { request, reader: createAoeVmReader({ request }, () => time), pass: (ms: number) => { time += ms; } };
}

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined); });
afterEach(() => vi.restoreAllMocks());

describe('the power state', () => {
  it('comes from Azure, with a request that only reads', async () => {
    const { request, reader } = setup({ statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/deallocated' }] });
    expect(await reader.status(VM)).toEqual({ name: 'vm-example', power: 'deallocated', checkedAt: new Date(NOW).toISOString() });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]).toMatch(new RegExp(`^${ARM}${VM}/instanceView\\?`));
    expect(request.mock.calls[0][2].method ?? 'GET').toBe('GET');
  });

  it('is unknown when Azure does not name one, and has a message when it cannot be read', async () => {
    expect((await setup({ statuses: [] }).reader.status(VM)).power).toBe('unknown');
    const { reader } = setup(new AzureError('signed_out', 'Run az login'));
    expect(await reader.status(VM)).toMatchObject({ power: null, error: 'Run az login' });
  });
});

describe('the costs', () => {
  it('are asked per day and resource, for the last 7 days of the resource group', async () => {
    const { request, reader } = setup(costs([]));
    await reader.costs(VM);
    const [, url, options] = request.mock.calls[0];
    expect(url).toMatch(new RegExp(`^${ARM}${GROUP}/providers/Microsoft\\.CostManagement/query\\?api-version=`));
    expect(options).toMatchObject({
      method: 'POST',
      body: {
        timeframe: 'Custom', timePeriod: { from: '2030-01-10T00:00:00Z', to: '2030-01-16T23:59:59Z' },
        dataset: { granularity: 'Daily', grouping: [{ type: 'Dimension', name: 'ResourceId' }] },
      },
    });
  });

  it('are put in a table with a total per day', async () => {
    const { reader } = setup(costs([
      [1, 20300114, DISK, 'EUR'], [10, 20300114, VM, 'EUR'], [20, 20300115, VM.toUpperCase(), 'EUR'], [0.5, 20300115, IP, 'EUR'], [2, 20300115, '', 'EUR'],
    ]));
    const result = await reader.costs(VM);
    expect(result.fetchedAt).toBe(new Date(NOW).toISOString());
    expect(result.tables).toEqual([{
      currency: 'EUR',
      resources: [
        { kind: 'VM', name: 'vm-example', costs: [null, null, null, null, 10, 20, null] },
        { kind: 'Other', name: '', costs: [null, null, null, null, null, 2, null] },
        { kind: 'Disk', name: 'disk-example', costs: [null, null, null, null, 1, null, null] },
        { kind: 'Public IP', name: 'ip-example', costs: [null, null, null, null, null, 0.5, null] },
      ],
      totals: [null, null, null, null, 11, 22.5, null],
    }]);
  });

  it('mark the days that Azure may not have reported completely', async () => {
    const { days } = await setup(costs([])).reader.costs(VM);
    expect(days.map((d) => d.date)).toEqual(['2030-01-10', '2030-01-11', '2030-01-12', '2030-01-13', '2030-01-14', '2030-01-15', '2030-01-16']);
    // The 13th ended less than 72 hours ago.
    expect(days.filter((d) => d.incomplete).map((d) => d.date)).toEqual(['2030-01-13', '2030-01-14', '2030-01-15', '2030-01-16']);
  });

  it('do not depend on the order of the columns, and are not added up over currencies', async () => {
    const { reader } = setup({ properties: { columns: [COLUMNS[3], COLUMNS[2], COLUMNS[1], COLUMNS[0]], rows: [['EUR', VM, 20300115, 1], ['USD', DISK, 20300115, 2]] } });
    expect((await reader.costs(VM)).tables.map((t) => [t.currency, t.totals[5]])).toEqual([['EUR', 1], ['USD', 2]]);
  });

  it('include every page', async () => {
    const next = `${ARM}${GROUP}/providers/Microsoft.CostManagement/query?api-version=x&$skiptoken=1`;
    const { request, reader } = setup(costs([[1, 20300115, VM, 'EUR']], next), costs([[2, 20300115, VM, 'EUR']]));
    expect((await reader.costs(VM)).tables[0].totals[5]).toBe(3);
    expect(request.mock.calls[1][1]).toBe(next);
    // Never a total without the rest of the pages.
    expect(await setup(costs([[1, 20300115, VM, 'EUR']], next)).reader.costs(VM)).toMatchObject({ tables: [], error: expect.stringContaining('too many') });
  });

  it.each([['no rows', costs([])], ['an empty answer', null]])('are empty without an error when there is no data yet: %s', async (_name, answer) => {
    const result = await setup(answer).reader.costs(VM);
    expect(result).toMatchObject({ tables: [], fetchedAt: new Date(NOW).toISOString() });
    expect(result.error).toBeUndefined();
  });

  it.each([[{}], [{ properties: { columns: [], rows: [] } }], [costs([['1', 20300115, VM, 'EUR']])], [costs([[1, 'soon', VM, 'EUR']])]])('are refused in a form Jarvis does not know: %j', async (answer) => {
    expect(await setup(answer).reader.costs(VM)).toMatchObject({ tables: [], error: expect.stringContaining('cannot read') });
  });

  it('are kept for hours, and asked once by two callers', async () => {
    const { request, reader, pass } = setup(costs([[1, 20300115, VM, 'EUR']]));
    await Promise.all([reader.costs(VM), reader.costs(VM)]);
    pass(5 * HOUR);
    await reader.costs(VM);
    expect(request).toHaveBeenCalledTimes(1);
    pass(2 * HOUR);
    await reader.costs(VM);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('are asked again for another VM', async () => {
    const { request, reader } = setup(costs([[1, 20300115, VM, 'EUR']]));
    await reader.costs(VM);
    await reader.costs(VM.replace('rg-example', 'rg-other'));
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('wait as long as Azure says when it is throttled, and keep the older costs', async () => {
    const { request, reader, pass } = setup(costs([[1, 20300115, VM, 'EUR']]), new AzureError('throttled', 'limited', 30 * 60_000), costs([[2, 20300115, VM, 'EUR']]));
    const first = await reader.costs(VM);
    pass(7 * HOUR);
    const limited = await reader.costs(VM);
    expect(limited).toEqual({ ...first, error: 'limited', retryAt: new Date(NOW + 7.5 * HOUR).toISOString() });
    pass(29 * 60_000);
    await reader.costs(VM);
    expect(request).toHaveBeenCalledTimes(2);
    pass(60_000);
    const later = await reader.costs(VM);
    expect(later.error).toBeUndefined();
    expect(later.tables[0].totals[5]).toBe(2);
  });

  it('can be asked again soon after a sign-in problem, and nothing about Azure is logged but the kind', async () => {
    const { request, reader, pass } = setup(new AzureError('signed_out', `Run az login for ${VM}`));
    await reader.costs(VM);
    pass(61_000);
    await reader.costs(VM);
    expect(request).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.flat()).toEqual(['[AoeVm] reading the costs failed: signed_out', '[AoeVm] reading the costs failed: signed_out']);
  });
});

describe('the badge texts', () => {
  it('name every power state', () => {
    expect(['running', 'deallocated', 'stopped', 'starting', 'deallocating', 'unknown', 'constructor', null].map((p) => powerLabel(p).label))
      .toEqual(['VM running', 'VM off', 'VM stopped', 'VM starting', 'VM stopping', 'VM –', 'VM –', 'VM –']);
    expect(powerLabel('stopped').detail).toContain('still charges');
    expect([isChanging('starting'), isChanging('running'), isChanging(null)]).toEqual([true, false, false]);
  });

  it('tell nothing, zero and almost zero apart', () => {
    const point = (1.1).toLocaleString().charAt(1);
    expect([null, 0, 0.001, 0.005, 12.5].map(formatCost)).toEqual(['–', '0.00', '<0.01', '0.01', '12.50'].map((s) => s.replace('.', point)));
  });
});
