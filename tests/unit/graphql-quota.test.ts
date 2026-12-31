import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubRequest, forgetGitHubCredential, resetGitHubApiStats } from '../../src/services/github-api';
import { GitHubRateLimitError } from '../../src/services/github-fetch';
import { graphqlBlockedUntil, mostUsedGraphqlCounter, recordGraphqlCounter, resetGraphqlQuota } from '../../src/services/graphql-quota';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const at = (minutes: number) => NOW / 1000 + minutes * 60;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  resetGraphqlQuota();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('mostUsedGraphqlCounter', () => {
  it('is not hidden by a later reading of a healthier counter', () => {
    recordGraphqlCounter('tok', { limit: 5000, remaining: 0, reset: at(8) });
    recordGraphqlCounter('tok', { limit: 5000, remaining: 2906, reset: at(11) });
    expect(mostUsedGraphqlCounter('tok')).toMatchObject({ remaining: 0, reset: at(8) });
    // After its reset the exhausted counter no longer counts.
    expect(mostUsedGraphqlCounter('tok', NOW + 9 * 60_000)).toMatchObject({ remaining: 2906 });
    expect(mostUsedGraphqlCounter('tok', NOW + 12 * 60_000)).toBeNull();
  });

  it('follows one counter down, ignoring a response that arrived late', () => {
    for (const remaining of [900, 700, 800]) recordGraphqlCounter('tok', { limit: 5000, remaining, reset: at(8) });
    expect(mostUsedGraphqlCounter('tok')?.remaining).toBe(700);
  });

  it('keeps credentials apart', () => {
    recordGraphqlCounter('tok', { limit: 5000, remaining: 1, reset: at(8) });
    expect(mostUsedGraphqlCounter('other')).toBeNull();
  });
});

describe('githubRequest', () => {
  const post = (url = 'https://api.github.com/graphql') => githubRequest(url, { method: 'POST', headers: { Authorization: 'Bearer tok' } }, { purpose: 'test' });
  const answer = (body: unknown, remaining: number, reset: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status: 200, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(reset) },
  })));

  it('records the counter of GraphQL responses only', async () => {
    answer({ data: {} }, 4000, at(8));
    await post('https://api.github.com/user');
    expect(mostUsedGraphqlCounter('tok')).toBeNull();
    await post();
    expect(mostUsedGraphqlCounter('tok')?.remaining).toBe(4000);
    expect(graphqlBlockedUntil('tok')).toBeNull();
    forgetGitHubCredential('tok');
    expect(mostUsedGraphqlCounter('tok')).toBeNull();
  });

  it('blocks the credential until the reset after a refusal', async () => {
    answer({ errors: [{ type: 'RATE_LIMIT', message: 'exceeded' }] }, 0, at(8));
    await expect(post()).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(mostUsedGraphqlCounter('tok')?.remaining).toBe(0);
    expect(graphqlBlockedUntil('tok')).toBeGreaterThanOrEqual(at(8) * 1000);
    expect(graphqlBlockedUntil('other')).toBeNull();
    expect(graphqlBlockedUntil('tok', at(9) * 1000)).toBeNull();
    resetGitHubApiStats();
  });
});
