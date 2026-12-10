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

/** File in the config directory holding the webhook relay token, encrypted at rest. */
const RELAY_TOKEN_FILENAME = 'webhook-relay-token.bin';

/** The relay is polled every 30s, so a lasting token problem is logged once, not per poll. */
let lastRelayTokenWarning: string | null = null;

function warnRelayTokenOnce(message: string): void {
  if (message === lastRelayTokenWarning) return;
  lastRelayTokenWarning = message;
  logger.warn(`[WebhookRelay] ${message}`);
}

function getRelayTokenFilePath(): string {
  return path.join(getConfigDir(), RELAY_TOKEN_FILENAME);
}

/**
 * Encrypts the token into webhook-relay-token.bin. The existing file is only
 * replaced once the new one has been read back and decrypted; throws otherwise.
 */
function writeRelayToken(token: string): void {
  const file = getRelayTokenFilePath();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, encrypt(token, getEncryptionKey()), { encoding: 'utf-8', mode: 0o600 });
  if (decryptSecret(fs.readFileSync(tmp, 'utf-8')).value !== token) {
    throw new Error('encrypted token did not read back correctly');
  }
  fs.renameSync(tmp, file);
}

/**
 * The stored token, or null when there is none. Throws when the file cannot be
 * read or decrypted.
 */
function readRelayToken(): string | null {
  const file = getRelayTokenFilePath();
  if (!fs.existsSync(file)) return null;
  const { value, stale } = decryptSecret(fs.readFileSync(file, 'utf-8').trim());
  if (stale) {
    try {
      writeRelayToken(value); // re-encrypt under the current key
    } catch { /* still readable with the archived key; retried on the next read */ }
  }
  return value;
}

/** Removes `webhookRelay.token` from config.json, unless it changed since `token` was read. */
function stripPlaintextRelayToken(token: string): void {
  const configPath = path.join(getConfigDir(), 'config.json');
  const onDisk = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Partial<JarvisConfig>;
  if (onDisk.webhookRelay?.token?.trim() !== token) return;
  delete onDisk.webhookRelay.token;
  fs.writeFileSync(configPath, JSON.stringify(onDisk, null, 2), 'utf-8');
}

/** Stores a token pasted into config.json encrypted, then removes the plaintext copy. */
function migratePlaintextRelayToken(token: string): void {
  let stored: string | null = null;
  try {
    stored = readRelayToken();
  } catch { /* unreadable: the pasted token replaces it */ }
  try {
    if (stored !== token) writeRelayToken(token);
    stripPlaintextRelayToken(token);
    lastRelayTokenWarning = null;
  } catch (err) {
    // Not the message: a JSON parse error quotes the file, which holds the token.
    const reason = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.name : 'unknown error');
    warnRelayTokenOnce(`Could not move webhookRelay.token from config.json to ${RELAY_TOKEN_FILENAME} (${reason}); using the plaintext value`);
  }
}

/**
 * The relay token. A plaintext `webhookRelay.token` in config.json always wins:
 * it is either left from before the token was encrypted or newly pasted by the
 * user. Null when there is no token or the stored one cannot be decrypted.
 */
function resolveRelayToken(plaintext: string | undefined): string | null {
  if (plaintext) {
    migratePlaintextRelayToken(plaintext);
    return plaintext;
  }
  try {
    const token = readRelayToken();
    lastRelayTokenWarning = null;
    return token;
  } catch (err) {
    warnRelayTokenOnce(
      `Could not read ${RELAY_TOKEN_FILENAME} (${err instanceof Error ? err.message : String(err)}); the relay is treated as ` +
      'not configured. Set webhookRelay.token in config.json again to replace it',
    );
    return null;
  }
}

/** The relay settings when both the URL and the token are configured; null otherwise. */
export function getWebhookRelayConfig(config: JarvisConfig = loadConfig()): { url: string; token: string } | null {
  const url = config.webhookRelay?.url?.trim();
  const token = resolveRelayToken(config.webhookRelay?.token?.trim());
  if (!url || !token || !/^https:\/\//i.test(url)) return null;
  return { url, token };
}

export function saveConfig(config: JarvisConfig): void {
  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  const configPath = path.join(configDir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf-8');
}
