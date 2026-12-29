// ── Status and costs of the Agent of Empires VM ───────────────────────────────
// Read only: the power state and what the resource group of the VM cost per day.
// Both come from Azure, so they also work while the VM or the VPN is off.
//
// Microsoft advises against asking for costs often: the data changes every four
// hours at most and the API has a quota per tenant. Hence the cache.

import type { AoeVmCosts, AoeVmCostTable, AoeVmStatus } from '../plugins/types';
import { ARM, azure, AzureError, parseVmId, readPowerState, type AzureClient, type AzureErrorKind } from './azure';
import { logger } from './logger';

const COST_API_VERSION = '2026-06-01';
const DAY_MS = 24 * 60 * 60_000;
export const COST_DAYS = 7;
/** Azure can take this long to report what was used. */
const REPORT_DELAY_MS = 72 * 60 * 60_000;
const MINUTE_MS = 60_000;
const KEEP_MS = 6 * 60 * MINUTE_MS;
const KEEP_EMPTY_MS = 60 * MINUTE_MS;
const MAX_PAGES = 10;

/** How long to wait after a failure. Short when the user can solve it right away. */
const RETRY_MS: Record<AzureErrorKind, number> = {
  cli_missing: MINUTE_MS, signed_out: MINUTE_MS, offline: MINUTE_MS,
  forbidden: 10 * MINUTE_MS, not_found: 10 * MINUTE_MS, throttled: 10 * MINUTE_MS, other: 10 * MINUTE_MS,
};

const KIND_LABELS: Record<string, string> = {
  virtualmachines: 'VM',
  disks: 'Disk',
  snapshots: 'Snapshot',
  publicipaddresses: 'Public IP',
  networkinterfaces: 'Network interface',
  virtualnetworks: 'Virtual network',
  virtualnetworkgateways: 'VPN gateway',
  natgateways: 'NAT gateway',
  storageaccounts: 'Storage',
};

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function describeResource(id: string): { kind: string; name: string } {
  // …/providers/<namespace>/<type>/<name>, where <type>/<name> can repeat for a child resource.
  const parts = id.slice(id.toLowerCase().lastIndexOf('/providers/') + 1).split('/');
  if (parts.length < 4) return { kind: 'Other', name: id.split('/').pop() ?? '' };
  const type = parts[parts.length - 2];
  return { kind: KIND_LABELS[type.toLowerCase()] ?? type, name: parts[parts.length - 1] };
}

type Row = { cost: number; day: string; resourceId: string; currency: string };

function parseRows(body: unknown): { rows: Row[]; nextLink: string | null } {
  // Without costs Azure may answer 204, which has no body.
  if (body === null) return { rows: [], nextLink: null };
  const { columns, rows, nextLink } = (body as { properties?: { columns?: unknown; rows?: unknown; nextLink?: unknown } }).properties ?? {};
  const unreadable = () => new AzureError('other', 'Azure sent costs in a form that Jarvis cannot read.');
  if (!Array.isArray(columns) || !Array.isArray(rows)) throw unreadable();
  const names = columns.map((c: { name?: unknown } | null) => String(c?.name).toLowerCase());
  const [cost, day, resource, currency] = ['cost', 'usagedate', 'resourceid', 'currency'].map((name) => names.indexOf(name));
  if ([cost, day, resource, currency].includes(-1)) throw unreadable();
  return {
    rows: rows.map((row: unknown[]) => {
      const date = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(String(row[day]));
      const amount = row[cost];
      if (typeof amount !== 'number' || !date) throw unreadable();
      return { cost: amount, day: date.slice(1).join('-'), resourceId: String(row[resource] ?? ''), currency: String(row[currency] ?? '') };
    }),
    nextLink: typeof nextLink === 'string' && nextLink ? nextLink : null,
  };
}

/** One table per currency: amounts in different currencies cannot be added up. */
function buildTables(rows: Row[], days: string[]): AoeVmCostTable[] {
  const add = (list: Array<number | null>, index: number, cost: number) => { list[index] = (list[index] ?? 0) + cost; };
  const empty = (): Array<number | null> => days.map(() => null);
  const sum = (list: Array<number | null>) => list.reduce<number>((total, cost) => total + (cost ?? 0), 0);

  const tables = new Map<string, { table: AoeVmCostTable; byId: Map<string, AoeVmCostTable['resources'][number]> }>();
  for (const row of rows) {
    const index = days.indexOf(row.day);
    if (index === -1) continue;
    let entry = tables.get(row.currency);
    if (!entry) {
      entry = { table: { currency: row.currency, resources: [], totals: empty() }, byId: new Map() };
      tables.set(row.currency, entry);
    }
    // Azure does not always write the same ID with the same capitals.
    const key = row.resourceId.toLowerCase();
    let resource = entry.byId.get(key);
    if (!resource) {
      resource = { ...describeResource(row.resourceId), costs: empty() };
      entry.byId.set(key, resource);
      entry.table.resources.push(resource);
    }
    add(resource.costs, index, row.cost);
    add(entry.table.totals, index, row.cost);
  }
  return [...tables.values()].map(({ table }) => ({ ...table, resources: table.resources.sort((a, b) => sum(b.costs) - sum(a.costs)) }));
}

