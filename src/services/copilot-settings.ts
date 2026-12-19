// ── Copilot settings for a repo and for this machine ─────────────────────────
// GitHub has no API for Copilot Memory or Copilot Dreaming (user, repo or org
// level): those live only in the GitHub UI, so the renderer links to them.
// What can be read:
//   - the repo's Copilot cloud agent configuration
//       GET /repos/{owner}/{repo}/copilot/cloud-agent/configuration (preview)
//   - the local memory switches of the Copilot clients on this machine:
//       Copilot CLI  ~/.copilot/settings.json (or config.json)  "memory"
//                    on by default in interactive sessions
//       VS Code      <APPDATA>/Code[ - Insiders]/User/settings.json
//                    "chat.copilot.memory.enabled", off by default
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { githubRequest } from './github-api';
import { GitHubRateLimitError } from './github-fetch';
import { apiBaseForHost } from './github-host';
import type { CopilotCloudAgentConfig, CopilotLocalMemorySetting, CopilotRepoSettingsResult } from '../plugins/types';

// ── JSON with comments ───────────────────────────────────────────────────────

/**
 * Parse JSON that may hold `//` and `/* *\/` comments and trailing commas
 * (VS Code settings, Copilot CLI config). Comment markers inside strings are
 * kept. Throws on anything still invalid afterwards.
 */
export function parseJsonc(text: string): unknown {
  // Pass 1: drop comments; strings are copied verbatim.
  const tokens: Array<{ str: boolean; text: string }> = [];
  let plain = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      tokens.push({ str: false, text: plain });
      plain = '';
      tokens.push({ str: true, text: text.slice(i, j + 1) });
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      plain += ch;
      i++;
    }
  }
  tokens.push({ str: false, text: plain });
  // Pass 2: drop trailing commas outside strings. With comments gone, a comma
  // and the bracket that closes after it always sit in the same plain run.
  return JSON.parse(tokens.map((t) => (t.str ? t.text : t.text.replace(/,(\s*[}\]])/g, '$1'))).join(''));
}

// ── Local client settings ────────────────────────────────────────────────────

export interface LocalMemoryOptions {
  homeDir?: string;
  /** Copilot CLI config directory; defaults to $COPILOT_HOME, else <home>/.copilot. */
  copilotHome?: string;
  /** Windows %APPDATA%; VS Code user settings live under it. */
  appDataDir?: string | null;
}

