// â”€â”€ Multiple GitHub accounts: listing, Copilot usage/budget, repo mapping â”€â”€â”€â”€
import type { Database as SqlJsDatabase } from 'sql.js';
import { safeHandle } from '../ipc-utils';
import { logger } from '../../services/logger';
import { recordCopilotCredits } from '../copilot-usage/credit-history';
import {
  deleteGitHubAuthFor,
  getPrimaryGitHubLogin,
  loadGitHubAuth,
  loadGitHubPat,
  setPrimaryGitHubLogin,
} from '../../services/github-oauth';
import {
  clearAssignmentsFor,
  deleteHostAccount,
  deleteRepoVisibilityFor,
  listAccounts,
  listAssignments,
  listGhCliAccounts,
  listHostAccounts,
  listLocalReposForSync,
  loadHostAccountPat,
  primaryAccountId,
  resolveAccountForRepo,
  saveHostAccountPat,
  setAssignment,
  syncGitConfigAssignments,
  type AssignmentScope,
} from '../../services/github-accounts';
import {
  DEFAULT_HOST,
  apiBaseForHost,
  hostKey,
  isSupportedHost,
  normalizeHost,
  parseHostKey,
} from '../../services/github-host';
import { getGhCliToken } from '../../services/copilot-usage';
import { isProbeSource, parseProbeRequest, probeEndpoint, summarizeProbeResponse } from '../../services/copilot-probe';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import { fetchAccountCopilotUsage } from '../copilot-usage/account-usage';
import { budgetAlertKey, migrateLegacyAlertKey, notifyBudgetThreshold } from '../copilot-usage/budget-alert';
import { getCopilotBudget } from '../copilot-usage/handler';
import type { GitHubAccountUsage } from '../types';
import { githubRequest } from '../../services/github-api';

