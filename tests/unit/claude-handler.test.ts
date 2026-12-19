/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Claude plugin — IPC handler tests.
 *
 * Full-handler pattern: registers only the claude handlers against a real
 * in-memory DB, then invokes captured handlers directly. External OAuth /
 * rate-limit services are mocked so tests stay focused on handler dispatch
 * and the safeHandle failure-wrapping behavior.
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
  shell: {
    openExternal: vi.fn().mockResolvedValue(undefined),
  },
  Notification: Object.assign(vi.fn().mockImplementation(() => ({ show: vi.fn() })), { isSupported: () => true }),
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

vi.mock('../../src/services/claude', () => ({
  loadClaudeCodeCredentials: vi.fn(() => null),
  refreshClaudeToken: vi.fn(),
  checkClaudeRateLimit: vi.fn(),
  fetchClaudeUsage: vi.fn(async () => ({ extraUsage: null, cloudCredits: null })),
  isTokenPotentiallyUsable: vi.fn(() => false),
  generatePkce: vi.fn(() => ({ verifier: 'v', challenge: 'c', state: 's' })),
  buildAuthorizeUrl: vi.fn(() => 'https://example.com/authorize'),
  parseAuthorizationCode: vi.fn(),
  exchangeCodeForToken: vi.fn(),
}));

vi.mock('../../src/services/notifications', () => ({
  showSafeNotification: vi.fn(() => true),
}));

import {
  registerHandlers,
  checkClaudeTokenValidity,
  _resetClaudeTokenValidityForTests,
} from '../../src/plugins/claude/handler';
import {
  loadClaudeCodeCredentials,
  refreshClaudeToken,
  checkClaudeRateLimit,
  isTokenPotentiallyUsable,
  parseAuthorizationCode,
  exchangeCodeForToken,
  type ClaudeRateLimitProbe,
} from '../../src/services/claude';
import { showSafeNotification } from '../../src/services/notifications';

const mockLoadClaudeCodeCredentials = vi.mocked(loadClaudeCodeCredentials);
const mockRefreshClaudeToken = vi.mocked(refreshClaudeToken);
const mockCheckClaudeRateLimit = vi.mocked(checkClaudeRateLimit);
const mockIsTokenPotentiallyUsable = vi.mocked(isTokenPotentiallyUsable);
const mockParseAuthorizationCode = vi.mocked(parseAuthorizationCode);
const mockExchangeCodeForToken = vi.mocked(exchangeCodeForToken);
const mockShowSafeNotification = vi.mocked(showSafeNotification);

function probe(status: number, extra: Partial<ClaudeRateLimitProbe> = {}): ClaudeRateLimitProbe {
  return {
    status,
    limited: status === 429,
    resetAt: null,
    retryAfterSec: null,
    fiveHour: null,
    sevenDay: null,
    ...(status >= 400 && status !== 429 ? { error: `HTTP ${status}` } : {}),
    ...extra,
  };
}

function fileCreds(accessToken: string) {
  return { accessToken, refreshToken: 'refresh-token', expiresAt: Date.now() + 3_600_000 };
}

/** Number of "sign-in expired" notifications shown so far. */
function expiryNotifications(): number {
  return mockShowSafeNotification.mock.calls.filter(([title]) => String(title).includes('sign-in expired')).length;
}

// ── Helper ────────────────────────────────────────────────────────────────────

