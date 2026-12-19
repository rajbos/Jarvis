import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchCloudAgentConfig, parseJsonc, readLocalMemorySettings } from '../../src/services/copilot-settings';
import { parseGitHubRemoteUrl, repoCopilotSettingsUrl, userCopilotFeaturesUrl } from '../../src/plugins/shared/github-urls';

describe('parseJsonc', () => {
  it('strips line and block comments and trailing commas', () => {
    const text = `// header
{
  /* block */ "a": 1, // trailing
  "b": [1, 2,],
}`;
    expect(parseJsonc(text)).toEqual({ a: 1, b: [1, 2] });
  });

  it('keeps comment markers and ",}" inside strings', () => {
    expect(parseJsonc('{ "url": "https://example.invalid/x", "s": "a,}b /* c */", "q": "say \\"hi\\" // no" }'))
      .toEqual({ url: 'https://example.invalid/x', s: 'a,}b /* c */', q: 'say "hi" // no' });
  });

  it('throws on invalid JSON', () => {
    expect(() => parseJsonc('{ nope }')).toThrow();
  });
});

describe('readLocalMemorySettings', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-copilot-mem-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const home = () => path.join(dir, 'home');
  const appData = () => path.join(dir, 'appdata');
  function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  it('reports defaults when no client has a settings file', async () => {
    const res = await readLocalMemorySettings({ homeDir: home(), appDataDir: appData() });
    expect(res.map((s) => [s.client, s.hasSettingsFile, s.value, s.effective])).toEqual([
      ['copilot-cli', false, null, true],
      ['vscode', false, null, false],
    ]);
  });

  it('reads explicit values, makes settings.json authoritative, and shows Insiders only when present', async () => {
    write(path.join(home(), '.copilot', 'settings.json'), '{ "theme": "auto" }');
    write(path.join(home(), '.copilot', 'config.json'), '// managed\n{ "memory": false, }');
    write(path.join(appData(), 'Code', 'User', 'settings.json'), '\uFEFF{ "chat.copilot.memory.enabled": true }');
    write(path.join(appData(), 'Code - Insiders', 'User', 'settings.json'), '{}');
    const res = await readLocalMemorySettings({ homeDir: home(), appDataDir: appData() });
    const cli = res.find((s) => s.client === 'copilot-cli')!;
    // The CLI ignores user settings left in config.json once settings.json exists.
    expect(cli).toMatchObject({ hasSettingsFile: true, value: null, effective: true });
    expect(cli.file.endsWith('settings.json')).toBe(true);
    expect(res.find((s) => s.client === 'vscode')).toMatchObject({ hasSettingsFile: true, value: true, effective: true });
    expect(res.find((s) => s.client === 'vscode-insiders')).toMatchObject({ hasSettingsFile: true, value: null, effective: false });
  });

  it('falls back to config.json only when there is no settings.json', async () => {
    write(path.join(home(), '.copilot', 'config.json'), '{ "memory": false }');
    const cli = (await readLocalMemorySettings({ homeDir: home(), appDataDir: null }))[0];
    expect(cli).toMatchObject({ hasSettingsFile: true, value: false, effective: false });
    expect(cli.file.endsWith('config.json')).toBe(true);
  });

  it('reads the CLI settings from an explicit Copilot home', async () => {
    const copilotHome = path.join(dir, 'custom-copilot');
    write(path.join(copilotHome, 'settings.json'), '{ "memory": false }');
    const cli = (await readLocalMemorySettings({ homeDir: home(), copilotHome, appDataDir: null }))[0];
    expect(cli).toMatchObject({ hasSettingsFile: true, value: false, effective: false, file: path.join(copilotHome, 'settings.json') });
  });

  it('honors COPILOT_HOME when no home is given', async () => {
    const copilotHome = path.join(dir, 'env-copilot');
    write(path.join(copilotHome, 'settings.json'), '{ "memory": false }');
    vi.stubEnv('COPILOT_HOME', copilotHome);
    try {
      const cli = (await readLocalMemorySettings({ appDataDir: null }))[0];
      expect(cli.file).toBe(path.join(copilotHome, 'settings.json'));
      expect(cli.effective).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports an unreadable settings file instead of treating it as missing', async () => {
    // A directory where the file should be: reading it fails with EISDIR, not ENOENT.
    fs.mkdirSync(path.join(home(), '.copilot', 'settings.json'), { recursive: true });
    const cli = (await readLocalMemorySettings({ homeDir: home(), appDataDir: null }))[0];
    expect(cli.hasSettingsFile).toBe(true);
    expect(cli.error).toMatch(/Could not read/);
  });

  it('reports a parse error without throwing', async () => {
    write(path.join(appData(), 'Code', 'User', 'settings.json'), '{ broken');
    const res = await readLocalMemorySettings({ homeDir: home(), appDataDir: appData() });
    const vs = res.find((s) => s.client === 'vscode')!;
    expect(vs.hasSettingsFile).toBe(true);
    expect(vs.error).toMatch(/Could not parse/);
    expect(vs.effective).toBe(false);
  });

  it('skips VS Code when there is no APPDATA', async () => {
    const res = await readLocalMemorySettings({ homeDir: home(), appDataDir: null });
    expect(res.map((s) => s.client)).toEqual(['copilot-cli']);
  });
});

