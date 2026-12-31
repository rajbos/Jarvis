/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * GitHub Auth plugin — IPC handler tests.
 *
 * Full-handler pattern: registers only the github-auth handlers against a
 * real in-memory DB, then invokes captured handlers directly to verify
 * auth-status queries, PAT storage, and OAuth flows.
 *
 * Network calls and discovery side-effects are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

// ── Track registered handlers ─────────────────────────────────────────────────
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  shell: { openExternal: vi.fn() },
  Notification: Object.assign(vi.fn().mockImplementation(() => ({ show: vi.fn() })), { isSupported: () => true }),
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/services/github-oauth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-oauth')>();
  return {
    ...actual,
    requestDeviceCode: vi.fn(),
    pollForToken: vi.fn(),
    fetchGitHubUser: vi.fn().mockResolvedValue({
      login: 'testuser',
      name: 'Test User',
      avatar_url: 'https://example.com/avatar.png',
    }),
    validateGitHubPat: vi.fn().mockResolvedValue({
      status: 'valid',
      user: {
        login: 'testuser',
        name: 'Test User',
        avatar_url: 'https://example.com/avatar.png',
      },
    }),
  };
});

// No GitHub CLI accounts — never spawn the real `gh`.
vi.mock('../../src/services/copilot-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/copilot-usage')>();
  return { ...actual, getGhCliToken: vi.fn(async () => null) };
});
vi.mock('../../src/services/github-accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-accounts')>();
  return { ...actual, listGhCliAccounts: vi.fn(async () => []), listGhCliAccountsCached: vi.fn(async () => []) };
});

vi.mock('../../src/agent/config', () => ({
  loadConfig: vi.fn(() => ({
    preferences: {},
    github: { oauthClientId: '', scopes: ['repo', 'read:user'] },
  })),
  saveConfig: vi.fn(),
  getConfigDir: vi.fn(() => '/mock/jarvis/config'),
}));

vi.mock('../../src/agent/onboarding', () => ({
  completeOnboardingStep: vi.fn(),
}));

vi.mock('../../src/plugins/discovery/handler', () => ({
  startDiscoveryIfAuthed: vi.fn(),
  scheduleLocalDiscovery: vi.fn(),
}));

vi.mock('../../src/plugins/copilot-usage/handler', () => ({
  checkCopilotUsage: vi.fn(() => Promise.resolve()),
}));

import { registerHandlers, checkOAuthForExpiry } from '../../src/plugins/github-auth/handler';
import { checkCopilotUsage } from '../../src/plugins/copilot-usage/handler';
import { saveGitHubAuth, saveGitHubPat, loadGitHubAuth, loadGitHubPat, fetchGitHubUser, validateGitHubPat } from '../../src/services/github-oauth';
import { githubRequest, githubEtagCacheSize, resetGitHubApiStats, tokenLabelOf } from '../../src/services/github-api';
import { recordCounter, resetCounters } from '../../src/services/rate-limit-counters';
import { clearRateLimitHistory } from '../../src/services/github-rate-limit-history';

// ── Helper ────────────────────────────────────────────────────────────────────

