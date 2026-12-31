import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubRequest, forgetGitHubCredential, resetGitHubApiStats } from '../../src/services/github-api';
import { GitHubRateLimitError } from '../../src/services/github-fetch';
import { blockedUntil, mostUsedCounter, recordCounter, resetCounters } from '../../src/services/rate-limit-counters';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const at = (minutes: number) => NOW / 1000 + minutes * 60;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  resetCounters();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('mostUsedCounter', () => {
  it('is not hidden by a later reading of a healthier counter', () => {
    recordCounter('tok', 'graphql', { limit: 5000, remaining: 0, reset: at(8) });
    recordCounter('tok', 'graphql', { limit: 5000, remaining: 2906, reset: at(11) });
    expect(mostUsedCounter('tok', 'graphql')).toMatchObject({ remaining: 0, reset: at(8) });
    // After its reset the exhausted counter no longer counts.
    expect(mostUsedCounter('tok', 'graphql', NOW + 9 * 60_000)).toMatchObject({ remaining: 2906 });
    expect(mostUsedCounter('tok', 'graphql', NOW + 12 * 60_000)).toBeNull();
  });

  it('follows one counter down, ignoring a response that arrived late', () => {
    for (const remaining of [900, 700, 800]) recordCounter('tok', 'graphql', { limit: 5000, remaining, reset: at(8) });
    expect(mostUsedCounter('tok', 'graphql')?.remaining).toBe(700);
  });

  it('keeps credentials apart', () => {
    recordCounter('tok', 'graphql', { limit: 5000, remaining: 1, reset: at(8) });
    expect(mostUsedCounter('other', 'graphql')).toBeNull();
  });
});

describe('githubRequest', () => {
  const post = (url = 'https://api.github.com/graphql') => githubRequest(url, { method: 'POST', headers: { Authorization: 'Bearer tok' } }, { purpose: 'test' });
  const answer = (body: unknown, remaining: number, reset: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
    status: 200, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(reset) },
  })));

  it('records the counter of each resource on its own', async () => {
    answer({ data: {} }, 4000, at(8));
    await post('https://api.github.com/user');
    expect(mostUsedCounter('tok', 'graphql')).toBeNull();
    expect(mostUsedCounter('tok', 'core')?.remaining).toBe(4000);
    await post();
    expect(mostUsedCounter('tok', 'graphql')?.remaining).toBe(4000);
    expect(blockedUntil('tok', 'graphql')).toBeNull();
    forgetGitHubCredential('tok');
    expect(mostUsedCounter('tok', 'graphql')).toBeNull();
  });

  it('blocks the credential until the reset after a refusal', async () => {
    answer({ errors: [{ type: 'RATE_LIMIT', message: 'exceeded' }] }, 0, at(8));
    await expect(post()).rejects.toBeInstanceOf(GitHubRateLimitError);
    expect(mostUsedCounter('tok', 'graphql')?.remaining).toBe(0);
    expect(blockedUntil('tok', 'graphql')).toBeGreaterThanOrEqual(at(8) * 1000);
    expect(blockedUntil('other', 'graphql')).toBeNull();
    expect(blockedUntil('tok', 'core')).toBeNull();
    expect(blockedUntil('tok', 'graphql', at(9) * 1000)).toBeNull();
    resetGitHubApiStats();
  });
});
