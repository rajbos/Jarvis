// ── Agent of Empires setup ────────────────────────────────────────────────────
// IPC behind the Agent of Empires card on the Setup tab. The token only travels
// from the renderer to here; what goes back says whether there is one.

import type { Database as SqlJsDatabase } from 'sql.js';
import { z } from 'zod';
import { safeHandle, safeHandleValidated } from '../ipc-utils';
import { clearAoeConfig, getAoeConfig, getAoeSettings, resolveAoeInput, saveAoeConfig } from '../../agent/config';
import { checkAoeConnection, type AoeConfig, type AoeSessionStore } from '../../services/aoe-sessions';
import { logger } from '../../services/logger';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import type { AoeConnection, AoeStatus } from '../types';

/** Config row with the last list the Agent of Empires API sent. */
const AOE_SESSIONS_KEY = 'aoe_sessions_v1';

/** The remembered session list, for a sweep that uses `config`. */
export function aoeSessionStore(db: SqlJsDatabase, config: AoeConfig): AoeSessionStore {
  return {
    read: () => getConfigValue(db, AOE_SESSIONS_KEY),
    write: (value) => {
      // The user may have disconnected or changed the address while the sweep was waiting for an answer.
      if (getAoeConfig()?.url === config.url) setConfigValue(db, AOE_SESSIONS_KEY, value);
    },
  };
}

function forgetSessions(db: SqlJsDatabase): void {
  db.run('DELETE FROM config WHERE key = ?', [AOE_SESSIONS_KEY]);
  saveDatabase();
}

async function currentStatus(): Promise<AoeStatus> {
  const { url, hasToken, urlAllowed } = getAoeSettings();
  if (!url) return { state: 'not_configured', url, hasToken };
  if (!urlAllowed) return { state: 'url_not_allowed', url, hasToken };
  const config = getAoeConfig();
  if (!config) return { state: 'token_missing', url, hasToken };
  return { ...(await checkAoeConnection(config)), url, hasToken };
}

const inputSchema = z.tuple([z.string().max(2_000), z.string().max(8_000)]);

/** `refresh` runs a sweep with the settings as they are now. */
export function registerAoeSetupHandlers(db: SqlJsDatabase, refresh: () => Promise<void>): void {
  // Not awaited by the card: a sweep also asks GitHub, and its result is pushed to the window.
  const refreshInBackground = (): void => {
    refresh().catch((err: unknown) => {
      logger.warn('[AoeSessions] refresh after a settings change failed:', err instanceof Error ? err.message : String(err));
    });
  };

  safeHandle('aoe:status', () => currentStatus());

  safeHandleValidated('aoe:test-connection', inputSchema, (_event, url, token): Promise<AoeConnection> =>
    checkAoeConnection(resolveAoeInput(url, token)));

  // Saved without a successful test: the machine is off most of the time.
  safeHandleValidated('aoe:save', inputSchema, (_event, url, token): Promise<AoeStatus> => {
    const { serverChanged } = saveAoeConfig(url, token);
    if (serverChanged) forgetSessions(db);
    refreshInBackground();
    return currentStatus();
  });

  safeHandle('aoe:disconnect', (): Promise<AoeStatus> => {
    clearAoeConfig();
    forgetSessions(db);
    refreshInBackground();
    return currentStatus();
  });
}
