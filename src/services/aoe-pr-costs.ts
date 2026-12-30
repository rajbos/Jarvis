// ── What a pull request cost in Agent of Empires ──────────────────────────────
// Adds up the token estimates of every session that worked on a PR, plus a share
// of what the VM cost on those days. Sessions disappear when they are deleted and
// Jarvis only asks Azure for the last 7 days, so both are kept per UTC day in the
// database.
//
// The token cost is an estimate in USD, the VM cost is what Azure reports in its
// own currency. They are never added up.

import type { Database as SqlJsDatabase } from 'sql.js';
import type { ActiveSessionEntry, AoePrCost, AoePrCostDay, AoeVmCosts } from '../plugins/types';
import { COST_DAYS } from './aoe-vm';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Azure has new costs every four hours at most; the same wait as the cache in aoe-vm.ts, but it survives a restart. */
const ASK_AGAIN_MS = 6 * HOUR_MS;

interface PrRef { repoFullName: string; number: number }

const keyOf = (pr: PrRef): string => `${pr.repoFullName.toLowerCase()}#${pr.number}`;

function linkedPr({ pr, session }: ActiveSessionEntry): PrRef | null {
  return pr ? { repoFullName: pr.repoFullName, number: pr.prNumber } : session.linkedPr ?? null;
}

/**
 * Stores the daily usage of the listed sessions. A day belongs to the PR the session was linked to
 * when it was last used that day: a session that moves on to another PR leaves its earlier days behind.
 * Days without a PR go to the first one that follows.
 */
export function recordSessionUsage(db: SqlJsDatabase, entries: ActiveSessionEntry[]): void {
  for (const entry of entries) {
    const days = entry.session.origin === 'aoe' ? entry.session.localUsage?.days : undefined;
    if (!days?.length) continue;
    const { sessionId } = entry.session;
    const pr = linkedPr(entry);
    const repo = pr?.repoFullName.toLowerCase() ?? null;
    const number = pr?.number ?? null;
    for (const day of days) {
      db.run(
        `INSERT INTO aoe_session_usage (session_id, date, total_tokens, estimated_usd, repo_full_name, pr_number)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, date) DO UPDATE SET
           repo_full_name = CASE WHEN excluded.pr_number IS NOT NULL AND total_tokens <> excluded.total_tokens
                                 THEN excluded.repo_full_name ELSE repo_full_name END,
           pr_number      = CASE WHEN excluded.pr_number IS NOT NULL AND total_tokens <> excluded.total_tokens
                                 THEN excluded.pr_number ELSE pr_number END,
           total_tokens   = excluded.total_tokens,
           estimated_usd  = excluded.estimated_usd`,
        [sessionId, day.date, day.totalTokens, day.estimatedUsd, repo, number],
      );
    }
    if (pr) {
      db.run('UPDATE aoe_session_usage SET repo_full_name = ?, pr_number = ? WHERE session_id = ? AND pr_number IS NULL', [repo, number, sessionId]);
    }
  }
}

/** Stores the daily totals. An amount that Azure can no longer change is left alone. */
export function recordVmCosts(db: SqlJsDatabase, costs: AoeVmCosts): void {
  if (!costs.fetchedAt) return;
  for (const { currency, totals } of costs.tables) {
    for (const [i, amount] of totals.entries()) {
      if (amount === null) continue;
      const { date, incomplete } = costs.days[i];
      db.run(
        `INSERT INTO aoe_vm_costs (date, currency, amount, incomplete, fetched_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(date, currency) DO UPDATE SET
           amount = excluded.amount, incomplete = excluded.incomplete, fetched_at = excluded.fetched_at
         WHERE incomplete = 1`,
        [date, currency, amount, incomplete ? 1 : 0, costs.fetchedAt],
      );
    }
  }
}

