import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { getAoeConfig, getConfigDir, getWebhookRelayConfig, loadConfig, saveConfig } from '../../src/agent/config';
import { logger } from '../../src/services/logger';
import { decrypt, deriveKey, encrypt } from '../../src/storage/encryption';

// ── Helpers ────────────────────────────────────────────────────────────────────

let tmpDir: string;

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-config-test-'));
}

function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── getConfigDir ──────────────────────────────────────────────────────────────

describe('getConfigDir', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    // Restore original env
    process.env.JARVIS_CONFIG_DIR = originalEnv.JARVIS_CONFIG_DIR;
    if (!originalEnv.JARVIS_CONFIG_DIR) delete process.env.JARVIS_CONFIG_DIR;
  });

  it('returns JARVIS_CONFIG_DIR override when set', () => {
    process.env.JARVIS_CONFIG_DIR = '/custom/config/path';
    expect(getConfigDir()).toBe('/custom/config/path');
  });

  it('returns a path ending in "Jarvis" when no override is set', () => {
    delete process.env.JARVIS_CONFIG_DIR;
    const dir = getConfigDir();
    expect(dir.endsWith('Jarvis') || dir.endsWith('Jarvis/')).toBe(true);
  });
});

// ── loadConfig ────────────────────────────────────────────────────────────────

describe('loadConfig', () => {
  beforeEach(() => {
    tmpDir = makeTempDir();
    process.env.JARVIS_CONFIG_DIR = tmpDir;
  });

  afterEach(() => {
    removeDir(tmpDir);
    delete process.env.JARVIS_CONFIG_DIR;
  });

  it('returns defaults when no config file exists', () => {
    const config = loadConfig();
    expect(config.electron.startMinimized).toBe(false);
    expect(config.electron.openAtLogin).toBe(true);
    expect(config.preferences.localRepoSortKey).toBe('name');
    expect(Array.isArray(config.github.scopes)).toBe(true);
  });

  it('merges user config with defaults', () => {
    const configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ electron: { startMinimized: true } }),
      'utf-8',
    );
    const config = loadConfig();
    expect(config.electron.startMinimized).toBe(true);
    // Defaults preserved for other keys
    expect(config.electron.openAtLogin).toBe(true);
  });

  it('allows overriding the github oauthClientId', () => {
    const configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ github: { oauthClientId: 'my-client-id' } }),
      'utf-8',
    );
    const config = loadConfig();
    expect(config.github.oauthClientId).toBe('my-client-id');
    // Scopes should remain from defaults
    expect(config.github.scopes).toContain('repo');
  });

  it('still reads a legacy plaintext bridge.token (deprecated — migration only)', () => {
    const configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ bridge: { token: 'legacy-bridge-token' } }),
      'utf-8',
    );
    const config = loadConfig();
    // Read so the browser bridge can migrate the value into encrypted
    // bridge-token.bin storage; never written by new code.
    expect(config.bridge?.token).toBe('legacy-bridge-token');
  });
});

// ── saveConfig ────────────────────────────────────────────────────────────────

describe('saveConfig', () => {
  beforeEach(() => {
    tmpDir = makeTempDir();
    process.env.JARVIS_CONFIG_DIR = tmpDir;
  });

  afterEach(() => {
    removeDir(tmpDir);
    delete process.env.JARVIS_CONFIG_DIR;
  });

  it('writes config.json to the config directory', () => {
    const config = loadConfig();
    saveConfig(config);
    const configPath = path.join(tmpDir, 'config.json');
    expect(fs.existsSync(configPath)).toBe(true);
  });

  it('persists values that are then read back by loadConfig', () => {
    const config = loadConfig();
    config.electron.startMinimized = true;
    config.preferences.sortByNotifications = true;
    saveConfig(config);

    const reloaded = loadConfig();
    expect(reloaded.electron.startMinimized).toBe(true);
    expect(reloaded.preferences.sortByNotifications).toBe(true);
  });

  it('creates the config directory if it does not exist', () => {
    const nestedDir = path.join(tmpDir, 'nested', 'subdir');
    process.env.JARVIS_CONFIG_DIR = nestedDir;
    const config = loadConfig();
    saveConfig(config);
    expect(fs.existsSync(path.join(nestedDir, 'config.json'))).toBe(true);
  });
});

// ── getAoeConfig ──────────────────────────────────────────────────────────────

