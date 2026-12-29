import path from 'path';
import fs from 'fs';
import { logger } from '../services/logger';
import { decryptSecret, encrypt, getEncryptionKey } from '../storage/encryption';

export interface JarvisConfig {
  github: {
    oauthClientId: string;
    scopes: string[];
  };
  storage: {
    database: string;
  };
  electron: {
    startMinimized: boolean;
    openAtLogin: boolean;
  };
  preferences: {
    sortByNotifications: boolean;
    localSortByNotifs: boolean;
    localRepoSortKey: 'name' | 'scanned' | 'notifs';
    dashboardDefaultFilter?: 'all' | 'healthy' | 'warnings' | 'notifications' | 'human-notifications' | 'failed-runs';
    dashboardSortMode?: 'attention' | 'local-activity' | 'remote-activity';
    dashboardNotifSort?: 'count' | 'name';
  };
  /** Localhost bridge security settings (browser extension pairing). */
  bridge?: {
    /**
     * Shared secret token required by the browser extension to authenticate.
     * @deprecated The token is stored encrypted at rest in `bridge-token.bin`
     * next to config.json (see src/plugins/browser-companion/server.ts), never
     * in plaintext here. This field is read only to migrate a value written by
     * an older version; it is never written anymore.
     */
    token?: string;
  };
  /**
   * GitHub webhook relay (an Azure Function the user hosts) that Jarvis polls
   * for PR / check changes instead of asking GitHub. See docs/WEBHOOK-RELAY.md.
   */
  webhookRelay?: {
    /** Base URL of the relay, e.g. https://jarvis-relay.azurewebsites.net/api */
    url?: string;
    /**
     * Bearer token the relay expects from Jarvis. Only an inbox: a value pasted
     * here is moved to the encrypted `webhook-relay-token.bin` next to
     * config.json on the next read, and removed from this file.
     */
    token?: string;
  };
  /** The Agent of Empires sessions API. See docs/AGENT-OF-EMPIRES.md. */
  agentOfEmpires?: {
    /** Base URL, e.g. http://10.0.0.4:8090 */
    url?: string;
    /** Only an inbox, like `webhookRelay.token`: moved to the encrypted `aoe-token.bin`. */
    token?: string;
    /** Azure resource ID of the VM that Jarvis may start on a click. */
    vm?: string;
    /** Name of the Windows VPN connection that leads to it. */
    vpn?: string;
  };
}

const DEFAULT_CONFIG: JarvisConfig = {
  github: {
    oauthClientId: '', // Must be set by the user or via a registered GitHub OAuth App
    // `user` (superset of read:user) is needed to read Copilot AI credit billing usage.
    scopes: ['repo', 'read:org', 'user'],
  },
  storage: {
    database: path.join(
      process.env.JARVIS_CONFIG_DIR || path.join(
        process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'),
        'jarvis',
      ),
      'jarvis.db',
    ),
  },
  electron: {
    startMinimized: false,
    openAtLogin: true,
  },
  preferences: {
    sortByNotifications: false,
    localSortByNotifs: false,
    localRepoSortKey: 'name' as const,
  },
};

export function getConfigDir(): string {
  const override = process.env.JARVIS_CONFIG_DIR;
  if (override) return override;
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  return path.join(appData, 'Jarvis');
}

/**
 * Scopes every GitHub OAuth grant must include, even when config.json pins an
 * older scope list. `user` grants read access to the user's billing usage
 * (Copilot AI credits) and supersedes `read:user`.
 */
export const REQUIRED_GITHUB_SCOPES = ['repo', 'read:org', 'user'];

/** Merge configured scopes with the required ones (dropping read:user, which `user` covers). */
export function resolveGitHubScopes(configured: string[]): string[] {
  const merged = new Set([...configured, ...REQUIRED_GITHUB_SCOPES]);
  if (merged.has('user')) merged.delete('read:user');
  return [...merged];
}

export function loadConfig(): JarvisConfig {
  const configPath = path.join(getConfigDir(), 'config.json');

  if (!fs.existsSync(configPath)) {
    return { ...DEFAULT_CONFIG };
  }

  const raw = fs.readFileSync(configPath, 'utf-8');
  const userConfig = JSON.parse(raw) as Partial<JarvisConfig>;

  return {
    ...DEFAULT_CONFIG,
    ...userConfig,
    github: { ...DEFAULT_CONFIG.github, ...userConfig.github },
    storage: { ...DEFAULT_CONFIG.storage, ...userConfig.storage },
    electron: { ...DEFAULT_CONFIG.electron, ...userConfig.electron },
    preferences: { ...DEFAULT_CONFIG.preferences, ...userConfig.preferences },
  };
}

/**
 * A token the user pastes into a section of config.json. That is only an inbox:
 * on the next read it moves to an encrypted file next to config.json.
 */
interface TokenInbox {
  section: 'webhookRelay' | 'agentOfEmpires';
  filename: string;
  logTag: string;
  /** What is off without a readable token, for the log. */
  feature: string;
  /** Settings are read on every poll, so a lasting token problem is logged once. */
  lastWarning: string | null;
}