const BUDGET_KEY_PREFIX = 'copilot_aic_monthly_budget:';
const LEGACY_BUDGET_KEY = 'copilot_aic_monthly_budget';

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The account's budget: its own setting, else (primary only) the single-account budget. */
export function getAccountBudget(db: SqlJsDatabase, accountId: string, isPrimary: boolean): number | null {
  const raw = getConfigValue(db, BUDGET_KEY_PREFIX + accountId.toLowerCase());
  if (raw !== null && raw !== '') {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return isPrimary ? getCopilotBudget(db) : null;
}

function setAccountBudget(db: SqlJsDatabase, accountId: string, isPrimary: boolean, credits: number | null): void {
  const key = BUDGET_KEY_PREFIX + accountId.toLowerCase();
  if (credits === null) db.run('DELETE FROM config WHERE key = ?', [key]);
  else setConfigValue(db, key, String(credits));
  // The status-bar badge and alerts read the single-account budget â€” keep it in step for the primary account.
  if (isPrimary) {
    if (credits === null) db.run('DELETE FROM config WHERE key = ?', [LEGACY_BUDGET_KEY]);
    else setConfigValue(db, LEGACY_BUDGET_KEY, String(credits));
  }
  saveDatabase();
}

/**
 * Keep the legacy single-account budget key in step with the primary account: the
 * outgoing primary keeps the legacy budget under its own per-account key, and the
 * legacy key takes the incoming primary's configured budget (or is cleared when it
 * has none) — so primary alerts never check against the previous primary's budget.
 */
function reconcileBudgetKeysOnPrimarySwitch(db: SqlJsDatabase, previousPrimaryId: string | null, newPrimaryId: string): void {
  // Same account staying primary (e.g. its Jarvis sign-in removed while its active gh
  // CLI login keeps it primary): the legacy key is still authoritative — don't replace
  // it with an absent or stale per-account value.
  if (!previousPrimaryId || sameId(previousPrimaryId, newPrimaryId)) return;
  const legacy = getConfigValue(db, LEGACY_BUDGET_KEY);
  // The legacy key is authoritative for the outgoing primary at switch time (the
  // Copilot settings setter updates only it), so always sync its own per-account key
  // to that value — or delete the key when the budget was cleared — and never keep a
  // stale value that switching back would resurrect.
  const previousKey = BUDGET_KEY_PREFIX + previousPrimaryId.toLowerCase();
  if (legacy !== null && legacy !== '') setConfigValue(db, previousKey, legacy);
  else db.run('DELETE FROM config WHERE key = ?', [previousKey]);
  const newOwn = getConfigValue(db, BUDGET_KEY_PREFIX + newPrimaryId.toLowerCase());
  if (newOwn !== null && newOwn !== '') setConfigValue(db, LEGACY_BUDGET_KEY, newOwn);
  else db.run('DELETE FROM config WHERE key = ?', [LEGACY_BUDGET_KEY]);
}

/**
 * Drop the data scoped to a removed account: its own budget, the assignments that
 * point at it and the repos it was seen on. The legacy single-account budget key
 * is shared config (it follows whichever account is primary) and is left alone.
 */
export function purgeAccountData(db: SqlJsDatabase, accountId: string): void {
  db.run('DELETE FROM config WHERE key = ?', [BUDGET_KEY_PREFIX + accountId.toLowerCase()]);
  db.run('DELETE FROM config WHERE key = ?', [budgetAlertKey({ id: accountId, isPrimary: false })]);
  clearAssignmentsFor(db, accountId);
  deleteRepoVisibilityFor(db, accountId);
}

/** Month-to-date Copilot usage and budget for every tracked account. */
export async function checkAllAccountsUsage(
  db: SqlJsDatabase,
  now: Date = new Date(),
): Promise<GitHubAccountUsage[]> {
  const ghAccounts = await listGhCliAccounts();
  const accounts = listAccounts(db, ghAccounts);
  const results = await Promise.all(
    accounts.map(async (account) => {
      const viaGh = ghAccounts.some((g) => g.host === account.host && sameId(g.login, account.login));
      const oauth = account.host === DEFAULT_HOST ? loadGitHubAuth(db, account.login) : null;
      const pat = account.host === DEFAULT_HOST ? loadGitHubPat(db, account.login) : loadHostAccountPat(db, account.id);
      const budget = getAccountBudget(db, account.id, account.isPrimary);
      const usage = await fetchAccountCopilotUsage(
        {
          login: account.login,
          apiBase: apiBaseForHost(account.host),
          ghToken: viaGh ? await getGhCliToken(account.login, account.host) : null,
          oauth: oauth ? { accessToken: oauth.accessToken, scopes: oauth.scopes } : null,
          pat,
        },
        budget,
        now,
      );
      return { account, usage };
    }),
  );
  // Re-resolve the primary role and budget after the fetches: a primary switch while
  // the fetches were pending must not combine a stale isPrimary flag with the new
  // primary's budget when sending notifications. primaryAccountId() includes the
  // active-CLI-account fallback, so a CLI-only primary is not demoted here.
  const primaryId = primaryAccountId(db, ghAccounts);
  const resolved = results.map(({ account, usage }) => {
    const isPrimary = !!primaryId && sameId(account.id, primaryId);
    return {
      account: { ...account, isPrimary },
      usage: isPrimary ? { ...usage, budgetCredits: getCopilotBudget(db) } : usage,
    };
  });
  // Every tracked account with a budget gets its own 80%/100% threshold alert, once
  // per month per account. The primary is alerted against the legacy single-account
  // budget — the Copilot settings setter updates only that key, so a per-account key
  // left over from the Accounts panel must not drive the primary's alerts here.
  for (const { account, usage } of resolved) {
    if (!usage.error && usage.configured) {
      notifyBudgetThreshold(db, usage, { id: account.id, login: account.login, isPrimary: account.isPrimary });
    }
  }
  // The primary account's credits are recorded by its own usage check.
  recordCopilotCredits(
    resolved.filter((r) => !r.account.isPrimary).map((r) => ({ id: r.account.id, usage: r.usage })),
    now.getTime(),
  );
  return resolved;
}

/** Check a PAT against a GHE.com host and return the login and avatar it belongs to. */
async function lookupHostUser(host: string, pat: string): Promise<{ login: string; avatarUrl: string | null }> {
  const res = await githubRequest(`${apiBaseForHost(host)}/user`, {
    headers: { Authorization: `Bearer ${pat}`, Accept: 'application/vnd.github+json', 'User-Agent': 'Jarvis-Agent/0.1.0' },
  }, { purpose: 'accounts:lookup-user' });
  if (res.status === 401) throw new Error(`${host} rejected this token (HTTP 401)`);
  if (!res.ok) throw new Error(`Could not read the user on ${host} (HTTP ${res.status})`);
  const user = (await res.json()) as { login?: string; avatar_url?: string };
  if (!user.login) throw new Error(`Unexpected answer from ${host}`);
  return { login: user.login, avatarUrl: user.avatar_url ?? null };
}

function isScope(value: unknown): value is AssignmentScope {
  return value === 'owner' || value === 'repo';
}

export function registerHandlers(db: SqlJsDatabase): void {
  safeHandle('github-accounts:list', async () => {
    const accounts = listAccounts(db, await listGhCliAccounts());
    return { ok: true, accounts, assignments: listAssignments(db) };
  });

  safeHandle('github-accounts:usage', async () => ({ ok: true, usage: await checkAllAccountsUsage(db) }));

  safeHandle('github-accounts:probe', async (_event, accountId: unknown, source: unknown, endpoint: unknown) => {
    if (typeof accountId !== 'string' || !accountId) return { ok: false, error: 'Account is required' };
    if (!isProbeSource(source)) return { ok: false, error: 'Unknown token source' };
    const request = parseProbeRequest(endpoint);
    if (!request.ok) return { ok: false, error: request.error };

    const ghAccounts = await listGhCliAccounts();
    const account = listAccounts(db, ghAccounts).find((a) => sameId(a.id, accountId) || sameId(a.login, accountId));
    if (!account) return { ok: false, error: `Unknown account ${accountId}` };

    let token: string | null;
    if (source === 'gh-cli') {
      const viaGh = ghAccounts.some((g) => g.host === account.host && sameId(g.login, account.login));
      token = viaGh ? await getGhCliToken(account.login, account.host) : null;
    } else if (source === 'oauth') {
      token = account.host === DEFAULT_HOST ? loadGitHubAuth(db, account.login)?.accessToken ?? null : null;
    } else {
      token = account.host === DEFAULT_HOST ? loadGitHubPat(db, account.login) : loadHostAccountPat(db, account.id);
    }
    if (!token) {
      logger.warn(`[copilot-probe] @${account.login} via ${source}: no token available`);
      return { ok: false, error: `@${account.login} has no ${source === 'gh-cli' ? 'GitHub CLI' : source === 'oauth' ? 'Jarvis sign-in' : 'PAT'} token to use` };
    }

    const response = await probeEndpoint(token, request.endpoint, apiBaseForHost(account.host));
    const line = `[copilot-probe] @${account.login} via ${source}: ${summarizeProbeResponse(response)}`;
    if (response.status >= 200 && response.status < 300) logger.info(line);
    else logger.warn(line);
    return { ok: true, response };
  });

  safeHandle('github-accounts:set-budget', async (_event, accountId: unknown, credits: unknown) => {
    if (typeof accountId !== 'string' || !accountId) return { ok: false, error: 'Account is required' };
    if (credits !== null && (typeof credits !== 'number' || !Number.isFinite(credits) || credits < 0)) {
      return { ok: false, error: 'Budget must be a positive number of AI credits' };
    }
    const account = listAccounts(db, await listGhCliAccounts()).find((a) => sameId(a.id, accountId));
    if (!account) return { ok: false, error: `Unknown account ${accountId}` };
    const budget = credits === null || credits === 0 ? null : Math.round(credits);
    setAccountBudget(db, account.id, account.isPrimary, budget);
    return { ok: true, budgetCredits: budget };
  });

  safeHandle('github-accounts:add-host-account', async (_event, host: unknown, pat: unknown) => {
    const h = typeof host === 'string' ? normalizeHost(host) : null;
    if (!h || h === DEFAULT_HOST || !isSupportedHost(h)) {
      return { ok: false, error: 'Enter a GHE.com host such as your-company.ghe.com' };
    }
    if (typeof pat !== 'string' || !pat.trim()) return { ok: false, error: 'A personal access token is required' };
    const user = await lookupHostUser(h, pat.trim());
    const id = saveHostAccountPat(db, h, user.login, pat.trim(), user.avatarUrl);
    saveDatabase();
    logger.info(`[accounts] Added ${id}`);
    return { ok: true, account: id, login: user.login };
  });

  // Replace the PAT of an existing GHE.com account. Unlike add-host-account this refuses a token that belongs
  // to a different user, so a wrong paste can't silently create a second account and leave the old one stale.
  safeHandle('github-accounts:update-host-pat', async (_event, accountId: unknown, pat: unknown) => {
    if (typeof accountId !== 'string' || !accountId) return { ok: false, error: 'Account is required' };
    if (typeof pat !== 'string' || !pat.trim()) return { ok: false, error: 'A personal access token is required' };
    const existing = listHostAccounts(db).find((a) => sameId(a.id, accountId));
    if (!existing) return { ok: false, error: `Unknown GHE.com account ${accountId}` };
    const user = await lookupHostUser(existing.host, pat.trim());
    if (!sameId(user.login, existing.login)) {
      return { ok: false, error: `This token belongs to ${user.login}, but this account is ${existing.login}` };
    }
    saveHostAccountPat(db, existing.host, existing.login, pat.trim(), user.avatarUrl);
    saveDatabase();
    logger.info(`[accounts] Updated PAT for ${existing.id}`);
    return { ok: true, account: existing.id, login: existing.login };
  });

  safeHandle('github-accounts:set-primary', async (_event, login: unknown) => {
    if (typeof login !== 'string') {
      return { ok: false, error: 'Only github.com accounts signed in through Jarvis can be the primary account' };
    }
    // Include the active-CLI-account fallback so a CLI-only primary is migrated too.
    const previousPrimary = primaryAccountId(db, await listGhCliAccounts());
    if (!setPrimaryGitHubLogin(db, login)) {
      return { ok: false, error: 'Only github.com accounts signed in through Jarvis can be the primary account' };
    }
    // Alert history is owned per account: hand any legacy single-account alert state
    // to the previous primary so the switch neither suppresses nor repeats alerts.
    migrateLegacyAlertKey(db, previousPrimary);
    // Budgets follow the primary role too: the promoted account's own budget becomes
    // the legacy key, so primary alerts are not checked against the previous primary's.
    reconcileBudgetKeysOnPrimarySwitch(db, previousPrimary, login);
    saveDatabase();
    return { ok: true };
  });

  safeHandle('github-accounts:remove', async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId) return { ok: false, error: 'Account is required' };
    const ghAccounts = await listGhCliAccounts();
    // A departing primary hands its legacy single-account alert history to its own
    // account key before the sign-in is deleted, so the account that takes over the
    // primary role does not adopt (and thereby lose) that history. primaryAccountId()
    // includes the active-CLI-account fallback, so a CLI-only primary migrates too.
    const wasPrimary = sameId(primaryAccountId(db, ghAccounts) ?? '', accountId);
    if (wasPrimary) migrateLegacyAlertKey(db, accountId);
    if (listHostAccounts(db).some((a) => sameId(a.id, accountId))) deleteHostAccount(db, accountId);
    else deleteGitHubAuthFor(db, accountId);
    // Reconcile the budget keys for the account that takes over the primary role.
    if (wasPrimary) {
      const newPrimary = primaryAccountId(db, ghAccounts);
      if (newPrimary) reconcileBudgetKeysOnPrimarySwitch(db, accountId, newPrimary);
    }
    // An account that is also logged in to the GitHub CLI is still listed — keep its settings.
    const stillListed = listAccounts(db, ghAccounts).some((a) => sameId(a.id, accountId));
    if (!stillListed) purgeAccountData(db, accountId);
    saveDatabase();
    return { ok: true };
  });

  safeHandle('github-accounts:set-assignment', (_event, scope: unknown, key: unknown, login: unknown) => {
    if (!isScope(scope) || typeof key !== 'string' || !key.trim()) return { ok: false, error: 'Invalid assignment' };
    if (login !== null && (typeof login !== 'string' || !login.trim())) return { ok: false, error: 'Invalid account' };
    const { host, rest } = parseHostKey(key.trim().toLowerCase());
    if (!isSupportedHost(host)) return { ok: false, error: 'Unsupported host' };
    const parts = rest.split('/').filter(Boolean);
    if (scope === 'repo' && parts.length !== 2) return { ok: false, error: 'Repository must be owner/repo' };
    if (scope === 'owner' && parts.length !== 1) return { ok: false, error: 'Owner must be a single name' };
    setAssignment(db, scope, hostKey(host, parts.join('/')), login as string | null);
    saveDatabase();
    return { ok: true, assignments: listAssignments(db) };
  });

  safeHandle('github-accounts:sync-git-config', () => {
    const result = syncGitConfigAssignments(db, { localRepos: listLocalReposForSync(db) });
    saveDatabase();
    logger.info(`[accounts] Imported ${result.imported} account assignment(s) from git config`);
    return { ok: true, ...result, assignments: listAssignments(db) };
  });

  safeHandle('github-accounts:resolve-repo', (_event, repoFullName: unknown, host: unknown) => {
    if (typeof repoFullName !== 'string' || !repoFullName.includes('/')) return { ok: false, error: 'Repository must be owner/repo' };
    const h = typeof host === 'string' ? normalizeHost(host) ?? DEFAULT_HOST : DEFAULT_HOST;
    if (!isSupportedHost(h)) return { ok: false, error: 'Unsupported host' };
    return { ok: true, resolved: resolveAccountForRepo(db, hostKey(h, repoFullName), getPrimaryGitHubLogin(db)) };
  });
}
