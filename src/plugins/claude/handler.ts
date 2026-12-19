// ── Claude IPC handlers ───────────────────────────────────────────────────────
import { shell } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import type { BrowserWindow } from 'electron';
import { safeHandle } from '../ipc-utils';
import { logger } from '../../services/logger';
import { showSafeNotification } from '../../services/notifications';
import { recordUsageSample } from '../../services/usage-history';
import type { ClaudeRateLimitWindow } from '../types';
import {
  loadClaudeCodeCredentials,
  refreshClaudeToken,
  checkClaudeRateLimit,
  fetchClaudeUsage,
  isTokenPotentiallyUsable,
  generatePkce,
  buildAuthorizeUrl,
  parseAuthorizationCode,
  exchangeCodeForToken,
  type ClaudeCredentials,
  type PkcePair,
  type ClaudeRateLimitProbe,
} from '../../services/claude';
import { getConfigValue, setConfigValue, saveDatabase } from '../../storage/database';
import { encrypt, decryptSecret, getEncryptionKey } from '../../storage/encryption';

// Config keys for the cached (encrypted) copy of refreshed OAuth tokens.
// We never write back to Claude Code's credentials file; refreshed tokens
// are kept here instead.
const KEY_ACCESS = 'claude_access_token_enc';
const KEY_REFRESH = 'claude_refresh_token_enc';
const KEY_EXPIRES = 'claude_expires_at';
const KEY_SUBSCRIPTION = 'claude_subscription_type';

// Logged once per process: the poll loop would otherwise repeat it every minute.
let warnedUndecryptable = false;

// Tracks token validity transitions so we can log and notify when a previously
// valid token becomes invalid (HTTP 401). null = unknown (first check).
let wasTokenValid: boolean | null = null;

/**
 * Records the outcome of a token probe. Logs and notifies on transitions:
 * - valid → invalid: warn log + user notification
 * - invalid → valid: info log (recovered after re-auth)
 * Returns the current validity state.
 *
 * Only 2xx (success) and 429 (rate-limited but authenticated) confirm validity.
 * 401 confirms invalidity. 5xx and 0 (network/server errors) are inconclusive —
 * the previous state is preserved.
 */
function recordTokenValidity(probe: { status: number; error?: string }): boolean | null {
  // Inconclusive: network error (0) or server error (5xx) — preserve state
  if (probe.status === 0 || (probe.status >= 500 && probe.status < 600)) return wasTokenValid;

  // 2xx = authenticated, 429 = authenticated but rate-limited, 401 = rejected
  const isValid = probe.status !== 401;
  if (wasTokenValid === null) {
    wasTokenValid = isValid;
    logger.info(`[Claude] Initial token validity: ${isValid ? 'valid' : 'invalid (HTTP 401)'}`);
    return wasTokenValid;
  }
  if (wasTokenValid && !isValid) {
    logger.warn('[Claude] Token invalidated (HTTP 401) — re-authentication required');
    showSafeNotification(
      'Jarvis — Claude sign-in expired',
      'Your Claude account connection is no longer valid. Open the Claude panel to sign in again.',
      { tag: '[Claude]' },
    );
    wasTokenValid = false;
    return wasTokenValid;
  }
  if (!wasTokenValid && isValid) {
    logger.info('[Claude] Token valid again after re-authentication');
    wasTokenValid = true;
    return wasTokenValid;
  }
  return wasTokenValid;
}

function loadStoredCredentials(db: SqlJsDatabase): ClaudeCredentials | null {
  const encAccess = getConfigValue(db, KEY_ACCESS);
  if (!encAccess) return null;
  try {
    const encRefresh = getConfigValue(db, KEY_REFRESH);
    const expiresRaw = getConfigValue(db, KEY_EXPIRES);
    const access = decryptSecret(encAccess);
    // A refresh token left over from an older key must not hide a newer access token
    let refresh: { value: string; stale: boolean } | undefined;
    try {
      refresh = encRefresh ? decryptSecret(encRefresh) : undefined;
    } catch {
      refresh = undefined;
    }
    const creds: ClaudeCredentials = {
      accessToken: access.value,
      refreshToken: refresh?.value,
      expiresAt: expiresRaw !== null ? Number(expiresRaw) : undefined,
      subscriptionType: getConfigValue(db, KEY_SUBSCRIPTION) ?? undefined,
    };
    // Recovered with an archived key — move it to the current one
    if (access.stale || refresh?.stale) storeCredentials(db, creds);
    return creds;
  } catch {
    // Keep the ciphertext: it becomes readable again if the key that wrote it
    // turns up (see decryptSecret). Signing in again overwrites it.
    if (!warnedUndecryptable) {
      logger.warn('[Claude] Failed to decrypt stored token — sign in again to reconnect');
      warnedUndecryptable = true;
    }
    return null;
  }
}

