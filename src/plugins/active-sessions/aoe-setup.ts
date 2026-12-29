// ── Agent of Empires setup ────────────────────────────────────────────────────
// IPC behind the Agent of Empires card on the Setup tab. The token only travels
// from the renderer to here; what goes back says whether there is one.

import type { BrowserWindow } from 'electron';
import type { Database as SqlJsDatabase } from 'sql.js';
import { z } from 'zod';
import { safeHandle, safeHandleValidated, safeSend } from '../ipc-utils';
import { clearAoeConfig, getAoeConfig, getAoeSettings, resolveAoeInput, saveAoeConfig } from '../../agent/config';
import { checkAoeConnection, type AoeConfig, type AoeSessionStore } from '../../services/aoe-sessions';
import { parseStartTarget, startAoeMachine, type AoeStartTarget } from '../../services/aoe-start';
import { createAoeVmReader } from '../../services/aoe-vm';
import { logger } from '../../services/logger';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import type { AoeConnection, AoeStatus, AoeVmCosts, AoeVmStatus } from '../types';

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
  const { urlAllowed, ...settings } = getAoeSettings();
  if (!settings.url) return { state: 'not_configured', ...settings };
  if (!urlAllowed) return { state: 'url_not_allowed', ...settings };
  const config = getAoeConfig();
  if (!config) return { state: 'token_missing', ...settings };
  return { ...(await checkAoeConnection(config)), ...settings };
}

function startTarget(): AoeStartTarget | null {
  const { vm, vpn } = getAoeSettings();
  return parseStartTarget(vm, vpn);
}

/** What a click could start, if anything. A value in config.json that is not valid counts: the click then says what is wrong. */
export function aoeStartable(): 'vm' | 'vpn' | undefined {
  const { vm, vpn } = getAoeSettings();
  if (vm) return 'vm';
  return vpn ? 'vpn' : undefined;
}

const vmReader = createAoeVmReader();

/** The VM to report on, or null when none is set up. Throws for a value in config.json that is not valid. */
function configuredVm(): string | null {
  return parseStartTarget(getAoeSettings().vm, undefined)?.vm ?? null;
}

const inputSchema = z.tuple([z.string().max(2_000), z.string().max(8_000)]);
const saveSchema = z.tuple([z.string().max(2_000), z.string().max(8_000), z.string().max(1_000), z.string().max(1_000)]);

/** `refresh` runs a sweep with the settings as they are now. */
export function registerAoeSetupHandlers(db: SqlJsDatabase, getWindow: () => BrowserWindow | null, refresh: () => Promise<void>): void {
  let starting: Promise<AoeStatus> | null = null;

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
  safeHandleValidated('aoe:save', saveSchema, (_event, url, token, vm, vpn): Promise<AoeStatus> => {
    const { serverChanged } = saveAoeConfig(url, token, parseStartTarget(vm, vpn));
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

  // Both only read, from Azure: they also work while the VM or the VPN is off.
  safeHandle('aoe:vm-status', async (): Promise<AoeVmStatus | null> => {
    const vm = configuredVm();
    return vm ? vmReader.status(vm) : null;
  });
  safeHandle('aoe:vm-costs', async (): Promise<AoeVmCosts | null> => {
    const vm = configuredVm();
    return vm ? vmReader.costs(vm) : null;
  });

  const start = async (): Promise<AoeStatus> => {
    const config = getAoeConfig();
    if (!config) throw new Error('Set up the address and the token of Agent of Empires first.');
    const target = startTarget();
    if (!target) throw new Error('Enter the Azure VM or the VPN connection first.');
    const connection = await startAoeMachine(config, target, (step) => safeSend(getWindow(), 'aoe:start-step', step));
    refreshInBackground();
    // The user may have disconnected or changed the address in the meantime.
    if (getAoeConfig()?.url !== config.url) return currentStatus();
    const { url, hasToken, vm, vpn } = getAoeSettings();
    return { ...connection, url, hasToken, ...(vm ? { vm } : {}), ...(vpn ? { vpn } : {}) };
  };
  // Two views have the button: the second click joins the start that is already running.
  safeHandle('aoe:start', (): Promise<AoeStatus> => {
    starting ??= start().finally(() => { starting = null; });
    return starting;
  });
}