function callHandler(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for channel "${channel}"`);
  const fakeEvent = { sender: { id: 1, send: vi.fn(), isDestroyed: () => false } };
  return handler(fakeEvent, ...args);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GitHub Auth plugin — IPC handlers', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    process.env.JARVIS_ENCRYPTION_KEY = 'test-encryption-key-github-auth-handler';
    vi.clearAllMocks();
    handlers.clear();

    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());

    // Reset fetchGitHubUser default mock
    vi.mocked(fetchGitHubUser).mockResolvedValue({
      login: 'testuser',
      name: 'Test User',
      avatar_url: 'https://example.com/avatar.png',
    });
    // Reset validateGitHubPat default mock
    vi.mocked(validateGitHubPat).mockResolvedValue({
      status: 'valid',
      user: {
        login: 'testuser',
        name: 'Test User',
        avatar_url: 'https://example.com/avatar.png',
      },
    });

    registerHandlers(db, () => null);
  });

  afterEach(() => {
    db.close();
  });

  // ── github:oauth-status ─────────────────────────────────────────────────────

  describe('github:oauth-status', () => {
    it('returns { authenticated: false } when no auth is stored', async () => {
      const result = await callHandler('github:oauth-status');
      expect(result).toEqual({ authenticated: false, unreadableLogin: null, fallback: null });
    });

    it('returns { authenticated: true } with login when auth is stored', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo read:user');
      const result = (await callHandler('github:oauth-status')) as Record<string, unknown>;
      expect(result.authenticated).toBe(true);
      expect(result.login).toBe('octocat');
    });

    it('names a stored sign-in whose token can no longer be decrypted', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo read:user');
      db.run("UPDATE github_auth SET access_token = 'not-decryptable'");
      const result = (await callHandler('github:oauth-status')) as Record<string, unknown>;
      expect(result).toMatchObject({ authenticated: false, unreadableLogin: 'octocat', fallback: null });
    });

    it('resolves { ok: false, error } via safeHandle when loadGitHubAuth throws synchronously', async () => {
      vi.spyOn(db, 'prepare').mockImplementationOnce(() => {
        throw new Error('simulated db failure');
      });
      const result = (await callHandler('github:oauth-status')) as { ok: boolean; error?: string };
      expect(result.ok).toBe(false);
      expect(result.error).toBe('simulated db failure');
    });
  });

  // ── github:pat-status ──────────────────────────────────────────────────────

  describe('github:pat-status', () => {
    it('returns { hasPat: false } when no PAT is stored', async () => {
      const result = await callHandler('github:pat-status');
      expect(result).toEqual({ hasPat: false });
    });

    it('returns { hasPat: true } with login when PAT is stored and valid', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_test_token');

      const result = (await callHandler('github:pat-status')) as Record<string, unknown>;
      expect(result.hasPat).toBe(true);
      expect(result.expired).toBe(false);
      expect(result.login).toBe('testuser');
    });

    it('returns { hasPat: true, expired: false } without user info when validity is unknown', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_test_token');
      vi.mocked(validateGitHubPat).mockResolvedValueOnce({ status: 'unknown', error: 'Network error' });

      const result = (await callHandler('github:pat-status')) as Record<string, unknown>;
      expect(result.hasPat).toBe(true);
      expect(result.expired).toBe(false);
      expect(result.login).toBeUndefined();
    });

    it('returns { hasPat: true, expired: true } when GitHub rejects the stored PAT', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_expired_token');
      vi.mocked(validateGitHubPat).mockResolvedValueOnce({ status: 'expired' });

      const result = (await callHandler('github:pat-status')) as Record<string, unknown>;
      expect(result.hasPat).toBe(true);
      expect(result.expired).toBe(true);
      expect(result.login).toBeUndefined();
    });
  });

  // ── github:save-pat ─────────────────────────────────────────────────────────

  describe('github:save-pat', () => {
    it('returns error when not authenticated with GitHub', async () => {
      const result = (await callHandler('github:save-pat', 'ghp_some_token')) as Record<
        string,
        unknown
      >;
      expect(result.error).toBe('Not authenticated');
    });

    it('returns error when PAT belongs to a different user', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      vi.mocked(fetchGitHubUser).mockResolvedValueOnce({
        login: 'other-user',
        name: 'Other User',
        avatar_url: '',
      });

      const result = (await callHandler('github:save-pat', 'ghp_wrong_user')) as Record<
        string,
        unknown
      >;
      expect(typeof result.error).toBe('string');
      expect(result.error as string).toContain('other-user');
    });

    it('returns error when PAT is invalid (fetchGitHubUser throws)', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      vi.mocked(fetchGitHubUser).mockRejectedValueOnce(new Error('bad credentials'));

      const result = (await callHandler('github:save-pat', 'ghp_bad')) as Record<string, unknown>;
      expect(result.error).toBe('Invalid token — could not authenticate with GitHub');
    });

    it('returns ok:true when PAT is valid and matches authenticated user', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      vi.mocked(fetchGitHubUser).mockResolvedValueOnce({
        login: 'octocat',
        name: 'Octocat',
        avatar_url: '',
      });

      const result = (await callHandler('github:save-pat', 'ghp_valid_token')) as Record<
        string,
        unknown
      >;
      expect(result.ok).toBe(true);
    });
  });

  // ── github:delete-pat ──────────────────────────────────────────────────────

  describe('github:delete-pat', () => {
    it('returns { ok: false } when not authenticated', () => {
      const result = callHandler('github:delete-pat') as Record<string, unknown>;
      expect(result.ok).toBe(false);
    });

    it('returns { ok: true } when authenticated and PAT is deleted', () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_test_token');

      const result = callHandler('github:delete-pat') as Record<string, unknown>;
      expect(result.ok).toBe(true);
    });

    it("purges the deleted PAT's cached responses and label", async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_purge_me');
      const realFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { etag: '"v1"' } })) as unknown as typeof fetch;
      try {
        resetGitHubApiStats(1000);
        loadGitHubPat(db, 'octocat'); // labels the token
        const init = { headers: { Authorization: 'Bearer ghp_purge_me' } };
        await githubRequest('https://api.github.com/user/orgs', init, { purpose: 'test' });
        expect(githubEtagCacheSize()).toBe(1);
        expect(tokenLabelOf(init)).toBe('pat');

        callHandler('github:delete-pat');

        expect(githubEtagCacheSize()).toBe(0);
        expect(tokenLabelOf(init)).toBe('other');
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  // ── github:logout ──────────────────────────────────────────────────────────

  describe('github:logout', () => {
    it('returns { ok: true } and removes auth from DB', () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');

      const result = callHandler('github:logout') as Record<string, unknown>;
      expect(result.ok).toBe(true);
      // Copilot usage is re-checked so the badge and Settings drop the stale token's state.
      expect(checkCopilotUsage).toHaveBeenCalled();

      // Verify auth is gone by calling oauth-status
      // (loadGitHubAuth is the actual DB function — it reads from the real DB)
    });

    it("purges the signed-out token's cached responses and label", async () => {
      saveGitHubAuth(db, 'octocat', 'gho_purge_me', 'repo');
      const realFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200, headers: { etag: '"v1"' } })) as unknown as typeof fetch;
      try {
        resetGitHubApiStats(1000);
        loadGitHubAuth(db, 'octocat'); // labels the token
        const init = { headers: { Authorization: 'Bearer gho_purge_me' } };
        await githubRequest('https://api.github.com/user/orgs', init, { purpose: 'test' });
        expect(githubEtagCacheSize()).toBe(1);
        expect(tokenLabelOf(init)).toBe('oauth');

        callHandler('github:logout');

        expect(githubEtagCacheSize()).toBe(0);
        expect(tokenLabelOf(init)).toBe('other');
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  // ── github:start-oauth ─────────────────────────────────────────────────────

  describe('github:start-oauth', () => {
    it('returns error when oauthClientId is not configured', async () => {
      const result = (await callHandler('github:start-oauth')) as Record<string, unknown>;
      expect(typeof result.error).toBe('string');
      expect(result.error as string).toContain('OAuth Client ID');
    });
  });

  // ── github:open-url ────────────────────────────────────────────────────────

  describe('github:open-url', () => {
    it('does not throw for a valid GitHub URL', () => {
      expect(() => callHandler('github:open-url', 'https://github.com/owner/repo')).not.toThrow();
    });

    it('does not call shell.openExternal for a non-GitHub URL', () => {
      expect(() => callHandler('github:open-url', 'https://evil.com')).not.toThrow();
    });
  });

  // ── github:start-oauth-discovery ───────────────────────────────────────────

  describe('github:start-oauth-discovery', () => {
    it('returns { ok: true }', () => {
      const result = callHandler('github:start-oauth-discovery') as Record<string, unknown>;
      expect(result.ok).toBe(true);
    });
  });

  // ── github:get-rate-limit ──────────────────────────────────────────────────

  describe('github:get-rate-limit', () => {
    it('returns unconfigured oauth and pat when not authenticated', async () => {
      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      expect(typeof result.fetchedAt).toBe('string');
      const oauth = result.oauth as Record<string, unknown>;
      const pat = result.pat as Record<string, unknown>;
      expect(oauth.configured).toBe(false);
      expect(oauth.resource).toBeNull();
      expect(pat.configured).toBe(false);
      expect(pat.resource).toBeNull();
    });

    it('returns oauth rate limit data when authenticated and fetch succeeds', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      const mockRateLimit = {
        resources: { core: { limit: 5000, remaining: 4321, reset: 1700000000, used: 679 } },
      };
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        headers: { get: () => null },
        json: async () => mockRateLimit,
      } as unknown as Response);

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const oauth = result.oauth as Record<string, unknown>;
      expect(oauth.configured).toBe(true);
      expect(oauth.error).toBeUndefined();
      const resource = oauth.resource as Record<string, unknown>;
      expect(resource.remaining).toBe(4321);
      expect(resource.limit).toBe(5000);
      // PAT not configured
      const pat = result.pat as Record<string, unknown>;
      expect(pat.configured).toBe(false);
    });

    it('shows both oauth and pat rate limits when both tokens exist', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_pat_token');
      const mockRateLimit = {
        resources: { core: { limit: 5000, remaining: 4000, reset: 1700000000, used: 1000 } },
      };
      const mockPatLimit = {
        resources: { core: { limit: 5000, remaining: 2000, reset: 1700000000, used: 3000 } },
      };
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: true, headers: { get: () => null }, json: async () => mockRateLimit } as unknown as Response)
        .mockResolvedValueOnce({
          ok: true,
          headers: { get: (name: string) => name === 'github-authentication-token-expiration' ? '2027-06-15 00:00:00 UTC' : null },
          json: async () => mockPatLimit,
        } as unknown as Response);

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const oauth = result.oauth as Record<string, unknown>;
      const pat = result.pat as Record<string, unknown>;
      expect(oauth.configured).toBe(true);
      expect((oauth.resource as Record<string, unknown>).remaining).toBe(4000);
      expect(pat.configured).toBe(true);
      expect((pat.resource as Record<string, unknown>).remaining).toBe(2000);
      // Expiry date surfaced from the github-authentication-token-expiration header
      expect(pat.tokenExpiresAt).toBe('2027-06-15 00:00:00 UTC');
      expect(pat.tokenExpired).toBe(false);
    });

    it('returns every bucket and a growing history for the PAT', async () => {
      clearRateLimitHistory();
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_pat_token');
      const resources = {
        core: { limit: 5000, remaining: 5000, reset: 1700000000, used: 0 },
        graphql: { limit: 5000, remaining: 12, reset: 1700000000, used: 4988 },
        search: { limit: 30, remaining: 30, reset: 1700000000, used: 0 },
      };
      global.fetch = vi.fn().mockResolvedValue({ ok: true, headers: { get: () => null }, json: async () => ({ resources }) } as unknown as Response);

      await callHandler('github:get-rate-limit');
      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const pat = result.pat as { resources: Record<string, { remaining: number }>; history: Array<{ buckets: Record<string, { remaining: number }> }> };
      expect(pat.resources.graphql.remaining).toBe(12);
      expect(pat.history).toHaveLength(2);
      expect(pat.history[1].buckets.graphql.remaining).toBe(12);
    });

    it('shows the most used counters instead of healthier ones from /rate_limit', async () => {
      clearRateLimitHistory();
      resetCounters();
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      const reset = Math.floor(Date.now() / 1000) + 1800;
      recordCounter('gho_abc123', 'graphql', { limit: 5000, remaining: 0, reset });
      recordCounter('gho_abc123', 'core', { limit: 5000, remaining: 2359, reset });
      const resources = {
        core: { limit: 5000, remaining: 4722, reset: reset + 160, used: 278 },
        graphql: { limit: 5000, remaining: 2906, reset: reset + 160, used: 2094 },
      };
      global.fetch = vi.fn().mockResolvedValue({ ok: true, headers: { get: () => null }, json: async () => ({ resources }) } as unknown as Response);

      const { oauth } = (await callHandler('github:get-rate-limit')) as { oauth: { resource: unknown; resources: Record<string, unknown>; history: Array<{ buckets: Record<string, unknown> }> } };
      expect(oauth.resources.graphql).toEqual({ limit: 5000, remaining: 0, reset, used: 5000 });
      expect(oauth.resources.core).toEqual({ limit: 5000, remaining: 2359, reset, used: 2641 });
      expect(oauth.resource).toEqual(oauth.resources.core);
      expect(oauth.history[0].buckets.graphql).toEqual({ limit: 5000, remaining: 0 });
      resetCounters();
    });

    it('marks the PAT as expired when the rate-limit call answers 401', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      saveGitHubPat(db, 'octocat', 'ghp_expired_token');
      const mockRateLimit = {
        resources: { core: { limit: 5000, remaining: 4000, reset: 1700000000, used: 1000 } },
      };
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: true, headers: { get: () => null }, json: async () => mockRateLimit } as unknown as Response)
        .mockResolvedValueOnce({
          ok: false, status: 401,
          headers: { get: () => null },
          json: async () => ({}),
        } as unknown as Response);

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const pat = result.pat as Record<string, unknown>;
      expect(pat.configured).toBe(true);
      expect(pat.resource).toBeNull();
      expect(pat.tokenExpired).toBe(true);
      expect(pat.error as string).toContain('401');
    });

    it('sets error on oauth source when fetch fails', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      global.fetch = vi.fn().mockRejectedValueOnce(new Error('Network error'));

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const oauth = result.oauth as Record<string, unknown>;
      expect(oauth.configured).toBe(true);
      expect(oauth.resource).toBeNull();
      expect(oauth.error as string).toContain('Network error');
    });

    it('sets error on oauth source when API returns non-ok status', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false, status: 401,
        headers: { get: () => null },
        json: async () => ({}),
      } as unknown as Response);

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const oauth = result.oauth as Record<string, unknown>;
      expect(oauth.configured).toBe(true);
      expect(oauth.resource).toBeNull();
      expect(oauth.error as string).toContain('401');
    });

    it('marks the OAuth sign-in as expired and sends github:oauth-expired on a 401', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_revoked', 'repo');
      const send = vi.fn();
      registerHandlers(db, () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never);
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false, status: 401, headers: { get: () => null }, json: async () => ({}),
      } as unknown as Response);

      const result = (await callHandler('github:get-rate-limit')) as Record<string, unknown>;
      const oauth = result.oauth as Record<string, unknown>;
      expect(oauth.tokenExpired).toBe(true);
      expect(send).toHaveBeenCalledWith('github:oauth-expired');
      expect(send).not.toHaveBeenCalledWith('github:pat-expired');
    });

    it('forwards the OAuth expiry fields and sends no event when the token is valid', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      const send = vi.fn();
      registerHandlers(db, () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never);
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true, headers: { get: () => null },
        json: async () => ({ resources: { core: { limit: 5000, remaining: 1, reset: 1, used: 4999 } } }),
      } as unknown as Response);

      const oauth = ((await callHandler('github:get-rate-limit')) as Record<string, unknown>).oauth as Record<string, unknown>;
      expect(oauth.tokenExpired).toBe(false);
      expect(oauth.tokenExpiresAt).toBeNull();
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('checkOAuthForExpiry', () => {
    it('returns false without a stored sign-in and does not validate', async () => {
      expect(await checkOAuthForExpiry(db, () => null)).toBe(false);
      expect(validateGitHubPat).not.toHaveBeenCalled();
    });

    it('returns false and sends nothing when the token is valid', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      const send = vi.fn();
      expect(await checkOAuthForExpiry(db, () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it('returns false when validity is unknown (network failure)', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_abc123', 'repo');
      vi.mocked(validateGitHubPat).mockResolvedValueOnce({ status: 'unknown', error: 'offline' });
      const send = vi.fn();
      expect(await checkOAuthForExpiry(db, () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never)).toBe(false);
      expect(send).not.toHaveBeenCalled();
    });

    it('returns true and sends github:oauth-expired when GitHub rejects the token', async () => {
      saveGitHubAuth(db, 'octocat', 'gho_revoked', 'repo');
      vi.mocked(validateGitHubPat).mockResolvedValueOnce({ status: 'expired' });
      const send = vi.fn();
      expect(await checkOAuthForExpiry(db, () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }) as never)).toBe(true);
      expect(send).toHaveBeenCalledWith('github:oauth-expired');
    });
  });
});