const RELAY_TOKEN: TokenInbox = {
  section: 'webhookRelay', filename: 'webhook-relay-token.bin', logTag: '[WebhookRelay]', feature: 'the relay', lastWarning: null,
};
const AOE_TOKEN: TokenInbox = {
  section: 'agentOfEmpires', filename: 'aoe-token.bin', logTag: '[AoeSessions]', feature: 'Agent of Empires', lastWarning: null,
};

function warnTokenOnce(inbox: TokenInbox, message: string): void {
  if (message === inbox.lastWarning) return;
  inbox.lastWarning = message;
  logger.warn(`${inbox.logTag} ${message}`);
}

/**
 * Encrypts the token into a temporary file and reads it back. Returns the step
 * that puts it in place of the existing file; throws when the token is not readable.
 */
function stageToken(inbox: TokenInbox, token: string): () => void {
  const file = path.join(getConfigDir(), inbox.filename);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, encrypt(token, getEncryptionKey()), { encoding: 'utf-8', mode: 0o600 });
  if (decryptSecret(fs.readFileSync(tmp, 'utf-8')).value !== token) {
    throw new Error('encrypted token did not read back correctly');
  }
  return () => fs.renameSync(tmp, file);
}

/** Encrypts the token into its file, which is only replaced once the new one is known to be readable. */
function writeToken(inbox: TokenInbox, token: string): void {
  stageToken(inbox, token)();
}

/**
 * The stored token, or null when there is none. Throws when the file cannot be
 * read or decrypted.
 */
function readToken(inbox: TokenInbox): string | null {
  const file = path.join(getConfigDir(), inbox.filename);
  if (!fs.existsSync(file)) return null;
  const { value, stale } = decryptSecret(fs.readFileSync(file, 'utf-8').trim());
  if (stale) {
    try {
      writeToken(inbox, value); // re-encrypt under the current key
    } catch { /* still readable with the archived key; retried on the next read */ }
  }
  return value;
}

/** Removes the token from config.json, unless it changed since `token` was read. */
function stripPlaintextToken(inbox: TokenInbox, token: string): void {
  const configPath = path.join(getConfigDir(), 'config.json');
  const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Partial<JarvisConfig>;
  const section = onDisk[inbox.section];
  if (section?.token?.trim() !== token) return;
  delete section.token;
  fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2), 'utf-8');
}

/** Stores a token pasted into config.json encrypted, then removes the plaintext copy. */
function migratePlaintextToken(inbox: TokenInbox, token: string): void {
  let stored: string | null = null;
  try {
    stored = readToken(inbox);
  } catch { /* unreadable: the pasted token replaces it */ }
  try {
    if (stored !== token) writeToken(inbox, token);
    stripPlaintextToken(inbox, token);
    inbox.lastWarning = null;
  } catch (err) {
    // Not the message: a JSON parse error quotes the file, which holds the token.
    const reason = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.name : 'unknown error');
    warnTokenOnce(inbox, `Could not move ${inbox.section}.token from config.json to ${inbox.filename} (${reason}); using the plaintext value`);
  }
}

/**
 * The token of a section. A plaintext one in config.json always wins: it is
 * either left from before tokens were encrypted or newly pasted by the user.
 * Null when there is no token or the stored one cannot be decrypted.
 */
function resolveToken(inbox: TokenInbox, config: JarvisConfig): string | null {
  const plaintext = config[inbox.section]?.token?.trim();
  if (plaintext) {
    migratePlaintextToken(inbox, plaintext);
    return plaintext;
  }
  try {
    const token = readToken(inbox);
    inbox.lastWarning = null;
    return token;
  } catch (err) {
    warnTokenOnce(
      inbox,
      `Could not read ${inbox.filename} (${err instanceof Error ? err.message : String(err)}); ${inbox.feature} is treated as ` +
      `not configured. Set ${inbox.section}.token in config.json again to replace it`,
    );
    return null;
  }
}

/** The relay settings when both the URL and the token are configured; null otherwise. */
export function getWebhookRelayConfig(config: JarvisConfig = loadConfig()): { url: string; token: string } | null {
  const url = config.webhookRelay?.url?.trim();
  const token = resolveToken(RELAY_TOKEN, config);
  if (!url || !token || !/^https:\/\//i.test(url)) return null;
  return { url, token };
}

/** Plain http is fine on this machine or a private network (a VPN), never over the internet: the token would be readable. */
function isSafeTokenUrl(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'https:') return true;
    return protocol === 'http:' && (hostname === 'localhost' ||
      /^(?:127|10)(?:\.\d+){3}$|^192\.168(?:\.\d+){2}$|^172\.(?:1[6-9]|2\d|3[01])(?:\.\d+){2}$/.test(hostname));
  } catch {
    return false;
  }
}

