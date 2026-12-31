// ── PR lookups for the agent-sessions sweep ───────────────────────────────────
// The sweep runs every two minutes for every listed session. Most of their PRs are
// merged, closed or untouched, so each lookup is only repeated once what is known
// about it is too old for the state it is in. When GitHub gives no answer (rate
// limit, network), the last known PR stays, with the time it was read.

import { GitHubRateLimitError } from './github-fetch';
import { blockedUntil } from './rate-limit-counters';
import { evaluatePrReadiness, fetchPullRequests, prLookupKey, type PrLookup, type PrLookupResult } from './pr-readiness';
import type { PhaseTimer } from './phase-timer';
import { prChangeKey } from './webhook-relay';

/** A token for a repo and the account it belongs to. */
export interface RepoAccess {
  token: string;
  /** Account id, shown next to the PR so it is clear which account checked it. */
  account: string;
  /**
   * Other credentials to retry a failed lookup with — e.g. the GitHub CLI's
   * token, which can be SSO-authorized for an org the Jarvis sign-in or PAT is
   * not. Only called when a lookup with `token` fails.
   */
  fallbacks?: () => Promise<RepoAccess[]>;
}

const MINUTE_MS = 60_000;
/** Idle session, open PR with nothing left to do or wait for. */
export const SETTLED_PR_MAX_AGE_MS = 5 * MINUTE_MS;
/** Idle session without a PR, or a PR that the token cannot see. */
export const NO_PR_MAX_AGE_MS = 10 * MINUTE_MS;
/** Merged or closed PR: it can be reopened, and the branch can get a new one. */
export const FINISHED_PR_ACTIVE_MAX_AGE_MS = 5 * MINUTE_MS;
export const FINISHED_PR_IDLE_MAX_AGE_MS = 30 * MINUTE_MS;
/** Lookups that no session asked for are forgotten after this. */
const UNUSED_MAX_AGE_MS = 60 * MINUTE_MS;

export interface PrLookupRequest {
  lookup: PrLookup;
  /** The session is being worked on, so its PR can change any moment. */
  active: boolean;
}

export interface ResolvedPrLookup {
  result: PrLookupResult;
  /** Account and token that gave the result. */
  account: string;
  token: string;
  /** When GitHub gave the result (epoch ms). */
  checkedAt: number;
  /** The last attempt to refresh `result` failed with this. */
  refreshError?: string;
}

interface CacheEntry extends ResolvedPrLookup {
  usedAt: number;
  /** Something changed since: look again whatever the age. */
  expired: boolean;
}

const cache = new Map<string, CacheEntry>();

/** The token is part of the key: with another credential the answer can differ. */
const cacheKey = (token: string, lookup: PrLookup): string => `${token}\u0000${prLookupKey(lookup)}`;

/** Exposed for tests. */
export function resetPrLookupCache(): void {
  cache.clear();
}

/** Look these PRs (as `prChangeKey`s) up again on the next sweep, whatever their age. */
export function expirePrLookups(prKeys: Iterable<string>): void {
  const keys = new Set(prKeys);
  for (const entry of cache.values()) {
    const pr = entry.result.ok ? entry.result.pr : null;
    if (pr && keys.has(prChangeKey(pr.repository.nameWithOwner, pr.number))) entry.expired = true;
  }
}

/** How old a result may get before the lookup is repeated; 0 = every sweep. */
export function maxAgeOf({ result, checkedAt }: Pick<ResolvedPrLookup, 'result' | 'checkedAt'>, active: boolean): number {
  if (!result.ok) return NO_PR_MAX_AGE_MS;
  const { pr } = result;
  if (!pr) return active ? 0 : NO_PR_MAX_AGE_MS;
  if (pr.state !== 'OPEN') return active ? FINISHED_PR_ACTIVE_MAX_AGE_MS : FINISHED_PR_IDLE_MAX_AGE_MS;
  if (active) return 0;
  // A PR that waits for something, or that an agent could be asked to fix, stays on
  // every sweep: MCP consumers only act on it while `checkedAt` is recent.
  const { ready, checks, mergeable } = evaluatePrReadiness(pr, new Date(checkedAt).toISOString());
  return ready && checks.failed === 0 && mergeable === 'MERGEABLE' ? SETTLED_PR_MAX_AGE_MS : 0;
}

function isDue(entry: CacheEntry | undefined, active: boolean, now: number): boolean {
  if (!entry || entry.expired) return true;
  const age = now - entry.checkedAt;
  return age < 0 || age >= maxAgeOf(entry, active);
}

/** No request while GitHub refuses this token: it would only be refused again. */
async function fetchUnlessBlocked(token: string, lookups: PrLookup[]): Promise<Map<string, PrLookupResult>> {
  const until = blockedUntil(token, 'graphql');
  if (until === null) return fetchPullRequests(token, lookups);
  const { message: error } = new GitHubRateLimitError('https://api.github.com/graphql', null, until - Date.now());
  return new Map(lookups.map((l) => [prLookupKey(l), { ok: false, error, noAnswer: 'rate_limited' }]));
}