async function readJsoncFile(file: string): Promise<{ found: boolean; data: Record<string, unknown> | null; error?: string }> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    // Only a missing file means "not there"; an unreadable one is reported as such.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { found: false, data: null };
    return { found: true, data: null, error: `Could not read: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    // Editors on Windows may save UTF-8 with a BOM, which JSON.parse rejects.
    const parsed = parseJsonc(text.replace(/^\uFEFF/, ''));
    return { found: true, data: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null };
  } catch (err) {
    return { found: true, data: null, error: `Could not parse: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/**
 * The memory setting of each Copilot client found on this machine. A client
 * whose settings file is missing is reported with `hasSettingsFile: false` and its
 * default, so the user still sees what applies when they start using it.
 */
export async function readLocalMemorySettings(options: LocalMemoryOptions = {}): Promise<CopilotLocalMemorySetting[]> {
  const home = options.homeDir ?? os.homedir();
  const appData = options.appDataDir === undefined ? (process.env.APPDATA ?? null) : options.appDataDir;
  const results: CopilotLocalMemorySetting[] = [];

  // Copilot CLI: its config directory is $COPILOT_HOME when set (an explicit
  // homeDir, as in tests, pins it under that home instead).
  const cliDir = options.copilotHome
    ?? (options.homeDir === undefined && process.env.COPILOT_HOME ? process.env.COPILOT_HOME : path.join(home, '.copilot'));
  // settings.json is authoritative: the CLI ignores user settings left in
  // config.json. Only a CLI that has no settings.json yet (an older version)
  // still reads them from config.json.
  const settingsFile = path.join(cliDir, 'settings.json');
  const legacyFile = path.join(cliDir, 'config.json');
  let cliFile = settingsFile;
  let read = await readJsoncFile(settingsFile);
  if (!read.found) {
    const legacy = await readJsoncFile(legacyFile);
    if (legacy.found) { cliFile = legacyFile; read = legacy; }
  }
  const cliValue = boolOrNull(read.data?.memory);
  results.push({
    client: 'copilot-cli', label: 'GitHub Copilot CLI', settingKey: 'memory',
    file: cliFile, hasSettingsFile: read.found, value: cliValue, defaultValue: true, effective: cliValue ?? true,
    note: 'Applies to interactive sessions; "copilot -p" runs need --enable-memory.',
    ...(read.error ? { error: read.error } : {}),
  });

  // VS Code (stable and Insiders): settings.json under %APPDATA%.
  if (appData) {
    for (const [flavor, label] of [['Code', 'VS Code'], ['Code - Insiders', 'VS Code Insiders']] as const) {
      const file = path.join(appData, flavor, 'User', 'settings.json');
      const read = await readJsoncFile(file);
      if (!read.found && flavor === 'Code - Insiders') continue; // only show Insiders when it is used
      const value = boolOrNull(read.data?.['chat.copilot.memory.enabled']);
      results.push({
        client: flavor === 'Code' ? 'vscode' : 'vscode-insiders', label, settingKey: 'chat.copilot.memory.enabled',
        file, hasSettingsFile: read.found, value, defaultValue: false, effective: value ?? false,
        ...(read.error ? { error: read.error } : {}),
      });
    }
  }
  return results;
}

// ── Repo cloud agent configuration ───────────────────────────────────────────

function toConfig(body: unknown): CopilotCloudAgentConfig | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const tools = b.enabled_tools && typeof b.enabled_tools === 'object' ? b.enabled_tools as Record<string, unknown> : {};
  const enabledTools: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(tools)) if (typeof v === 'boolean') enabledTools[k] = v;
  const mcp = b.mcp_configuration;
  return {
    hasMcpConfiguration: mcp !== null && mcp !== undefined && !(typeof mcp === 'object' && Object.keys(mcp as object).length === 0),
    enabledTools,
    requireActionsWorkflowApproval: boolOrNull(b.require_actions_workflow_approval),
    firewallEnabled: boolOrNull(b.is_firewall_enabled),
    firewallRecommendedAllowlist: boolOrNull(b.is_firewall_recommended_allowlist_enabled),
    customAllowlistCount: Array.isArray(b.custom_allowlist) ? b.custom_allowlist.length : 0,
    automationsEnabled: boolOrNull(b.is_automations_enabled),
    requireWriteAccessForAutomationTriggers: boolOrNull(b.require_write_access_for_automation_triggers),
  };
}

/** Read the Copilot cloud agent configuration of one repo with `token`. */
export async function fetchCloudAgentConfig(
  token: string,
  host: string,
  repoFullName: string,
): Promise<CopilotRepoSettingsResult> {
  const url = `${apiBaseForHost(host)}/repos/${repoFullName}/copilot/cloud-agent/configuration`;
  try {
    const res = await githubRequest(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }, { purpose: 'copilot-settings:cloud-agent' });
    if (res.status === 404) {
      return { ok: true, repoFullName, host, cloudAgent: null, cloudAgentNote: 'Not available: the repo has no Copilot cloud agent, or this account cannot see its settings.' };
    }
    if (res.status === 403) {
      return { ok: true, repoFullName, host, cloudAgent: null, cloudAgentNote: 'This account may not read the Copilot settings of this repo (needs write access).' };
    }
    if (!res.ok) return { ok: false, error: `GitHub returned ${res.status}` };
    const config = toConfig(await res.json());
    return config
      ? { ok: true, repoFullName, host, cloudAgent: config }
      : { ok: false, error: 'Unexpected response from GitHub' };
  } catch (err) {
    if (err instanceof GitHubRateLimitError) return { ok: false, error: 'GitHub rate limit reached; try again later.' };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