function callHandler(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler registered for channel "${channel}"`);
  const fakeEvent = { sender: { id: 1, send: vi.fn(), isDestroyed: () => false } };
  return handler(fakeEvent, ...args);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('Claude plugin — IPC handlers', () => {
  let db: SqlJsDatabase;

  beforeEach(async () => {
    process.env.JARVIS_ENCRYPTION_KEY = 'test-encryption-key-claude-handler';
    vi.clearAllMocks();
    handlers.clear();

    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());

    mockLoadClaudeCodeCredentials.mockReturnValue(null);
    mockIsTokenPotentiallyUsable.mockReturnValue(false);
    _resetClaudeTokenValidityForTests();

    registerHandlers(db, () => null);
  });

  afterEach(() => {
    db.close();
  });

  // ── claude:disconnect ────────────────────────────────────────────────────

  describe('claude:disconnect', () => {
    it('returns ok:true', () => {
      const result = callHandler('claude:disconnect');
      expect(result).toEqual({ ok: true });
    });
  });

  // ── claude:status (kept try/catch — different failure shape) ────────────

  describe('claude:status', () => {
    it('reports not connected when no credentials are available', async () => {
      const result = await callHandler('claude:status') as Record<string, unknown>;
      expect(result.connected).toBe(false);
    });
  });

  // ── claude:complete-oauth — migrated to safeHandle, no prior try/catch ──
  // safeHandle now converts a thrown/rejected error into { ok: false, error }
  // instead of letting the IPC invoke call reject in the renderer.

  describe('claude:complete-oauth', () => {
    it('returns error when no sign-in is in progress', async () => {
      const result = await callHandler('claude:complete-oauth', 'some-code');
      expect(result).toEqual({ ok: false, error: 'No sign-in in progress — click "Sign in with Claude" first.' });
    });

    it('resolves { ok: false, error } via safeHandle when exchangeCodeForToken throws unexpectedly', async () => {
      // Put a sign-in in progress first.
      await callHandler('claude:begin-oauth');

      mockParseAuthorizationCode.mockReturnValue({ code: 'abc', state: 's' });
      mockExchangeCodeForToken.mockRejectedValue(new Error('network exploded'));

      const result = await callHandler('claude:complete-oauth', 'pasted-code');
      expect(result).toEqual({ ok: false, error: 'network exploded' });
    });
  });

  // ── Token validity monitoring ────────────────────────────────────────────

  describe('checkClaudeTokenValidity', () => {
    beforeEach(() => {
      mockLoadClaudeCodeCredentials.mockReturnValue(fileCreds('file-token'));
      mockIsTokenPotentiallyUsable.mockReturnValue(true);
    });

    it('reports not configured and does not notify when there are no credentials', async () => {
      mockLoadClaudeCodeCredentials.mockReturnValue(null);
      const result = await checkClaudeTokenValidity(db);
      expect(result).toEqual({ configured: false, valid: null, limited: false });
      expect(mockCheckClaudeRateLimit).not.toHaveBeenCalled();
      expect(expiryNotifications()).toBe(0);
    });

    it('does not notify on an initial 401 or on repeated 401s', async () => {
      mockCheckClaudeRateLimit.mockResolvedValue(probe(401));
      expect((await checkClaudeTokenValidity(db)).valid).toBe(false);
      expect((await checkClaudeTokenValidity(db)).valid).toBe(false);
      expect(expiryNotifications()).toBe(0);
    });

    it('notifies exactly once on a valid → invalid transition', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      expect((await checkClaudeTokenValidity(db)).valid).toBe(true);

      mockCheckClaudeRateLimit.mockResolvedValue(probe(401));
      const result = await checkClaudeTokenValidity(db);
      expect(result.valid).toBe(false);
      // A confirmed 401 is a successful check, not a failed one.
      expect(result.error).toBeUndefined();
      await checkClaudeTokenValidity(db);
      expect(expiryNotifications()).toBe(1);
    });

    it('treats a 429 as authenticated', async () => {
      mockCheckClaudeRateLimit.mockResolvedValue(probe(429));
      const result = await checkClaudeTokenValidity(db);
      expect(result).toMatchObject({ configured: true, valid: true, limited: true });
      expect(result.error).toBeUndefined();
    });

    it('recovers after re-authentication and notifies again on the next invalidation', async () => {
      mockCheckClaudeRateLimit
        .mockResolvedValueOnce(probe(200))
        .mockResolvedValueOnce(probe(401))
        .mockResolvedValueOnce(probe(200))
        .mockResolvedValueOnce(probe(401));
      expect((await checkClaudeTokenValidity(db)).valid).toBe(true);
      expect((await checkClaudeTokenValidity(db)).valid).toBe(false);
      expect((await checkClaudeTokenValidity(db)).valid).toBe(true);
      expect((await checkClaudeTokenValidity(db)).valid).toBe(false);
      expect(expiryNotifications()).toBe(2);
    });

    it.each([0, 400, 403, 404, 503])('preserves the previous state and reports an error for HTTP %i', async (status) => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await checkClaudeTokenValidity(db);

      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(status, status === 0 ? { error: 'fetch failed' } : {}));
      const result = await checkClaudeTokenValidity(db);
      expect(result.valid).toBe(true);
      expect(result.error).toBeTruthy();
      expect(expiryNotifications()).toBe(0);
    });

    it('does not re-arm the notification on an inconclusive probe between 401s', async () => {
      mockCheckClaudeRateLimit
        .mockResolvedValueOnce(probe(200))
        .mockResolvedValueOnce(probe(401))
        .mockResolvedValueOnce(probe(403))
        .mockResolvedValueOnce(probe(503))
        .mockResolvedValueOnce(probe(401));
      for (let i = 0; i < 5; i++) await checkClaudeTokenValidity(db);
      expect(expiryNotifications()).toBe(1);
    });

    it('does not notify when a 401 is recovered by the retry with a fresh token', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await checkClaudeTokenValidity(db);

      // The first lookup returns the stale token, the retry a replacement.
      mockLoadClaudeCodeCredentials
        .mockReturnValueOnce(fileCreds('stale-token'))
        .mockReturnValueOnce(fileCreds('fresh-token'));
      mockCheckClaudeRateLimit.mockImplementation(async (token: string) =>
        probe(token === 'stale-token' ? 401 : 200),
      );

      const result = await checkClaudeTokenValidity(db);
      expect(mockCheckClaudeRateLimit).toHaveBeenCalledWith('stale-token');
      expect(mockCheckClaudeRateLimit).toHaveBeenCalledWith('fresh-token');
      expect(result.valid).toBe(true);
      expect(expiryNotifications()).toBe(0);
    });

    it('marks the token invalid and notifies when the refresh token is rejected', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await checkClaudeTokenValidity(db);

      mockIsTokenPotentiallyUsable.mockReturnValue(false);
      mockRefreshClaudeToken.mockResolvedValue({ outcome: 'rejected' });
      const result = await checkClaudeTokenValidity(db);
      expect(result).toMatchObject({ configured: true, valid: false });
      expect(result.error).toBeUndefined();
      expect(expiryNotifications()).toBe(1);
    });

    it('preserves validity and reports an error when the refresh fails transiently', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await checkClaudeTokenValidity(db);

      mockIsTokenPotentiallyUsable.mockReturnValue(false);
      mockRefreshClaudeToken.mockResolvedValue({ outcome: 'unavailable' });
      const result = await checkClaudeTokenValidity(db);
      expect(result.valid).toBe(true);
      expect(result.error).toBeTruthy();
      expect(expiryNotifications()).toBe(0);
    });

    it('starts monitoring over after a disconnect, so the next 401 does not notify', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await checkClaudeTokenValidity(db);

      callHandler('claude:disconnect');

      mockCheckClaudeRateLimit.mockResolvedValue(probe(401));
      await checkClaudeTokenValidity(db);
      expect(expiryNotifications()).toBe(0);
    });

    it('shares state with the claude:rate-limit handler', async () => {
      mockCheckClaudeRateLimit.mockResolvedValueOnce(probe(200));
      await callHandler('claude:rate-limit');

      mockCheckClaudeRateLimit.mockResolvedValue(probe(401));
      await checkClaudeTokenValidity(db);
      await callHandler('claude:rate-limit');
      expect(expiryNotifications()).toBe(1);
    });
  });
});