/** The Agent of Empires API settings when both the URL and the token are configured; null otherwise. */
export function getAoeConfig(config: JarvisConfig = loadConfig()): { url: string; token: string } | null {
  const url = config.agentOfEmpires?.url?.trim().replace(/\/+$/, '');
  if (!url) return null;
  const token = resolveToken(AOE_TOKEN, config);
  if (!token) return null;
  if (!isSafeTokenUrl(url)) {
    warnTokenOnce(AOE_TOKEN, 'agentOfEmpires.url must be https, or http to a private address; Agent of Empires is treated as not configured');
    return null;
  }
  return { url, token };
}

/**
 * config.json as it is on disk, without the defaults, so that writing it back
 * leaves the other settings alone. Never throws the parser's own error: that
 * quotes the file, which may hold a pasted token.
 */
function readRawConfig(): Partial<JarvisConfig> {
  const configPath = path.join(getConfigDir(), 'config.json');
  if (!fs.existsSync(configPath)) return {};
  const raw = fs.readFileSync(configPath, 'utf-8');
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed;
  } catch { /* reported below */ }
  throw new Error('config.json is not valid JSON. Repair that file first.');
}

function writeRawConfig(config: Partial<JarvisConfig>): void {
  fs.mkdirSync(getConfigDir(), { recursive: true });
  fs.writeFileSync(path.join(getConfigDir(), 'config.json'), JSON.stringify(config, null, 2), 'utf-8');
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** What is stored for Agent of Empires, complete or not. The token itself is left out. */
export function getAoeSettings(): { url: string | null; hasToken: boolean; urlAllowed: boolean; vm?: string; vpn?: string } {
  readRawConfig(); // reports a broken file without quoting it
  const config = loadConfig();
  const url = config.agentOfEmpires?.url?.trim().replace(/\/+$/, '') || null;
  const { vm, vpn } = config.agentOfEmpires ?? {};
  return {
    url, hasToken: resolveToken(AOE_TOKEN, config) !== null, urlAllowed: url !== null && isSafeTokenUrl(url),
    ...(vm ? { vm } : {}), ...(vpn ? { vpn } : {}),
  };
}

/**
 * Checks an address and token as typed. Without a token the stored one is used,
 * but only for the address it was stored for: it must not reach another host
 * just because the address was edited. Throws a message for the user.
 */
export function resolveAoeInput(urlInput: string, tokenInput: string): { url: string; token: string } {
  const trimmed = urlInput.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a full address, for example http://10.0.0.4:8090');
  }
  if (!isSafeTokenUrl(trimmed) || parsed.username || parsed.password) {
    throw new Error('Address not allowed: use https, or http to this machine or a private address. Otherwise the token could be read on the way.');
  }
  const url = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');

  const typed = tokenInput.trim();
  if (typed) {
    // Anything else cannot be sent in a header.
    if (!/^[\x21-\x7e]+$/.test(typed)) throw new Error('The token contains spaces or characters that a token cannot have. Copy it again.');
    return { url, token: typed };
  }
  readRawConfig(); // reports a broken file without quoting it
  const config = loadConfig();
  const stored = resolveToken(AOE_TOKEN, config);
  if (!stored) throw new Error('Enter the token.');
  if (originOf(config.agentOfEmpires?.url?.trim() ?? '') !== parsed.origin) {
    throw new Error('Enter the token again: the stored one belongs to another address.');
  }
  return { url, token: stored };
}

/**
 * Stores the address in config.json and the token in its encrypted file. Either
 * both change or neither does, so a new token is never paired with an old address.
 * Returns whether the address now points at another server.
 * `start` is what Jarvis may start, already checked; null removes it.
 */
export function saveAoeConfig(urlInput: string, tokenInput: string, start: { vm: string | null; vpn: string | null } | null): { serverChanged: boolean } {
  const { url, token } = resolveAoeInput(urlInput, tokenInput);
  const before = readRawConfig();
  fs.mkdirSync(getConfigDir(), { recursive: true });
  const commitToken = stageToken(AOE_TOKEN, token);
  const section = { ...before.agentOfEmpires, url };
  delete section.token;
  delete section.vm;
  delete section.vpn;
  if (start?.vm) section.vm = start.vm;
  if (start?.vpn) section.vpn = start.vpn;
  writeRawConfig({ ...before, agentOfEmpires: section });
  try {
    commitToken();
  } catch (err) {
    writeRawConfig(before);
    throw err;
  }
  AOE_TOKEN.lastWarning = null;
  return { serverChanged: originOf(before.agentOfEmpires?.url?.trim() ?? '') !== originOf(url) };
}

/** Removes the Agent of Empires address and token. */
export function clearAoeConfig(): void {
  const config = readRawConfig();
  const file = path.join(getConfigDir(), AOE_TOKEN.filename);
  fs.rmSync(file, { force: true });
  fs.rmSync(`${file}.tmp`, { force: true });
  if (config.agentOfEmpires !== undefined) {
    delete config.agentOfEmpires;
    writeRawConfig(config);
  }
  AOE_TOKEN.lastWarning = null;
}

export function saveConfig(config: JarvisConfig): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const configPath = path.join(configDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
}
