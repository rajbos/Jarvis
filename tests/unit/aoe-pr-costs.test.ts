/// <reference path="../../src/types/sql.js.d.ts" />
import { beforeEach, describe, expect, it } from 'vitest';
import initSqlJs, { type Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';
import { attachPrCosts, needsVmCosts, readPrCosts, recordSessionUsage, recordVmCosts } from '../../src/services/aoe-pr-costs';
import type { ActiveSessionEntry, AoePrCost, AoeVmCosts } from '../../src/plugins/types';
import { formatPrCost } from '../../src/plugins/active-sessions/cost-format';

const REPO = 'example-org/widget';
type Day = [date: string, totalTokens: number, estimatedUsd: number | null];

function entry(sessionId: string, pr: number | null, ...days: Day[]): ActiveSessionEntry {
  return {
    session: {
      key: `aoe:${sessionId}`, provider: 'claude', origin: 'aoe', client: 'Agent of Empires', sessionId, title: null, cwd: null,
      repoFullName: REPO, branch: null, activity: 'idle', startedAt: null, updatedAt: null,
      linkedPr: pr === null ? null : { repoFullName: REPO, number: pr },
      localUsage: {
        primaryModel: null, models: [], totalTokens: 1, credits: null, estimatedUsd: null,
        days: days.map(([date, totalTokens, estimatedUsd]) => ({ date, totalTokens, estimatedUsd })),
      },
    },
    agent: { light: 'green', label: '', detail: '', blocking: false },
    pr: null, verdict: 'no_pr', verdictLabel: '',
  };
}

const vmCosts = (date: string, amounts: Record<string, number | null>, incomplete = false, fetchedAt = '2026-03-08T12:00:00.000Z'): AoeVmCosts => ({
  days: [{ date, incomplete }], fetchedAt,
  tables: Object.entries(amounts).map(([currency, amount]) => ({ currency, resources: [], totals: [amount] })),
});

let db: SqlJsDatabase;
const cost = (pr: number, vmSetUp = true): AoePrCost | undefined => readPrCosts(db, vmSetUp).get(`${REPO}#${pr}`);

beforeEach(async () => {
  const SQL = await initSqlJs();
  db = new SQL.Database();
  db.run(getSchema());
});

describe('token cost per PR', () => {
  it('adds up all sessions of the PR, also when they are gone', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1]), entry('b', 7, ['2026-03-01', 50, 0.5], ['2026-03-02', 10, 0.1])]);
    recordSessionUsage(db, [entry('c', 8, ['2026-03-02', 10, 5])]);
    expect(cost(7)).toMatchObject({
      sessionCount: 2,
      days: [{ date: '2026-03-02', totalTokens: 10, estimatedUsd: 0.1 }, { date: '2026-03-01', totalTokens: 150, estimatedUsd: 1.5 }],
    });
    expect(cost(8)?.sessionCount).toBe(1);
  });

  it('replaces a day that is reported again', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1])]);
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 200, 2])]);
    expect(cost(7)?.days).toMatchObject([{ totalTokens: 200, estimatedUsd: 2 }]);
  });

  it('gives days without a PR to the first PR, and leaves them there when the session moves on', () => {
    recordSessionUsage(db, [entry('a', null, ['2026-03-01', 100, 1])]);
    expect(readPrCosts(db, true).size).toBe(0);
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1])]);
    recordSessionUsage(db, [entry('a', 8, ['2026-03-01', 100, 1], ['2026-03-02', 10, 0.1])]);
    expect(cost(7)?.days.map((d) => d.date)).toEqual(['2026-03-01']);
    expect(cost(8)?.days.map((d) => d.date)).toEqual(['2026-03-02']);
  });

  it('keeps the PR when a later sweep does not know it', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1])]);
    recordSessionUsage(db, [entry('a', null, ['2026-03-01', 150, 1.5])]);
    expect(cost(7)?.days).toMatchObject([{ totalTokens: 150 }]);
  });

  it('counts tokens without a price separately', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1]), entry('b', 7, ['2026-03-01', 40, null])]);
    expect(cost(7)?.days[0]).toMatchObject({ totalTokens: 140, estimatedUsd: 1, unpricedTokens: 40 });
  });
});