/** Whether asking Azure can tell something new about a day on which a session was used. */
export function needsVmCosts(db: SqlJsDatabase, now: number = Date.now()): boolean {
  const lastRead = db.exec('SELECT MAX(fetched_at) FROM aoe_vm_costs')[0]?.values[0]?.[0] as string | null | undefined;
  if (lastRead && now - Date.parse(lastRead) < ASK_AGAIN_MS) return false;
  const firstDay = new Date(now - (COST_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  const open = db.exec(
    `SELECT 1 FROM aoe_session_usage
     WHERE date >= ? AND total_tokens > 0 AND date NOT IN (SELECT date FROM aoe_vm_costs WHERE incomplete = 0) LIMIT 1`,
    [firstDay],
  );
  return open.length > 0;
}

interface UsageRow { sessionId: string; date: string; tokens: number; usd: number | null; pr: string | null }

/**
 * What each session counts for when the VM cost of a day is divided: its estimated token cost.
 * Without a known price, its tokens count at the average price of the other sessions that day.
 */
function weigh(rows: UsageRow[]): number[] {
  const priced = rows.filter((r) => r.usd !== null);
  const pricedTokens = priced.reduce((sum, r) => sum + r.tokens, 0);
  const rate = pricedTokens > 0 ? priced.reduce((sum, r) => sum + r.usd!, 0) / pricedTokens : 0;
  return rate > 0 ? rows.map((r) => r.usd ?? r.tokens * rate) : rows.map((r) => r.tokens);
}

/** The stored costs per PR, by `owner/repo#number` in lower case. `vmSetUp`: a day without a VM cost is a gap, not simply no VM. */
export function readPrCosts(db: SqlJsDatabase, vmSetUp: boolean): Map<string, AoePrCost> {
  const vmCosts = new Map<string, Array<{ currency: string; amount: number; incomplete: boolean }>>();
  for (const [date, currency, amount, incomplete] of db.exec('SELECT date, currency, amount, incomplete FROM aoe_vm_costs ORDER BY currency')[0]?.values ?? []) {
    const list = vmCosts.get(date as string) ?? [];
    list.push({ currency: currency as string, amount: amount as number, incomplete: incomplete === 1 });
    vmCosts.set(date as string, list);
  }
  const hasVm = vmSetUp || vmCosts.size > 0;

  const byDate = new Map<string, UsageRow[]>();
  const usage = db.exec(
    `SELECT session_id, date, total_tokens, estimated_usd, repo_full_name, pr_number
     FROM aoe_session_usage WHERE total_tokens > 0 ORDER BY date DESC`,
  )[0]?.values ?? [];
  for (const [sessionId, date, tokens, usd, repo, number] of usage) {
    const row: UsageRow = {
      sessionId: sessionId as string, date: date as string, tokens: tokens as number, usd: usd as number | null,
      pr: number === null ? null : keyOf({ repoFullName: repo as string, number: number as number }),
    };
    byDate.set(row.date, [...(byDate.get(row.date) ?? []), row]);
  }

  const result = new Map<string, AoePrCost>();
  const sessions = new Map<string, Set<string>>();
  for (const [date, rows] of byDate) {
    const weights = weigh(rows);
    const totalWeight = weights.reduce((sum, w) => sum + w, 0);
    const vm = vmCosts.get(date) ?? [];
    for (const [i, row] of rows.entries()) {
      if (!row.pr) continue;
      const cost = result.get(row.pr) ?? { sessionCount: 0, days: [] };
      result.set(row.pr, cost);
      const seen = sessions.get(row.pr) ?? new Set();
      sessions.set(row.pr, seen.add(row.sessionId));
      cost.sessionCount = seen.size;

      let day: AoePrCostDay | undefined = cost.days.find((d) => d.date === date);
      if (!day) {
        day = {
          date, totalTokens: 0, estimatedUsd: null, unpricedTokens: 0,
          vm: hasVm ? vm.map(({ currency }) => ({ currency, amount: 0 })) : null,
          vmIncomplete: vm.some((c) => c.incomplete),
        };
        cost.days.push(day);
      }
      day.totalTokens += row.tokens;
      if (row.usd === null) day.unpricedTokens += row.tokens;
      else day.estimatedUsd = (day.estimatedUsd ?? 0) + row.usd;
      for (const [c, share] of (day.vm ?? []).entries()) share.amount += vm[c].amount * (weights[i] / totalWeight);
    }
  }
  return result;
}

/** Puts the stored cost of its PR on every Agent of Empires row that shows one. */
export function attachPrCosts(db: SqlJsDatabase, entries: ActiveSessionEntry[], vmSetUp: boolean): void {
  const rows = entries.filter((e) => e.session.origin === 'aoe' && e.pr);
  if (rows.length === 0) return;
  const costs = readPrCosts(db, vmSetUp);
  for (const entry of rows) {
    entry.prCost = costs.get(keyOf({ repoFullName: entry.pr!.repoFullName, number: entry.pr!.prNumber })) ?? null;
  }
}