function storeCredentials(db: SqlJsDatabase, creds: ClaudeCredentials): void {
  const key = getEncryptionKey();
  setConfigValue(db, KEY_ACCESS, encrypt(creds.accessToken, key));
  if (creds.refreshToken) setConfigValue(db, KEY_REFRESH, encrypt(creds.refreshToken, key));
  if (creds.expiresAt !== undefined) setConfigValue(db, KEY_EXPIRES, String(creds.expiresAt));
  if (creds.subscriptionType) setConfigValue(db, KEY_SUBSCRIPTION, creds.subscriptionType);
  saveDatabase();
}

function clearStoredCredentials(db: SqlJsDatabase): void {
  db.run(`DELETE FROM config WHERE key IN (?, ?, ?, ?)`, [KEY_ACCESS, KEY_REFRESH, KEY_EXPIRES, KEY_SUBSCRIPTION]);
  saveDatabase();
}

/**
 * Resolve a usable access token. Order:
 *   1. cached refreshed token (still valid, or expiry unknown)
 *   2. Claude Code credentials file (still valid, or expiry unknown)
 *   3. refresh via cached refresh token
 *   4. refresh via the file's refresh token (persisted on success)
 *
 * Tokens with a missing/zero expiry are tried anyway — the probe's 401 is the
 * authoritative expiry signal and triggers a refresh + retry.
 */
export async function resolveAccessToken(
  db: SqlJsDatabase,
): Promise<{ token: string; source: 'stored' | 'claude-code'; subscriptionType?: string; expiresAt?: number } | null> {
  const stored = loadStoredCredentials(db);
  if (stored && isTokenPotentiallyUsable(stored.expiresAt)) {
    return { token: stored.accessToken, source: 'stored', subscriptionType: stored.subscriptionType, expiresAt: stored.expiresAt };
  }

  const fromFile = loadClaudeCodeCredentials();
  if (fromFile && isTokenPotentiallyUsable(fromFile.expiresAt)) {
    return { token: fromFile.accessToken, source: 'claude-code', subscriptionType: fromFile.subscriptionType, expiresAt: fromFile.expiresAt };
  }

  const refreshToken = stored?.refreshToken ?? fromFile?.refreshToken;
  if (refreshToken) {
    const refreshed = await refreshClaudeToken(refreshToken);
    if (refreshed) {
      const creds: ClaudeCredentials = { ...refreshed, subscriptionType: fromFile?.subscriptionType ?? stored?.subscriptionType };
      storeCredentials(db, creds);
      return { token: creds.accessToken, source: 'stored', subscriptionType: creds.subscriptionType, expiresAt: creds.expiresAt };
    }
  }

  return null;
}

/**
 * Resolves a token and probes it, retrying once on 401 with fresh credentials.
 * Shared by the IPC rate-limit handler and the background validity check so
 * both apply the same recovery path before recording validity.
 *
 * Returns null when no token can be resolved (not connected, or refresh failed
 * due to a transient error — not a confirmed rejection).
 */
async function probeTokenWithRetry(
  db: SqlJsDatabase,
): Promise<{ token: string; probe: ClaudeRateLimitProbe } | null> {
  const resolved = await resolveAccessToken(db);
  if (!resolved) return null;

  let token = resolved.token;
  let probe = await checkClaudeRateLimit(token);

  // An expired token can slip past the skew check (clock drift); refresh once and retry.
  if (probe.status === 401) {
    clearStoredCredentials(db);
    const retried = await resolveAccessToken(db);
    if (retried && retried.token !== resolved.token) {
      token = retried.token;
      probe = await checkClaudeRateLimit(token);
    }
  }

  return { token, probe };
}

