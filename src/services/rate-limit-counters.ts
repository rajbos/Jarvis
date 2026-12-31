// ── Rate-limit counters per credential ────────────────────────────────────────
// GitHub can keep several counters for one token and resource (GraphQL, REST) at the
// same time, each with its own reset. Requests are answered from any of them, and one
// that lands on an exhausted counter is refused while `/rate_limit` still reports another
// counter with plenty left. So the counters are read from the `x-ratelimit-*` headers of
// real responses, and the most used one is what counts.
//
// In memory only, keyed by credential like the call stats in github-api.ts.

import type { RateLimitInfo } from './github-fetch';

/** credential + resource → reset (unix seconds, which identifies the counter) → last reading. */
const counters = new Map<string, Map<number, RateLimitInfo>>();
/** credential + resource → when it may be asked again (epoch ms), after a refusal. */
const blocked = new Map<string, number>();

const keyOf = (credential: string, resource: string): string => `${credential}\u0000${resource}`;

/** Remember what the headers of a response said. */
export function recordCounter(credential: string, resource: string, info: RateLimitInfo, now: number = Date.now()): void {
  if (info.reset * 1000 <= now) return;
  const key = keyOf(credential, resource);
  const mine = counters.get(key) ?? new Map<number, RateLimitInfo>();
  counters.set(key, mine);
  for (const reset of mine.keys()) if (reset * 1000 <= now) mine.delete(reset);
  const known = mine.get(info.reset);
  // Within one window a counter only goes down; a higher reading is a response that arrived late.
  if (!known || info.remaining <= known.remaining) mine.set(info.reset, info);
}

/** The counter with the least left among those that have not reset yet, or null when none is known. */
export function mostUsedCounter(credential: string, resource: string, now: number = Date.now()): RateLimitInfo | null {
  let tightest: RateLimitInfo | null = null;
  for (const info of counters.get(keyOf(credential, resource))?.values() ?? []) {
    if (info.reset * 1000 <= now) continue;
    if (!tightest || info.remaining < tightest.remaining) tightest = info;
  }
  return tightest;
}

/** GitHub refused a request of this credential for its rate limit. */
export function blockResource(credential: string, resource: string, until: number): void {
  const key = keyOf(credential, resource);
  blocked.set(key, Math.max(until, blocked.get(key) ?? 0));
}

/** When background work may use the resource with this credential again (epoch ms); null when it may now. */
export function blockedUntil(credential: string, resource: string, now: number = Date.now()): number | null {
  const key = keyOf(credential, resource);
  const until = blocked.get(key);
  if (until === undefined) return null;
  if (until > now) return until;
  blocked.delete(key);
  return null;
}

export function forgetCounters(credential: string): void {
  const prefix = keyOf(credential, '');
  for (const map of [counters, blocked]) {
    for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }
}

/** Exposed for tests. */
export function resetCounters(): void {
  counters.clear();
  blocked.clear();
}