describe('getAoeConfig', () => {
  const write = (agentOfEmpires: Record<string, string>): void => {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ agentOfEmpires }), 'utf-8');
  };

  beforeEach(() => {
    tmpDir = makeTempDir();
    vi.stubEnv('JARVIS_CONFIG_DIR', tmpDir);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'aoe-test-key');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeDir(tmpDir);
  });

  it('moves the pasted token to its own encrypted file', () => {
    write({ url: 'http://10.0.0.4:8090/', token: 'aoe-token' });
    expect(getAoeConfig()).toEqual({ url: 'http://10.0.0.4:8090', token: 'aoe-token' });
    expect(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf-8')).not.toContain('aoe-token');
    expect(fs.readdirSync(tmpDir).sort()).toEqual(['aoe-token.bin', 'config.json']);
    expect(getAoeConfig()).toEqual({ url: 'http://10.0.0.4:8090', token: 'aoe-token' });
  });

  it.each(['https://aoe.example.org', 'http://localhost:8090', 'http://192.168.1.4:8090', 'http://172.20.0.4:8090'])('accepts %s', (url) => {
    write({ url, token: 't' });
    expect(getAoeConfig()?.url).toBe(url);
  });

  it.each(['http://aoe.example.org', 'http://8.8.8.8:8090', 'http://10.evil.example', 'http://172.32.0.4', 'ftp://10.0.0.4', 'nonsense'])('refuses to send the token to %s', (url) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    write({ url, token: 't' });
    expect(getAoeConfig()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is off without a url or token', () => {
    write({ url: 'http://10.0.0.4:8090' });
    expect(getAoeConfig()).toBeNull();
    write({});
    expect(getAoeConfig()).toBeNull();
  });
});

// ── getWebhookRelayConfig ─────────────────────────────────────────────────────

describe('getWebhookRelayConfig', () => {
  const url = 'https://relay.example.org/api';
  const configFile = (): string => path.join(tmpDir, 'config.json');
  const tokenFile = (): string => path.join(tmpDir, 'webhook-relay-token.bin');
  const readConfig = (): unknown => JSON.parse(fs.readFileSync(configFile(), 'utf-8'));
  const storedToken = (): string => decrypt(fs.readFileSync(tokenFile(), 'utf-8'), deriveKey('relay-test-key'));
  const writeConfig = (webhookRelay: Record<string, string>): void => {
    fs.writeFileSync(configFile(), JSON.stringify({ webhookRelay, custom: 'kept' }), 'utf-8');
  };

  beforeEach(() => {
    tmpDir = makeTempDir();
    vi.stubEnv('JARVIS_CONFIG_DIR', tmpDir);
    vi.stubEnv('JARVIS_ENCRYPTION_KEY', 'relay-test-key');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeDir(tmpDir);
  });

  it('returns null and writes nothing when the relay has no token', () => {
    writeConfig({ url });
    expect(getWebhookRelayConfig()).toBeNull();
    expect(fs.readdirSync(tmpDir)).toEqual(['config.json']);
  });

  it('migrates a plaintext token to the encrypted file and strips it from config.json', () => {
    writeConfig({ url, token: 'plain-token' });

    expect(getWebhookRelayConfig()).toEqual({ url, token: 'plain-token' });
    expect(readConfig()).toEqual({ webhookRelay: { url }, custom: 'kept' });
    expect(fs.readFileSync(tokenFile(), 'utf-8')).not.toContain('plain-token');
    expect(storedToken()).toBe('plain-token');
    expect(fs.readdirSync(tmpDir).sort()).toEqual(['config.json', 'webhook-relay-token.bin']);

    // Next read comes from the encrypted file
    expect(getWebhookRelayConfig()).toEqual({ url, token: 'plain-token' });
  });

  it('lets a newly pasted token replace the stored one', () => {
    writeConfig({ url, token: 'old-token' });
    getWebhookRelayConfig();
    writeConfig({ url, token: ' new-token ' });

    expect(getWebhookRelayConfig()).toEqual({ url, token: 'new-token' });
    expect(readConfig()).toEqual({ webhookRelay: { url }, custom: 'kept' });
    expect(getWebhookRelayConfig()).toEqual({ url, token: 'new-token' });
  });

  it('keeps the plaintext token when the encrypted copy cannot be written', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    fs.mkdirSync(tokenFile()); // a directory in the way makes the write fail
    writeConfig({ url, token: 'plain-token' });

    expect(getWebhookRelayConfig()).toEqual({ url, token: 'plain-token' });
    expect(readConfig()).toEqual({ webhookRelay: { url, token: 'plain-token' }, custom: 'kept' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('plain-token');
  });

  it('treats an undecryptable token as not configured, logs once and deletes nothing', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const blob = encrypt('lost-token', deriveKey('another-key'));
    fs.writeFileSync(tokenFile(), blob, 'utf-8');
    writeConfig({ url });

    expect(getWebhookRelayConfig()).toBeNull();
    expect(getWebhookRelayConfig()).toBeNull();
    expect(fs.readFileSync(tokenFile(), 'utf-8')).toBe(blob);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('webhook-relay-token.bin');

    // Pasting the token again recovers
    writeConfig({ url, token: 'new-token' });
    expect(getWebhookRelayConfig()).toEqual({ url, token: 'new-token' });
    expect(storedToken()).toBe('new-token');
  });

  it('logs again when the token breaks after having worked', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    writeConfig({ url, token: 'plain-token' });
    getWebhookRelayConfig();
    fs.writeFileSync(tokenFile(), 'garbage', 'utf-8');
    expect(getWebhookRelayConfig()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