describe('fetchCloudAgentConfig', () => {
  afterEach(() => vi.unstubAllGlobals());

  function respond(status: number, body: unknown) {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('maps the configuration', async () => {
    const fetchMock = respond(200, {
      mcp_configuration: null,
      enabled_tools: { codeql: true, secret_scanning: false },
      require_actions_workflow_approval: true,
      is_firewall_enabled: true,
      is_firewall_recommended_allowlist_enabled: false,
      custom_allowlist: ['example.invalid'],
      is_automations_enabled: true,
      require_write_access_for_automation_triggers: true,
    });
    const res = await fetchCloudAgentConfig('tok', 'github.com', 'example-org/widgets');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.github.com/repos/example-org/widgets/copilot/cloud-agent/configuration');
    expect(res).toEqual({
      ok: true,
      repoFullName: 'example-org/widgets',
      host: 'github.com',
      cloudAgent: {
        hasMcpConfiguration: false,
        enabledTools: { codeql: true, secret_scanning: false },
        requireActionsWorkflowApproval: true,
        firewallEnabled: true,
        firewallRecommendedAllowlist: false,
        customAllowlistCount: 1,
        automationsEnabled: true,
        requireWriteAccessForAutomationTriggers: true,
      },
    });
  });

  it('turns 404 and 403 into a note, other errors into a failure', async () => {
    respond(404, { message: 'Not Found' });
    const notFound = await fetchCloudAgentConfig('tok', 'github.com', 'example-org/widgets');
    expect(notFound).toMatchObject({ ok: true, cloudAgent: null });
    respond(403, { message: 'Forbidden' });
    expect(await fetchCloudAgentConfig('tok', 'github.com', 'example-org/widgets')).toMatchObject({ ok: true, cloudAgent: null });
    respond(500, { message: 'oops' });
    expect(await fetchCloudAgentConfig('tok', 'github.com', 'example-org/widgets')).toEqual({ ok: false, error: 'GitHub returned 500' });
  });

  it('uses the GHE.com API host', async () => {
    const fetchMock = respond(404, {});
    await fetchCloudAgentConfig('tok', 'acme.ghe.com', 'example-org/widgets');
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.acme.ghe.com/repos/example-org/widgets/copilot/cloud-agent/configuration');
  });
});

describe('Copilot settings URLs', () => {
  it('parses host and owner/repo of GitHub remotes in every form', () => {
    const want = (host: string) => ({ host, fullName: 'example-org/widgets' });
    expect(parseGitHubRemoteUrl('https://github.com/example-org/widgets.git')).toEqual(want('github.com'));
    expect(parseGitHubRemoteUrl('https://user@GitHub.com/example-org/widgets')).toEqual(want('github.com'));
    expect(parseGitHubRemoteUrl('git@acme.ghe.com:example-org/widgets.git')).toEqual(want('acme.ghe.com'));
    expect(parseGitHubRemoteUrl('ssh://git@github.com/example-org/widgets.git')).toEqual(want('github.com'));
    expect(parseGitHubRemoteUrl('ssh://git@acme.ghe.com/example-org/widgets')).toEqual(want('acme.ghe.com'));
    expect(parseGitHubRemoteUrl('https://gitlab.example.invalid/example-org/widgets.git')).toBeNull();
  });

  it('builds settings links per host', () => {
    expect(repoCopilotSettingsUrl('example-org/widgets')).toBe('https://github.com/example-org/widgets/settings/copilot');
    expect(repoCopilotSettingsUrl('example-org/widgets', 'acme.ghe.com')).toBe('https://acme.ghe.com/example-org/widgets/settings/copilot');
    expect(userCopilotFeaturesUrl()).toBe('https://github.com/settings/copilot/features');
  });
});
