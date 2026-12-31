// ── GraphQL quota per credential ──────────────────────────────────────────────
// GitHub can keep several GraphQL counters for one token at the same time, each
// with its own reset. Requests are answered from any of them, and one that lands
// on an exhausted counter is refused while `/rate_limit` still reports another
// counter with plenty left. So the counters are read from the `x-ratelimit-*`
// headers of the real GraphQL responses, and the most used one is what counts.
//
// In memory only, keyed by credential like the call stats in github-api.ts.

import type { RateLimitInfo } from './github-fetch';

/** credential → reset (unix seconds, which identifies the counter) → last reading. */
const counters = new Map<string, Map<number, RateLimitInfo>>();
/** credential → when GraphQL may be asked again (epoch ms), after a refusal. */
const blocked = new Map<string, number>();

/** Remember what the headers of a GraphQL response said. */
export function recordGraphqlCounter(credential: string, info: RateLimitInfo, now: number = Date.now()): void {
  if (info.reset * 1000 <= now) return;
  const mine = counters.get(credential) ?? new Map<number, RateLimitInfo>();
  counters.set(credential, mine);
  for (const reset of mine.keys()) if (reset * 1000 <= now) mine.delete(reset);
  const known = mine.get(info.reset);
  // Within one window a counter only goes down; a higher reading is a response that arrived late.
  if (!known || info.remaining <= known.remaining) mine.set(info.reset, info);
}

/** The counter with the least left among those that have not reset yet, or null when none is known. */
export function mostUsedGraphqlCounter(credential: string, now: number = Date.now()): RateLimitInfo | null {
  let tightest: RateLimitInfo | null = null;
  for (const info of counters.get(credential)?.values() ?? []) {
    if (info.reset * 1000 <= now) continue;
    if (!tightest || info.remaining < tightest.remaining) tightest = info;
  }
  return tightest;
}

/** GitHub refused a GraphQL request of this credential for its rate limit. */
export function blockGraphql(credential: string, until: number): void {
  blocked.set(credential, Math.max(until, blocked.get(credential) ?? 0));
}

/** When background work may use GraphQL with this credential again (epoch ms); null when it may now. */
export function graphqlBlockedUntil(credential: string, now: number = Date.now()): number | null {
  const until = blocked.get(credential);
  if (until === undefined) return null;
  if (until > now) return until;
  blocked.delete(credential);
  return null;
}

export function forgetGraphqlQuota(credential: string): void {
  counters.delete(credential);
  blocked.delete(credential);
}

/** Exposed for tests. */
export function resetGraphqlQuota(): void {
  counters.clear();
  blocked.clear();
}
