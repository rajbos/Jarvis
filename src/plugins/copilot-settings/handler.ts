// ── Copilot settings IPC handlers ────────────────────────────────────────────
// Repo-level Copilot cloud agent configuration and the local memory switches of
// the Copilot clients. Copilot Memory and Dreaming themselves have no GitHub
// API, so the renderer links to their settings pages instead.
import type { Database as SqlJsDatabase } from 'sql.js';
import { z } from 'zod';
import { safeHandle, safeHandleValidated } from '../ipc-utils';
import { accessForRepo, ghCliFallbacks, hostOfRepo } from '../../services/github-repo-access';
import { isSupportedHost, isValidRepoFullName, normalizeHost } from '../../services/github-host';
import { fetchCloudAgentConfig, readLocalMemorySettings } from '../../services/copilot-settings';
import type { CopilotRepoSettingsResult } from '../types';

const repoSchema = z.string().refine(isValidRepoFullName, { message: 'Must be owner/repo' });
const hostSchema = z.string().refine((h) => isSupportedHost(normalizeHost(h)), { message: 'Unsupported GitHub host' }).optional();

/**
 * Cloud agent settings of a repo, read with the account Jarvis uses for that
 * repo; when that account can't see them, the GitHub CLI's logins are tried.
 */
export async function getRepoSettings(db: SqlJsDatabase, repoFullName: string, hostArg?: string): Promise<CopilotRepoSettingsResult> {
  const host = (hostArg && normalizeHost(hostArg)) || hostOfRepo(db, repoFullName);
  const access = await accessForRepo(db, repoFullName, host);
  let result: CopilotRepoSettingsResult | null = null;
  if (access) {
    result = await fetchCloudAgentConfig(access.token, host, repoFullName);
    // Stop at the first real answer; a 403/404 note means "try another account".
    if (!result.ok || result.cloudAgent) return result;
  }
  // GitHub CLI tokens are looked up (one `gh auth token` each) only when needed.
  for (const fallback of await ghCliFallbacks(access, host)) {
    result = await fetchCloudAgentConfig(fallback.token, host, repoFullName);
    if (!result.ok || result.cloudAgent) return result;
  }
  return result ?? { ok: false, error: 'No GitHub account with a token for this repo.' };
}

export function registerHandlers(db: SqlJsDatabase): void {
  safeHandleValidated('copilot-settings:repo', z.tuple([repoSchema, hostSchema]), (_event, repoFullName, host) =>
    getRepoSettings(db, repoFullName, host));

  safeHandle('copilot-settings:local-memory', async () => ({ ok: true, settings: await readLocalMemorySettings() }));
}
