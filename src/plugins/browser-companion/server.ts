// ── Browser Companion WebSocket bridge server ─────────────────────────────────
// Runs in the Electron main process. The matching browser extension connects
// here via WebSocket and acts as an RPC relay into the user's live browser.
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { BrowserWindow } from 'electron';
import { getConfigDir, loadConfig, saveConfig } from '../../agent/config';
import { decryptSecret, encrypt, getEncryptionKey } from '../../storage/encryption';
import { logger } from '../../services/logger';
import { safeSend } from '../ipc-utils';

const configuredBridgePort = Number.parseInt(process.env.JARVIS_BRIDGE_PORT ?? '', 10);
export const BRIDGE_PORT = Number.isInteger(configuredBridgePort) && configuredBridgePort > 0
  ? configuredBridgePort
  : 35789;
export const BRIDGE_ORIGIN = `ws://localhost:${BRIDGE_PORT}`;

// ── Message types shared with the browser extension ──────────────────────────

export interface BridgeCommand {
  id: string;
  type:
    | 'navigate'
    | 'evaluate'
    | 'extract'
    | 'scroll-extract'
    | 'scrape-stats'
    | 'read-form-fields'
    | 'fetch-ruddr-week-entries'
    | 'ruddr-api-get'
    | 'click'
    | 'fill'
    | 'screenshot'
    | 'list-tabs'
    | 'get-page-content'
    | 'focus-window'
    | 'close-tab';
  tabId?: number;   // omit to use current active tab
  payload: Record<string, unknown>;
}

export interface BridgeResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface BridgeEvent {
  type: 'connected' | 'disconnected' | 'tab-updated' | 'navigation-complete';
  data?: unknown;
}

// ── Security constants ────────────────────────────────────────────────────────

const AUTH_TIMEOUT_MS = 5_000;
const RATE_LIMIT_WINDOW_MS = 10_000;
const RATE_LIMIT_MAX_COMMANDS = 30;
const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:']);

// ── Server state ──────────────────────────────────────────────────────────────

let wss: WebSocketServer | null = null;

/** All connected sockets (authenticated or pending). Used for cleanup only. */
const connectedClients = new Set<WebSocket>();

/** The single authenticated extension socket, or null. */
let authenticatedClient: WebSocket | null = null;

/** Auth handshake timeouts: socket → timer handle. */
const authTimeouts = new Map<WebSocket, ReturnType<typeof setTimeout>>();

/** Rate-limit state per socket. */
const rateLimitMap = new Map<WebSocket, { count: number; windowStart: number }>();