/** Ask GitHub, and ask again with the fallback credentials about what this token could not see. */
async function fetchWithFallbacks(access: RepoAccess, lookups: PrLookup[], timer: PhaseTimer): Promise<Map<string, Omit<ResolvedPrLookup, 'checkedAt'>>> {
  const found = new Map<string, Omit<ResolvedPrLookup, 'checkedAt'>>();
  const fetched = await timer.time(`prs:${access.account || 'cloud'}`, () => fetchUnlessBlocked(access.token, lookups));
  for (const [key, result] of fetched) found.set(key, { result, account: access.account, token: access.token });

  // A used-up quota says nothing about access, and is often shared with the other tokens of the user.
  let failed = lookups.filter((l) => {
    const result = found.get(prLookupKey(l))?.result;
    return result?.ok === false && result.noAnswer !== 'rate_limited';
  });
  if (failed.length === 0 || !access.fallbacks) return found;
  for (const fallback of await access.fallbacks().catch(() => [] as RepoAccess[])) {
    if (failed.length === 0) break;
    if (fallback.token === access.token) continue;
    const retried = await timer.time(`prs:${fallback.account}`, () => fetchUnlessBlocked(fallback.token, failed));
    failed = failed.filter((lookup) => {
      const key = prLookupKey(lookup);
      const result = retried.get(key);
      // Without an answer from this token it is not known that the PR is out of reach.
      if (result?.ok || (result && result.noAnswer)) found.set(key, { result, account: fallback.account, token: fallback.token });
      return !result?.ok;
    });
  }
  return found;
}

export interface ResolvePrLookupsOptions {
  /** Account for the cloud tasks' PR node ids. */
  cloud: RepoAccess | null;
  /** Account serving a repo. */
  accessForRepo: (repoFullName: string) => Promise<RepoAccess | null>;
  timer: PhaseTimer;
  now: number;
  /** Look everything up again, whatever its age. */
  force?: boolean;
}

/**
 * Resolve PR lookups, each with the token of the account serving its repo, and from
 * the cache while that is recent enough. Results are keyed by {@link prLookupKey};
 * lookups without an account are left out.
 */
export async function resolvePrLookups(requests: PrLookupRequest[], options: ResolvePrLookupsOptions): Promise<Map<string, ResolvedPrLookup>> {
  const { cloud, accessForRepo, timer, now, force = false } = options;
  const unique = new Map<string, PrLookupRequest>();
  for (const { lookup, active } of requests) {
    const key = prLookupKey(lookup);
    unique.set(key, { lookup, active: active || !!unique.get(key)?.active });
  }

  const byRepo = new Map<string, Promise<RepoAccess | null>>();
  const groups = new Map<string, { access: RepoAccess; requests: PrLookupRequest[] }>();
  for (const request of unique.values()) {
    const { lookup } = request;
    let access: RepoAccess | null;
    if (lookup.kind === 'node') {
      access = cloud;
    } else {
      const repo = lookup.repoFullName.toLowerCase();
      if (!byRepo.has(repo)) byRepo.set(repo, timer.time(`access:${repo}`, () => accessForRepo(lookup.repoFullName)).catch(() => null));
      access = await byRepo.get(repo)!;
    }
    if (!access) continue;
    const group = groups.get(access.token) ?? { access, requests: [] };
    group.requests.push(request);
    groups.set(access.token, group);
  }

  const resolved = new Map<string, ResolvedPrLookup>();
  for (const { access, requests: group } of groups.values()) {
    const due = group.filter((r) => force || isDue(cache.get(cacheKey(access.token, r.lookup)), r.active, now)).map((r) => r.lookup);
    const fetched = due.length > 0 ? await fetchWithFallbacks(access, due, timer) : new Map<string, Omit<ResolvedPrLookup, 'checkedAt'>>();
    for (const { lookup } of group) {
      const id = cacheKey(access.token, lookup);
      const known = cache.get(id);
      if (known) known.usedAt = now;
      const fresh = fetched.get(prLookupKey(lookup));
      if (!fresh) {
        if (known) resolved.set(prLookupKey(lookup), known);
      } else if (!fresh.result.ok && fresh.result.noAnswer) {
        // Not stored, so the next sweep tries again.
        resolved.set(prLookupKey(lookup), known?.result.ok
          ? { ...known, refreshError: fresh.result.error }
          : { ...fresh, checkedAt: now });
      } else {
        const entry: CacheEntry = { ...fresh, checkedAt: now, usedAt: now, expired: false };
        cache.set(id, entry);
        resolved.set(prLookupKey(lookup), entry);
      }
    }
  }
  for (const [id, entry] of cache) if (now - entry.usedAt > UNUSED_MAX_AGE_MS) cache.delete(id);
  return resolved;
}
