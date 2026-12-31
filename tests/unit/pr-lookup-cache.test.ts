import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrLookup, PrLookupResult, RawPullRequest } from '../../src/services/pr-readiness';

vi.mock('../../src/services/pr-readiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/pr-readiness')>()),
  fetchPullRequests: vi.fn(),
}));

import { fetchPullRequests, prLookupKey } from '../../src/services/pr-readiness';
import {
  expirePrLookups,
  FINISHED_PR_ACTIVE_MAX_AGE_MS,
  FINISHED_PR_IDLE_MAX_AGE_MS,
  NO_PR_MAX_AGE_MS,
  resetPrLookupCache,
  resolvePrLookups,
  SETTLED_PR_MAX_AGE_MS,
  type RepoAccess,
} from '../../src/services/pr-lookup-cache';
import { blockResource, resetCounters } from '../../src/services/rate-limit-counters';
import { PhaseTimer } from '../../src/services/phase-timer';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const lookup: PrLookup = { kind: 'branch', repoFullName: 'acme/rocket', branch: 'feature' };
const KEY = prLookupKey(lookup);

type Check = { status: string; conclusion: string | null };
const PASSED: Check = { status: 'COMPLETED', conclusion: 'SUCCESS' };

function pr(overrides: Partial<RawPullRequest> = {}, check: Check = PASSED): RawPullRequest {
  return {
    id: 'PR_1', number: 1, title: 'PR', url: 'https://github.com/acme/rocket/pull/1', state: 'OPEN', isDraft: false,
    headRefName: 'feature', headRefOid: 'sha', mergeable: 'MERGEABLE', headRepositoryOwner: { login: 'acme' },
    repository: { nameWithOwner: 'Acme/rocket' },
    commits: { nodes: [{ commit: {
      oid: 'sha',
      statusCheckRollup: { state: 'X', contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'ci', ...check }] } },
      checkSuites: null,
    } }] },
    reviewRequests: { nodes: [] },
    reviews: { nodes: [] },
    ...overrides,
  };
}
const finished = (state: 'MERGED' | 'CLOSED') => pr({ state, commits: { nodes: [] } });

const answers = (...results: PrLookupResult[]) => {
  for (const r of results) vi.mocked(fetchPullRequests).mockImplementationOnce(async (_t, ls) => new Map(ls.map((l) => [prLookupKey(l), r])));
};
const found = (p: RawPullRequest | null): PrLookupResult => ({ ok: true, pr: p });

async function resolve(now: number, { active = false, force = false, access = { token: 'tok', account: 'me' } as RepoAccess } = {}) {
  const all = await resolvePrLookups([{ lookup, active }], { cloud: null, accessForRepo: async () => access, timer: new PhaseTimer(), now, force });
  return all.get(KEY);
}
const numberOf = (r: Awaited<ReturnType<typeof resolve>>) => (r?.result.ok ? r.result.pr?.number : undefined);

beforeEach(() => {
  vi.mocked(fetchPullRequests).mockReset();
  resetPrLookupCache();
  resetCounters();
});

describe('how long a lookup is reused', () => {
  it.each([
    ['merged, idle', finished('MERGED'), false, FINISHED_PR_IDLE_MAX_AGE_MS],
    ['closed, idle', finished('CLOSED'), false, FINISHED_PR_IDLE_MAX_AGE_MS],
    ['merged, active', finished('MERGED'), true, FINISHED_PR_ACTIVE_MAX_AGE_MS],
    ['no PR, idle', null, false, NO_PR_MAX_AGE_MS],
    ['open and settled, idle', pr(), false, SETTLED_PR_MAX_AGE_MS],
  ])('%s', async (_name, value, active, maxAge) => {
    answers(found(value), found(value));
    await resolve(NOW, { active });
    expect(await resolve(NOW + maxAge - 1, { active })).toMatchObject({ checkedAt: NOW });
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
    expect(await resolve(NOW + maxAge, { active })).toMatchObject({ checkedAt: NOW + maxAge });
    expect(fetchPullRequests).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no PR yet, active', null, true],
    ['open, active', pr(), true],
    ['open with running checks', pr({}, { status: 'IN_PROGRESS', conclusion: null }), false],
    ['open with failed checks', pr({}, { status: 'COMPLETED', conclusion: 'FAILURE' }), false],
    ['open with conflicts', pr({ mergeable: 'CONFLICTING' }), false],
    ['open while GitHub still computes the merge state', pr({ mergeable: 'UNKNOWN' }), false],
  ])('every sweep: %s', async (_name, value, active) => {
    answers(found(value), found(value));
    await resolve(NOW, { active });
    expect(await resolve(NOW + 1, { active })).toMatchObject({ checkedAt: NOW + 1 });
  });

  it('uses the shortest time when an active and an idle session share a PR', async () => {
    answers(found(pr()), found(pr()));
    await resolve(NOW);
    await resolvePrLookups([{ lookup, active: true }, { lookup, active: false }], {
      cloud: null, accessForRepo: async () => ({ token: 'tok', account: 'me' }), timer: new PhaseTimer(), now: NOW + 1,
    });
    expect(fetchPullRequests).toHaveBeenCalledTimes(2);
    expect(vi.mocked(fetchPullRequests).mock.calls[1][1]).toHaveLength(1);
  });

  it('looks up everything when forced', async () => {
    answers(found(finished('MERGED')), found(finished('MERGED')));
    await resolve(NOW);
    expect(await resolve(NOW + 1, { force: true })).toMatchObject({ checkedAt: NOW + 1 });
  });

  it('asks again with another credential', async () => {
    answers(found(finished('MERGED')), found(finished('MERGED')));
    await resolve(NOW);
    await resolve(NOW + 1, { access: { token: 'new', account: 'me' } });
    expect(vi.mocked(fetchPullRequests).mock.calls.map(([t]) => t)).toEqual(['tok', 'new']);
  });
});