export function registerHandlers(db: SqlJsDatabase, _getWindow: () => BrowserWindow | null): void {
  // Tracks the previous probe outcome so we can notify once when the limit lifts.
  let wasLimited = false;

  safeHandle('claude:status', async () => {
    try {
      const resolved = await resolveAccessToken(db);
      if (!resolved) {
        const fileExists = loadClaudeCodeCredentials() !== null;
        return {
          connected: false,
          error: fileExists
            ? 'Claude Code credentials found but unusable — open this panel to sign in with your Claude account.'
            : 'Not connected — open this panel to sign in with your Claude account.',
        };
      }
      return {
        connected: true,
        subscriptionType: resolved.subscriptionType,
        expiresAt: resolved.expiresAt,
        source: resolved.source,
      };
    } catch (err) {
      logger.error('[claude] claude:status error:', err);
      return { connected: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  safeHandle('claude:rate-limit', async () => {
    const fetchedAt = new Date().toISOString();
    try {
      const result = await probeTokenWithRetry(db);
      if (!result) {
        return {
          configured: false,
          limited: false,
          resetAt: null,
          retryAfterSec: null,
          fiveHour: null,
          sevenDay: null,
          fetchedAt,
        };
      }

      const { token, probe } = result;
      // Record validity once, after the retry — the final probe outcome is
      // the authoritative signal (avoids false notifications when a retry
      // recovers automatically).
      recordTokenValidity(probe);

      // Extra usage + cloud session credits come from the usage endpoint;
      // a failure there must not hide the rate-limit result.
      const usage = await fetchClaudeUsage(token).catch(() => null);
      if (usage?.error) logger.debug(`[claude] usage fetch failed: ${usage.error}`);

      // Notify once when the rate limit lifts (limited → usable transition).
      // Probes that failed outright (network error, status 0) don't change the
      // tracked state, so the notification still fires on the next good probe.
      if (!probe.error || probe.status !== 0) {
        if (wasLimited && !probe.limited) {
          showSafeNotification('Jarvis', 'Claude rate limit lifted — your Claude account is usable again.', { tag: '[claude]' });
        }
        wasLimited = probe.limited;
      }

      recordClaudeUsage(probe.fiveHour, probe.sevenDay);

      return {
        configured: true,
        limited: probe.limited,
        resetAt: probe.resetAt,
        retryAfterSec: probe.retryAfterSec,
        fiveHour: probe.fiveHour,
        sevenDay: probe.sevenDay,
        extraUsage: usage?.extraUsage ?? null,
        cloudCredits: usage?.cloudCredits ?? null,
        error: probe.error,
        fetchedAt,
      };
    } catch (err) {
      logger.error('[claude] claude:rate-limit error:', err);
      return {
        configured: true,
        limited: false,
        resetAt: null,
        retryAfterSec: null,
        fiveHour: null,
        sevenDay: null,
        error: err instanceof Error ? err.message : String(err),
        fetchedAt,
      };
    }
  });

  safeHandle('claude:disconnect', () => {
    clearStoredCredentials(db);
    return { ok: true };
  });

  // ── OAuth sign-in (PKCE, out-of-band code paste) ──────────────────────────
  let pendingPkce: PkcePair | null = null;

  safeHandle('claude:begin-oauth', () => {
    try {
      pendingPkce = generatePkce();
      const url = buildAuthorizeUrl(pendingPkce);
      void shell.openExternal(url);
      return { ok: true, authorizeUrl: url };
    } catch (err) {
      pendingPkce = null;
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  safeHandle('claude:complete-oauth', async (_event, pastedCode: string) => {
    if (!pendingPkce) {
      return { ok: false, error: 'No sign-in in progress — click "Sign in with Claude" first.' };
    }
    if (typeof pastedCode !== 'string') {
      return { ok: false, error: 'Invalid code' };
    }
    const parsed = parseAuthorizationCode(pastedCode);
    if (!parsed) {
      return { ok: false, error: 'Empty code — paste the code shown on the Claude page.' };
    }
    if (parsed.state && parsed.state !== pendingPkce.state) {
      return { ok: false, error: 'State mismatch — restart the sign-in and paste the latest code.' };
    }
    const tokens = await exchangeCodeForToken(parsed.code, pendingPkce.verifier, parsed.state ?? pendingPkce.state);
    if (!tokens) {
      return { ok: false, error: 'Token exchange failed — the code may have expired. Try signing in again.' };
    }
    pendingPkce = null;
    const creds: ClaudeCredentials = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || undefined,
      expiresAt: tokens.expiresAt,
    };
    storeCredentials(db, creds);
    return { ok: true };
  });
}

/**
 * Probes the Claude token and records validity transitions (logging + notification).
 * Called by the background task scheduler for periodic token health checks.
 * Uses the same recovery/retry path as the IPC rate-limit handler.
 * Returns a summary of the probe outcome.
 */
export async function checkClaudeTokenValidity(
  db: SqlJsDatabase,
): Promise<{ configured: boolean; valid: boolean | null; limited: boolean; error?: string }> {
  const result = await probeTokenWithRetry(db);
  if (!result) {
    // No token could be resolved — this may be a transient failure (network,
    // refresh error) or an intentional disconnect, not a confirmed rejection.
    // Preserve the previous validity state; only a confirmed 401 from a probe
    // should mark the token invalid.
    return { configured: false, valid: wasTokenValid, limited: false, error: 'No usable token' };
  }
  const valid = recordTokenValidity(result.probe);
  return {
    configured: true,
    valid,
    limited: result.probe.limited,
    error: result.probe.error,
  };
}

/** Store the windows' utilization (as % used) for the status-bar history dialog. */
function recordClaudeUsage(fiveHour: ClaudeRateLimitWindow | null, sevenDay: ClaudeRateLimitWindow | null): void {
  const series: Record<string, { value: number; limit: number }> = {};
  for (const [name, win] of [['five_hour', fiveHour], ['seven_day', sevenDay]] as const) {
    if (win?.utilization != null) series[name] = { value: Math.round(win.utilization * 1000) / 10, limit: 100 };
    else if (win?.limited) series[name] = { value: 100, limit: 100 };
  }
  recordUsageSample('claude', { at: Date.now(), series });
}
