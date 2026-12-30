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
import { fetchAoeRepositories, startAoeSession } from '../../services/aoe-new-session';
import { needsVmCosts, recordVmCosts } from '../../services/aoe-pr-costs';
import { createAoeVmReader } from '../../services/aoe-vm';
import { logger } from '../../services/logger';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import { countChars, MAX_PROMPT_CHARS, MAX_TITLE_CHARS } from './aoe-session-draft';
import type { AoeConnection, AoeRepositories, AoeStartSessionResult, AoeStatus, AoeVmCosts, AoeVmStatus } from '../types';

/** Config row with the last list the Agent of Empires API sent. */
const AOE_SESSIONS_KEY = 'aoe_sessions_v1';
/** Config row with the last repositories it sent, as a JSON array of names. */
const AOE_REPOSITORIES_KEY = 'aoe_repositories_v1';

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

/** Forgets everything that server sent. */
function forgetSessions(db: SqlJsDatabase): void {
  db.run('DELETE FROM config WHERE key IN (?, ?)', [AOE_SESSIONS_KEY, AOE_REPOSITORIES_KEY]);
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

function knownRepositories(db: SqlJsDatabase): string[] {
  try {
    return z.array(z.string()).parse(JSON.parse(getConfigValue(db, AOE_REPOSITORIES_KEY) ?? '[]'));
  } catch {
    return [];
  }
}

function rememberRepositories(db: SqlJsDatabase, repositories: string[]): void {
  const value = JSON.stringify(repositories);
  if (getConfigValue(db, AOE_REPOSITORIES_KEY) === value) return;
  setConfigValue(db, AOE_REPOSITORIES_KEY, value);
  saveDatabase();
}

/** The repositories a session can start in: the last known ones while the machine does not answer. */
async function currentRepositories(db: SqlJsDatabase): Promise<AoeRepositories> {
  const config = getAoeConfig();
  if (!config) return { state: 'not_configured', repositories: [] };
  const found = await fetchAoeRepositories(config);
  // The user may have disconnected or changed the address in the meantime.
  if (getAoeConfig()?.url !== config.url) return currentRepositories(db);
  if (found.state === 'ok' || found.state === 'outdated') {
    const repositories = found.state === 'ok' ? found.repositories : [];
    rememberRepositories(db, repositories);
    return { state: found.state, repositories };
  }
  const startable = found.state === 'offline' ? aoeStartable() : undefined;
  return { ...found, repositories: knownRepositories(db), ...(startable ? { startable } : {}) };
}

const vmReader = createAoeVmReader();

/** The VM to report on, or null when none is set up. Throws for a value in config.json that is not valid. */
function configuredVm(): string | null {
  return parseStartTarget(getAoeSettings().vm, undefined)?.vm ?? null;
}

/** The daily costs, which are also stored for the costs per PR. The reader decides whether to ask Azure. */
async function readVmCosts(db: SqlJsDatabase, vm: string): Promise<AoeVmCosts> {
  const setting = getAoeSettings().vm;
  const costs = await vmReader.costs(vm);
  // The user may have set another VM while Azure was answering.
  if (!costs.error && getAoeSettings().vm === setting) {
    recordVmCosts(db, costs);
    saveDatabase();
  }
  return costs;
}

const HOUR_MS = 60 * 60_000;
let nextCostCheck = 0;

/** Exposed for tests. */
export function resetVmCostCheck(): void {
  nextCostCheck = 0;
}

/**
 * Reads the VM costs for the sweep, so that the costs per PR do not depend on someone hovering the badge.
 * Only when they can say something new about a day with usage. Returns whether there may be new costs. Never rejects.
 */
export async function updateVmCosts(db: SqlJsDatabase): Promise<boolean> {
  try {
    const vm = configuredVm();
    if (!vm || Date.now() < nextCostCheck || !needsVmCosts(db)) return false;
    // Also covers a second sweep during this one, and waits longer than the reader after a failure: nobody is looking.
    nextCostCheck = Date.now() + HOUR_MS;
    return !(await readVmCosts(db, vm)).error;
  } catch (err) {
    logger.warn('[AoeVm] updating the costs failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

const inputSchema = z.tuple([z.string().max(2_000), z.string().max(8_000)]);
const saveSchema = z.tuple([z.string().max(2_000), z.string().max(8_000), z.string().max(1_000), z.string().max(1_000)]);

const startSessionSchema = z.tuple([z.object({
  repository: z.string().max(200),
  // Counted by character, like the API does.
  prompt: z.string().refine((p) => p.trim() !== '', 'Enter a prompt').refine((p) => countChars(p) <= MAX_PROMPT_CHARS, `At most ${MAX_PROMPT_CHARS} characters`),
  title: z.string().trim().refine((t) => countChars(t) <= MAX_TITLE_CHARS, `At most ${MAX_TITLE_CHARS} characters`),
  attemptId: z.uuid(),
})]);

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

  safeHandle('aoe:repositories', () => currentRepositories(db));

  // The only way to start a session: the start dialog calls this after the user confirmed the prompt.
  safeHandleValidated('aoe:start-session', startSessionSchema, async (_event, input): Promise<AoeStartSessionResult> => {
    const config = getAoeConfig();
    if (!config) return { ok: false, error: 'Agent of Empires is not set up (Setup → Agent of Empires).' };
    const repository = knownRepositories(db).find((r) => r.toLowerCase() === input.repository.toLowerCase());
    if (!repository) return { ok: false, error: 'The VM does not have this repository.' };
    const result = await startAoeSession(config, { ...input, repository });
    if (result.ok) logger.info(`[AoeSessions] started session ${result.id} in ${repository}`);
    else logger.warn(`[AoeSessions] starting a session in ${repository} failed: ${result.error}`);
    // Also when it is not certain: the list then shows whether there is a new one.
    if (result.ok || result.uncertain) refreshInBackground();
    return result;
  });

  // Both only read, from Azure: they also work while the VM or the VPN is off.
  safeHandle('aoe:vm-status', async (): Promise<AoeVmStatus | null> => {
    const vm = configuredVm();
    return vm ? vmReader.status(vm) : null;
  });
  safeHandle('aoe:vm-costs', async (): Promise<AoeVmCosts | null> => {
    const vm = configuredVm();
    return vm ? readVmCosts(db, vm) : null;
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