describe('PRs that change after they were finished', () => {
  it('sees a reopened PR', async () => {
    answers(found(finished('CLOSED')), found(pr()));
    await resolve(NOW);
    expect((await resolve(NOW + FINISHED_PR_IDLE_MAX_AGE_MS))?.result).toMatchObject({ pr: { state: 'OPEN' } });
  });

  it('sees a new PR on the same branch', async () => {
    answers(found(finished('MERGED')), found(pr({ id: 'PR_2', number: 2 })));
    expect(numberOf(await resolve(NOW, { active: true }))).toBe(1);
    expect(numberOf(await resolve(NOW + FINISHED_PR_ACTIVE_MAX_AGE_MS, { active: true }))).toBe(2);
  });

  it('looks right away when the webhook relay reports a change', async () => {
    answers(found(finished('CLOSED')), found(pr()));
    await resolve(NOW);
    expirePrLookups(['acme/rocket#2']);
    await resolve(NOW + 1);
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
    expirePrLookups(['acme/rocket#1']);
    expect((await resolve(NOW + 2))?.result).toMatchObject({ pr: { state: 'OPEN' } });
  });
});

describe('when GitHub gives no answer', () => {
  const limited: PrLookupResult = { ok: false, error: 'rate limited', noAnswer: 'rate_limited' };

  it('keeps the last known PR and its time, and tries again on the next sweep', async () => {
    answers(found(pr()), limited, found(pr({ number: 3 })));
    await resolve(NOW, { active: true });
    const kept = await resolve(NOW + 1, { active: true });
    expect(kept).toMatchObject({ checkedAt: NOW, refreshError: 'rate limited' });
    expect(numberOf(kept)).toBe(1);
    const next = await resolve(NOW + 2, { active: true });
    expect(numberOf(next)).toBe(3);
    expect(next?.refreshError).toBeUndefined();
  });

  it('reports the error when nothing was known', async () => {
    answers(limited);
    expect((await resolve(NOW))?.result).toEqual(limited);
  });

  it('sends nothing until the reset once the token is refused', async () => {
    answers(found(pr()), found(pr()));
    await resolve(NOW, { active: true });
    blockResource('tok', 'graphql', Date.now() + 60_000);
    expect(await resolve(NOW + 1, { active: true })).toMatchObject({ checkedAt: NOW, refreshError: expect.stringContaining('rate limit') });
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
    resetCounters();
    await resolve(NOW + 2, { active: true });
    expect(fetchPullRequests).toHaveBeenCalledTimes(2);
  });

  it('does not spend the quota of the fallback tokens on a rate limit', async () => {
    const fallbacks = vi.fn(async () => [{ token: 'cli', account: 'me' }]);
    answers(limited);
    await resolve(NOW, { access: { token: 'tok', account: 'me', fallbacks } });
    expect(fallbacks).not.toHaveBeenCalled();
  });

  it('keeps the PR that only a fallback token can see while that token is refused', async () => {
    const access: RepoAccess = { token: 'tok', account: 'me', fallbacks: async () => [{ token: 'cli', account: 'me-cli' }] };
    const denied: PrLookupResult = { ok: false, error: 'no access' };
    answers(denied, found(pr()), denied, limited);
    expect(await resolve(NOW, { active: true, access })).toMatchObject({ account: 'me-cli', token: 'cli' });
    expect(await resolve(NOW + 1, { active: true, access })).toMatchObject({ account: 'me-cli', result: { ok: true }, refreshError: 'rate limited' });
  });
});

it('replaces a known PR when GitHub says the token cannot see it, and does not ask that every sweep', async () => {
  answers(found(pr()), { ok: false, error: 'no access' });
  await resolve(NOW, { active: true });
  expect((await resolve(NOW + 1, { active: true }))?.result).toEqual({ ok: false, error: 'no access' });
  await resolve(NOW + 2, { active: true });
  expect(fetchPullRequests).toHaveBeenCalledTimes(2);
});