async function queryCosts(vm: string, client: AzureClient, now: number): Promise<Pick<AoeVmCosts, 'days' | 'tables'>> {
  const { subscription, resourceGroup } = parseVmId(vm)!;
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  const starts = Array.from({ length: COST_DAYS }, (_, i) => today - (COST_DAYS - 1 - i) * DAY_MS);
  const days = starts.map(isoDay);
  const query = {
    type: 'ActualCost',
    timeframe: 'Custom',
    timePeriod: { from: `${days[0]}T00:00:00Z`, to: `${days[days.length - 1]}T23:59:59Z` },
    dataset: {
      granularity: 'Daily',
      aggregation: { totalCost: { name: 'Cost', function: 'Sum' } },
      grouping: [{ type: 'Dimension', name: 'ResourceId' }],
    },
  };
  const rows: Row[] = [];
  let url: string | null = `${ARM}${resourceGroup}/providers/Microsoft.CostManagement/query?api-version=${COST_API_VERSION}`;
  for (let page = 0; url; page++) {
    // Leaving rows out would make the totals wrong.
    if (page === MAX_PAGES) throw new AzureError('other', 'This resource group has too many costs to show here.');
    const { body } = await client.request(subscription, url, {
      method: 'POST',
      body: query,
      forbidden: 'Your Azure account may not read these costs. It needs the Cost Management Reader role on the resource group of the VM.',
      notFound: 'Azure has no costs for this resource group. Check the resource ID of the VM.',
    });
    const answer = parseRows(body);
    rows.push(...answer.rows);
    url = answer.nextLink;
  }
  return {
    days: starts.map((start, i) => ({ date: days[i], incomplete: start + DAY_MS + REPORT_DELAY_MS > now })),
    tables: buildTables(rows, days),
  };
}

export interface AoeVmReader {
  status: (vm: string) => Promise<AoeVmStatus>;
  /** Cheap to call often: asks Azure only when the last answer is hours old. */
  costs: (vm: string) => Promise<AoeVmCosts>;
}

export function createAoeVmReader(client: AzureClient = azure, now: () => number = Date.now): AoeVmReader {
  let cache: { vm: string; costs: AoeVmCosts | null; askAgainAt: number; asking: Promise<AoeVmCosts> | null } | null = null;

  const describeError = (what: string, err: unknown): AzureError => {
    const error = err instanceof AzureError ? err : new AzureError('other', 'Jarvis could not read this from Azure.');
    logger.warn(`[AoeVm] reading the ${what} failed: ${error.kind}`);
    return error;
  };

  return {
    async status(vm) {
      const name = parseVmId(vm)!.name;
      try {
        const power = await readPowerState(vm, client, 'Your Azure account may not read this VM. It needs the Reader role on the VM.');
        return { name, power, checkedAt: new Date(now()).toISOString() };
      } catch (err) {
        return { name, power: null, error: describeError('power state', err).message, checkedAt: new Date(now()).toISOString() };
      }
    },

    costs(vm) {
      if (cache?.vm !== vm) cache = { vm, costs: null, askAgainAt: 0, asking: null };
      const entry = cache;
      if (entry.asking) return entry.asking;
      if (entry.costs && now() < entry.askAgainAt) return Promise.resolve(entry.costs);

      const ask = async (): Promise<AoeVmCosts> => {
        try {
          const result = await queryCosts(vm, client, now());
          entry.askAgainAt = now() + (result.tables.length > 0 ? KEEP_MS : KEEP_EMPTY_MS);
          entry.costs = { ...result, fetchedAt: new Date(now()).toISOString() };
        } catch (err) {
          const error = describeError('costs', err);
          entry.askAgainAt = now() + Math.max(error.retryAfterMs ?? RETRY_MS[error.kind], MINUTE_MS);
          // Older costs are still worth showing.
          const { days, tables, fetchedAt } = entry.costs ?? { days: [], tables: [], fetchedAt: null };
          entry.costs = { days, tables, fetchedAt, error: error.message, retryAt: new Date(entry.askAgainAt).toISOString() };
        }
        return entry.costs;
      };
      entry.asking = ask().finally(() => { entry.asking = null; });
      return entry.asking;
    },
  };
}