describe('VM share per PR', () => {
  const share = (pr: number) => cost(pr)?.days[0].vm?.map((v) => [v.currency, Number(v.amount.toFixed(4))]);

  it('divides a day by estimated token cost, over sessions without a PR too', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 3]), entry('b', 8, ['2026-03-01', 999, 1]), entry('c', null, ['2026-03-01', 5, 4])]);
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: 8 }));
    expect(share(7)).toEqual([['EUR', 3]]);
    expect(share(8)).toEqual([['EUR', 1]]);
  });

  it('keeps currencies apart', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1]), entry('b', 7, ['2026-03-01', 1, 1])]);
    recordVmCosts(db, vmCosts('2026-03-01', { USD: 2, EUR: 8 }));
    expect(share(7)).toEqual([['EUR', 8], ['USD', 2]]);
  });

  it('counts tokens without a price at the average price, and only tokens when nothing has a price', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 100, 1], ['2026-03-02', 10, null]), entry('b', 8, ['2026-03-01', 300, null], ['2026-03-02', 30, null])]);
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: 4 }));
    recordVmCosts(db, vmCosts('2026-03-02', { EUR: 8 }));
    expect(cost(7)?.days.map((d) => d.vm?.[0].amount)).toEqual([2, 1]);
    expect(cost(8)?.days.map((d) => d.vm?.[0].amount)).toEqual([6, 3]);
  });

  it('gives the costs of a day without usage to nobody', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1], ['2026-03-02', 0, 0])]);
    recordVmCosts(db, vmCosts('2026-03-02', { EUR: 8 }));
    expect(cost(7)?.days).toMatchObject([{ date: '2026-03-01', vm: [] }]);
  });

  it('tells a gap from having no VM', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1])]);
    expect(cost(7, true)?.days[0].vm).toEqual([]);
    expect(cost(7, false)?.days[0].vm).toBeNull();
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: null }));
    expect(cost(7, true)?.days[0].vm).toEqual([]);
  });

  it('replaces an amount until Azure can no longer change it', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1])]);
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: 1 }, true));
    expect(cost(7)?.days[0].vmIncomplete).toBe(true);
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: 2 }));
    recordVmCosts(db, vmCosts('2026-03-01', { EUR: 9 }));
    expect(share(7)).toEqual([['EUR', 2]]);
    expect(cost(7)?.days[0].vmIncomplete).toBe(false);
  });
});

describe('needsVmCosts', () => {
  const now = Date.parse('2026-03-08T18:30:00Z');

  it('is only true for a recent day with usage whose costs are not final', () => {
    expect(needsVmCosts(db, now)).toBe(false);
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1])]);
    expect(needsVmCosts(db, now)).toBe(false);
    recordSessionUsage(db, [entry('a', 7, ['2026-03-02', 1, 1])]);
    expect(needsVmCosts(db, now)).toBe(true);
    recordVmCosts(db, vmCosts('2026-03-02', { EUR: 1 }, true));
    expect(needsVmCosts(db, now)).toBe(true);
    recordVmCosts(db, vmCosts('2026-03-02', { EUR: 1 }));
    expect(needsVmCosts(db, now)).toBe(false);
  });

  it('waits 6 hours after the last answer', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-08', 1, 1])]);
    recordVmCosts(db, vmCosts('2026-03-08', { EUR: 1 }, true));
    expect(needsVmCosts(db, Date.parse('2026-03-08T17:59:00Z'))).toBe(false);
    expect(needsVmCosts(db, now)).toBe(true);
  });
});

describe('attachPrCosts', () => {
  it('matches the PR whatever its capitals, and skips other rows', () => {
    recordSessionUsage(db, [entry('a', 7, ['2026-03-01', 1, 1])]);
    const pr = { repoFullName: 'Example-Org/Widget', prNumber: 7 } as ActiveSessionEntry['pr'];
    const aoe = { ...entry('a', 7), pr };
    const local = { ...entry('b', 7), pr };
    local.session.origin = 'local';
    attachPrCosts(db, [aoe, local], false);
    expect(aoe.prCost?.sessionCount).toBe(1);
    expect(local.prCost).toBeUndefined();
  });
});

describe('formatPrCost', () => {
  const day = (over: Partial<AoePrCost['days'][number]> = {}): AoePrCost['days'][number] => ({
    date: '2026-03-01', totalTokens: 1000, estimatedUsd: 2, unpricedTokens: 0, vm: [{ currency: 'EUR', amount: 1 }], vmIncomplete: false, ...over,
  });
  const label = (...days: AoePrCost['days']) => formatPrCost({ sessionCount: 1, days })?.label;

  it('marks only amounts that are not final or not complete', () => {
    expect(label()).toBeUndefined();
    expect(label(day())).toBe('PR ~$2.00 + EUR 1.00 VM');
    expect(label(day({ vmIncomplete: true }))).toBe('PR ~$2.00 + EUR 1.00* VM');
    expect(label(day(), day({ vm: [] }))).toBe('PR ~$4.00 + EUR 1.00* VM');
    expect(label(day({ vm: [] }))).toBe('PR ~$2.00 + VM ?');
    expect(label(day({ vm: null }))).toBe('PR ~$2.00');
    expect(label(day({ unpricedTokens: 400 }))).toBe('PR ~$2.00* + EUR 1.00 VM');
    expect(label(day({ estimatedUsd: null, unpricedTokens: 1000 }))).toBe('PR 1k tokens + EUR 1.00 VM');
    expect(label(day({ vm: [{ currency: 'EUR', amount: 1 }, { currency: 'USD', amount: 3 }] }))).toBe('PR ~$2.00 + EUR 1.00 + USD 3.00 VM');
  });

  it('puts days beyond the tenth on one line', () => {
    const { title } = formatPrCost({ sessionCount: 1, days: Array.from({ length: 13 }, () => day()) })!;
    expect(title).toContain('3 earlier days: ~$6.00 · VM EUR 3.00');
    expect(title.match(/~\$2\.00/g)).toHaveLength(10);
  });
});
