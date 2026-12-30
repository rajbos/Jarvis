// How Agent Sessions writes tokens and costs.

import type { AoePrCost, AoePrCostDay } from '../types';
import { formatCost } from './aoe-vm-format';

/** Days listed one by one in the breakdown; a native tooltip has no room for more. */
const MAX_DAYS = 10;

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/** An estimate, never a bill. */
export function formatEstimatedUsd(usd: number): string {
  return `~$${usd >= 10 ? usd.toFixed(0) : usd.toFixed(2)}`;
}

/** Azure counts in UTC days. */
const dayLabel = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

interface Total {
  tokens: string;
  /** Null when no VM is involved, empty when its cost is not known for any of the days. */
  vm: string | null;
  unpricedTokens: number;
  incompleteDays: number;
  unknownDays: number;
}

function add(days: AoePrCostDay[]): Total {
  let usd: number | null = null;
  let totalTokens = 0;
  let unpricedTokens = 0;
  // One amount per currency: they cannot be added up.
  const vm = new Map<string, number>();
  for (const day of days) {
    totalTokens += day.totalTokens;
    unpricedTokens += day.unpricedTokens;
    if (day.estimatedUsd !== null) usd = (usd ?? 0) + day.estimatedUsd;
    for (const { currency, amount } of day.vm ?? []) vm.set(currency, (vm.get(currency) ?? 0) + amount);
  }
  return {
    tokens: usd === null ? `${formatTokens(totalTokens)} tokens` : formatEstimatedUsd(usd),
    vm: days.some((d) => d.vm) ? [...vm].map(([currency, amount]) => `${currency} ${formatCost(amount)}`).join(' + ') : null,
    unpricedTokens,
    incompleteDays: days.filter((d) => d.vmIncomplete).length,
    unknownDays: days.filter((d) => d.vm?.length === 0).length,
  };
}

function describeDays(label: string, days: AoePrCostDay[]): string {
  const { tokens, vm, incompleteDays, unknownDays } = add(days);
  if (vm === null) return `${label}: ${tokens}`;
  const gap = days.length > 1 && vm && unknownDays > 0 ? ` (${unknownDays} not known)` : '';
  return `${label}: ${tokens} · VM ${vm || 'not known'}${incompleteDays > 0 ? '*' : ''}${gap}`;
}

const plural = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

/** Chip text and breakdown for what a PR cost in Agent of Empires. Null when nothing is known. A `*` marks an amount that is not final or not complete. */
export function formatPrCost(cost: AoePrCost): { label: string; title: string } | null {
  if (cost.days.length === 0) return null;
  const total = add(cost.days);
  const tokenMark = total.unpricedTokens > 0 && total.tokens.startsWith('~') ? '*' : '';
  const vmMark = total.incompleteDays > 0 || total.unknownDays > 0 ? '*' : '';
  const vmLabel = total.vm === null ? '' : total.vm ? ` + ${total.vm}${vmMark} VM` : ' + VM ?';

  const shown = cost.days.slice(0, MAX_DAYS);
  const earlier = cost.days.slice(MAX_DAYS);
  const lines = [
    `This PR in Agent of Empires: ${plural(cost.sessionCount, 'session')}, deleted ones included`,
    `Tokens: ${total.tokens}${tokenMark}, ${total.tokens.startsWith('~') ? 'estimated at API list prices — not a bill' : 'no price known'}`,
    ...(total.vm === null ? [] : [`VM: ${total.vm ? `${total.vm}${vmMark}, its share of the Azure costs` : 'cost not known'}`]),
    '',
    'Per day (UTC):',
    ...shown.map((day) => describeDays(dayLabel(day.date), [day])),
    ...(earlier.length > 0 ? [describeDays(plural(earlier.length, 'earlier day'), earlier)] : []),
  ];
  const notes = [
    ...(tokenMark ? [`* ${formatTokens(total.unpricedTokens)} tokens have no known price and are not in the amount.`] : []),
    ...(total.incompleteDays > 0 ? ['* Can still change: Azure reports costs up to 72 hours late.'] : []),
    ...(total.unknownDays > 0 ? [`${total.vm ? '* ' : ''}No VM cost known for ${plural(total.unknownDays, 'day')}.`] : []),
  ];
  return { label: `PR ${total.tokens}${tokenMark}${vmLabel}`, title: [...lines, ...(notes.length > 0 ? ['', ...notes] : [])].join('\n') };
}