// Pending RPC calls: id → { resolve, reject, timer }
const pending = new Map<
  string,
  { resolve: (val: BridgeResponse) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
>();

let getWindowFn: (() => BrowserWindow | null) | null = null;

// ── Token management ──────────────────────────────────────────────────────────

/** File in the config directory holding the bridge token, encrypted at rest. */
const BRIDGE_TOKEN_FILENAME = 'bridge-token.bin';

function getBridgeTokenFilePath(): string {
  return path.join(getConfigDir(), BRIDGE_TOKEN_FILENAME);
}

/** Persists the token encrypted with the app key (AES-256-GCM) in bridge-token.bin, mode 0600. */
function writeEncryptedBridgeToken(token: string): void {
  const dir = getConfigDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const file = getBridgeTokenFilePath();
  fs.writeFileSync(file, encrypt(token, getEncryptionKey()), { encoding: 'utf-8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600); // writeFileSync's mode only applies when the file is created
  } catch { /* best effort — Windows ignores POSIX mode bits */ }
}

/**
 * Migration helper for the pre-encryption layout: older versions kept the token
 * in plaintext in config.json (`bridge.token`). Returns that legacy value — so
 * already-paired browser extensions keep working — and removes the field from
 * config.json via saveConfig. Returns null when there is nothing to migrate.
 */
function removePlaintextBridgeTokenFromConfig(): string | null {
  const config = loadConfig();
  const legacy = config.bridge?.token;
  if (!legacy) return null;
  const bridge = { ...config.bridge };
  delete bridge.token;
  saveConfig({ ...config, bridge: Object.keys(bridge).length > 0 ? bridge : undefined });
  return legacy;
}

/**
 * Returns the current bridge token, generating and persisting one if none exists.
 * The token authorizes the localhost WebSocket bridge (including an `evaluate`
 * command), so it is stored encrypted at rest in `<configDir>/bridge-token.bin`
 * via the keystore machinery in src/storage/encryption.ts — never in plaintext
 * config.json. A plaintext `bridge.token` left behind by an older version is
 * adopted once (same value, paired extensions keep working) and then removed.
 */
export function getBridgeToken(): string {
  const tokenFile = getBridgeTokenFilePath();
  if (fs.existsSync(tokenFile)) {
    try {
      const { value, stale } = decryptSecret(fs.readFileSync(tokenFile, 'utf-8').trim());
      if (stale) writeEncryptedBridgeToken(value); // re-encrypt under the current key
      removePlaintextBridgeTokenFromConfig(); // drop any lingering plaintext copy
      return value;
    } catch (err) {
      logger.warn(
        '[BrowserBridge] Failed to decrypt bridge-token.bin — falling back to config.json or a new token:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  // Migrate a legacy plaintext token from config.json, else generate a fresh one
  const token = removePlaintextBridgeTokenFromConfig() ?? randomBytes(16).toString('hex');
  writeEncryptedBridgeToken(token);
  return token;
}

/**
 * Generates a fresh token, persists it encrypted, and closes the currently
 * authenticated extension so it must re-pair with the new token.
 */
export function regenerateBridgeToken(): string {
  const token = randomBytes(16).toString('hex');
  writeEncryptedBridgeToken(token);
  removePlaintextBridgeTokenFromConfig(); // in case an old plaintext copy is still around
  // Drop the authenticated client — it will need to re-pair
  if (authenticatedClient) {
    authenticatedClient.close(1008, 'Token rotated');
    authenticatedClient = null;
  }
  rejectAllPending(new Error('Bridge token rotated'));
  safeSend(getWindowFn?.(), 'browser:extension-connected', { count: 0 });
  return token;
}

// ── URL validation ────────────────────────────────────────────────────────────

/**
 * Validates that a URL is safe to navigate to.
 * Only http: and https: schemes are allowed.
 * Throws a descriptive error for blocked URLs.
 */
export function validateNavigateUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: "${url}"`);
  }
  if (!ALLOWED_URL_SCHEMES.has(parsed.protocol)) {
    throw new Error(
      `URL scheme "${parsed.protocol}" is not allowed. Only http: and https: are permitted.`,
    );
  }
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

function checkRateLimit(ws: WebSocket): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ws) ?? { count: 0, windowStart: now };
  if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    entry.count = 1;
    entry.windowStart = now;
  } else {
    entry.count++;
  }
  rateLimitMap.set(ws, entry);
  return entry.count <= RATE_LIMIT_MAX_COMMANDS;
}

// ── Helper: reject all pending calls ─────────────────────────────────────────

function rejectAllPending(err: Error): void {
  for (const [id, entry] of pending) {
    clearTimeout(entry.timer);
    entry.reject(err);
    pending.delete(id);
  }
}

// ── Start / stop ──────────────────────────────────────────────────────────────

export function startBridgeServer(getWindow: () => BrowserWindow | null): void {
  if (wss) return; // already running

  // Ensure a token exists (generates one on first run)
  getBridgeToken();

  getWindowFn = getWindow;

  wss = new WebSocketServer({ port: BRIDGE_PORT, host: '127.0.0.1' });
  let started = false;

  wss.on('listening', () => {
    started = true;
    logger.info(`[BrowserBridge] Listening on ${BRIDGE_ORIGIN}`);
  });

  wss.on('connection', (ws, req) => {
    // Only allow connections from localhost
    const remoteAddr = req.socket.remoteAddress ?? '';
    if (remoteAddr !== '127.0.0.1' && remoteAddr !== '::1' && remoteAddr !== '::ffff:127.0.0.1') {
      ws.close(1008, 'Forbidden');
      return;
    }

    connectedClients.add(ws);
    logger.debug('[BrowserBridge] Client connecting (pending auth). Total sockets:', connectedClients.size);

    // Start auth timeout — client must authenticate within AUTH_TIMEOUT_MS
    const authTimer = setTimeout(() => {
      if (authTimeouts.has(ws)) {
        logger.warn('[BrowserBridge] Auth timeout — closing unauthenticated socket');
        authTimeouts.delete(ws);
        ws.close(1008, 'Authentication timeout');
      }
    }, AUTH_TIMEOUT_MS);
    authTimeouts.set(ws, authTimer);

    ws.on('message', (raw) => {
      // If socket is not yet authenticated, only allow auth messages
      if (ws !== authenticatedClient) {
        handleAuthMessage(ws, raw.toString());
        return;
      }

      // Rate-limit authenticated commands
      if (!checkRateLimit(ws)) {
        logger.warn('[BrowserBridge] Rate limit exceeded');
        // Send error response if the message has an id
        try {
          const msg = JSON.parse(raw.toString()) as { id?: string };
          if (msg.id) {
            ws.send(JSON.stringify({ id: msg.id, ok: false, error: 'Rate limit exceeded' }));
          }
        } catch { /* ignore */ }
        return;
      }

      try {
        const msg = JSON.parse(raw.toString()) as BridgeResponse | BridgeEvent;
        if ('id' in msg) {
          // It's a command response
          const response = msg as BridgeResponse;
          const entry = pending.get(response.id);
          if (entry) {
            clearTimeout(entry.timer);
            pending.delete(response.id);
            entry.resolve(response);
          }
        } else {
          // It's an event from the extension. No renderer listener currently
          // consumes this (see issue #319 dead-IPC cleanup) — nothing to do.
        }
      } catch (e) {
        logger.warn('[BrowserBridge] Bad message from extension:', e);
      }
    });

    ws.on('close', () => {
      // Clean up auth timeout if still pending
      const authTimer = authTimeouts.get(ws);
      if (authTimer) {
        clearTimeout(authTimer);
        authTimeouts.delete(ws);
      }
      connectedClients.delete(ws);
      rateLimitMap.delete(ws);

      if (ws === authenticatedClient) {
        authenticatedClient = null;
        rejectAllPending(new Error('Extension disconnected'));
        logger.info('[BrowserBridge] Authenticated extension disconnected');
        safeSend(getWindowFn?.(), 'browser:extension-connected', { count: 0 });
      }
    });

    ws.on('error', (err) => {
      logger.warn('[BrowserBridge] WebSocket error:', err.message);
    });
  });

  wss.on('error', (err) => {
    logger.error('[BrowserBridge] Server error:', err.message);
    if (!started) {
      try { wss?.close(); } catch { /* ignore */ }
      wss = null;
    }
  });
}

function handleAuthMessage(ws: WebSocket, rawData: string): void {
  let msg: { type?: string; token?: string };
  try {
    msg = JSON.parse(rawData) as { type?: string; token?: string };
  } catch {
    ws.close(1008, 'Invalid message');
    return;
  }

  if (msg.type !== 'auth') {
    // Ignore keep-alive pings during auth window; reject anything else
    if (msg.type !== 'ping') {
      ws.send(JSON.stringify({ type: 'auth-fail', reason: 'auth-required' }));
      ws.close(1008, 'Authentication required');
    }
    return;
  }

  const expected = getBridgeToken();
  if (!msg.token || msg.token !== expected) {
    logger.warn('[BrowserBridge] Bad token from extension — closing');
    ws.send(JSON.stringify({ type: 'auth-fail', reason: 'invalid-token' }));
    ws.close(1008, 'Invalid token');
    return;
  }

  // Token is valid — clear auth timeout
  const authTimer = authTimeouts.get(ws);
  if (authTimer) {
    clearTimeout(authTimer);
    authTimeouts.delete(ws);
  }

  // If another extension was already authenticated, close it first (single-client policy)
  if (authenticatedClient && authenticatedClient !== ws) {
    logger.info('[BrowserBridge] New extension authenticated — replacing previous connection');
    rejectAllPending(new Error('Extension replaced by new connection'));
    authenticatedClient.close(1000, 'Replaced by new connection');
  }

  authenticatedClient = ws;
  ws.send(JSON.stringify({ type: 'auth-ok' }));
  logger.info('[BrowserBridge] Extension authenticated');
  safeSend(getWindowFn?.(), 'browser:extension-connected', { count: 1 });
}

export function stopBridgeServer(): void {
  rejectAllPending(new Error('Bridge server stopping'));
  for (const timer of authTimeouts.values()) clearTimeout(timer);
  authTimeouts.clear();
  authenticatedClient = null;
  connectedClients.clear();
  rateLimitMap.clear();
  wss?.close();
  wss = null;
  getWindowFn = null;
}

export function getBridgeStatus(): { running: boolean; port: number; connectedClients: number } {
  return {
    running: wss !== null,
    port: BRIDGE_PORT,
    connectedClients: authenticatedClient ? 1 : 0,
  };
}

// ── RPC send ──────────────────────────────────────────────────────────────────

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

function nextId(): string {
  return `${Date.now()}-${randomBytes(4).toString('hex')}`;
}

/**
 * Send a command to the connected browser extension and wait for the response.
 * Rejects if no authenticated extension is connected, or if the command times out.
 * Navigate commands are URL-validated before sending.
 * Pass `timeoutMs` to override the default 30s timeout (e.g. for slow scroll-extract).
 */
export function sendCommand(
  command: Omit<BridgeCommand, 'id'>,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
): Promise<BridgeResponse> {
  return new Promise((resolve, reject) => {
    if (!authenticatedClient) {
      reject(new Error('No browser extension connected'));
      return;
    }

    // Centralized URL validation for navigate commands
    if (command.type === 'navigate') {
      const url = command.payload?.url;
      try {
        validateNavigateUrl(typeof url === 'string' ? url : String(url ?? ''));
      } catch (err) {
        reject(err);
        return;
      }
    }

    const id = nextId();
    const full: BridgeCommand = { ...command, id };

    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Browser command timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    pending.set(id, { resolve, reject, timer });

    try {
      authenticatedClient.send(JSON.stringify(full));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(new Error(`Failed to send to extension: ${e instanceof Error ? e.message : String(e)}`));
    }
  });
}
