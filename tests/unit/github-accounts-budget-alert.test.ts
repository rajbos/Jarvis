/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Multi-account Copilot budget alerts — every tracked account with a budget is
 * checked against its own 80%/100% threshold, once per month per account, with
 * alert state owned by the account (not the primary role).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

const notificationShow = vi.fn();
const notificationArgs: { title: string; body: string }[] = [];
const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { handlers.set(channel, handler); }),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  Notification: Object.assign(
    vi.fn().mockImplementation(function (opts: { title: string; body: string }) {
      notificationArgs.push(opts);
      return { show: notificationShow };
    }),
    { isSupported: () => true },
  ),
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
}));

vi.mock('../../src/storage/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/storage/database')>();
  return { ...actual, saveDatabase: vi.fn() };
});

const ghAccounts: { host: string; login: string; active: boolean }[] = [];
vi.mock('../../src/services/github-accounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/github-accounts')>();
  return { ...actual, listGhCliAccounts: vi.fn(async () => ghAccounts) };
});

vi.mock('../../src/plugins/copilot-usage/account-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/plugins/copilot-usage/account-usage')>();
  return { ...actual, fetchAccountCopilotUsage: vi.fn() };
});

import { registerHandlers, checkAllAccountsUsage, getAccountBudget } from '../../src/plugins/github-accounts/handler';
import { fetchAccountCopilotUsage } from '../../src/plugins/copilot-usage/account-usage';
import { budgetAlertKey, notifyBudgetThreshold } from '../../src/plugins/copilot-usage/budget-alert';
import { saveGitHubAuth, setPrimaryGitHubLogin, getPrimaryGitHubLogin } from '../../src/services/github-oauth';
import { getConfigValue, setConfigValue } from '../../src/storage/database';
import type { CopilotUsage } from '../../src/plugins/types';

const mockFetch = vi.mocked(fetchAccountCopilotUsage);

// Each test spins up sql.js and seeds encrypted auth rows; give them room under full-suite worker load.
const slowIt = (name: string, fn: () => void | Promise<void>, timeout = 20000): void => {
  it(name, fn, timeout);
};

const now = new Date('2026-09-16T00:00:00Z');
const LEGACY_ALERTED = 'copilot_aic_budget_alerted';

function makeUsage(login: string, creditsUsed: number, budgetCredits: number | null, at: Date): CopilotUsage {
  return {
    configured: true,
    source: 'oauth',
    login,
    year: at.getUTCFullYear(),
    month: at.getUTCMonth() + 1,
    resetsAt: Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1) / 1000,
    creditsUsed,
    includedCreditsUsed: creditsUsed,
    billedCredits: 0,
    billedAmountUsd: 0,
    byModel: [],
    budgetCredits,
    projectedCredits: null,
    fetchedAt: at.toISOString(),
  };
}

/** creditsUsed per login, served by the mocked per-account fetch */
const usageByLogin = new Map<string, number>();

function notificationBodies(): string[] {
  return notificationArgs.map((a) => a.body);
}

function call(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return handler({}, ...args);
}

describe('budgetAlertKey', () => {
  slowIt('is owned by the account id, with the legacy key only when no id is known', () => {
    expect(budgetAlertKey()).toBe(LEGACY_ALERTED);
    expect(budgetAlertKey({ id: '', isPrimary: true })).toBe(LEGACY_ALERTED);
    expect(budgetAlertKey({ id: 'alice', isPrimary: true })).toBe('copilot_aic_budget_alerted:alice');
    expect(budgetAlertKey({ id: 'Alice-Work', isPrimary: false })).toBe('copilot_aic_budget_alerted:alice-work');
    expect(budgetAlertKey({ id: 'bob@Corp.GHE.com', isPrimary: false })).toBe('copilot_aic_budget_alerted:bob@corp.ghe.com');
  });
});

describe('notifyBudgetThreshold (shared helper)', () => {
  let db: SqlJsDatabase;
  beforeEach(async () => {
    vi.clearAllMocks();
    notificationArgs.length = 0;
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
  });
  afterEach(() => db.close());

  slowIt('writes the primary alert under its own account key and names no account', () => {
    notifyBudgetThreshold(db, makeUsage('alice', 1200, 1000, now), { id: 'alice', login: 'alice', isPrimary: true });
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).toContain('budget reached');
    expect(notificationBodies()[0]).not.toContain('@alice');
  });

  slowIt('writes a per-account key for a secondary account and names it in the text', () => {
    notifyBudgetThreshold(db, makeUsage('bob', 85, 100, now), { id: 'bob', login: 'bob', isPrimary: false });
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:80');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(notificationBodies()[0]).toContain('for @bob');
    expect(notificationBodies()[0]).toContain('85% of budget');
  });

  slowIt('adopts the legacy alert state once for the primary instead of re-alerting, then retires the legacy key', () => {
    setConfigValue(db, LEGACY_ALERTED, '2026-09:100'); // written by an older version
    notifyBudgetThreshold(db, makeUsage('alice', 1200, 1000, now), { id: 'alice', login: 'alice', isPrimary: true });
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
  });

  slowIt('fires once per threshold per month per account and re-arms next month', () => {
    const bob = { id: 'bob', login: 'bob', isPrimary: false };
    notifyBudgetThreshold(db, makeUsage('bob', 85, 100, now), bob);
    notifyBudgetThreshold(db, makeUsage('bob', 90, 100, now), bob);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    notifyBudgetThreshold(db, makeUsage('bob', 120, 100, now), bob);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
    notifyBudgetThreshold(db, makeUsage('bob', 120, 100, new Date('2026-10-05T00:00:00Z')), bob);
    expect(notificationShow).toHaveBeenCalledTimes(3);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-10:100');
  });

  slowIt('stays silent without a budget or under the threshold', () => {
    notifyBudgetThreshold(db, makeUsage('bob', 500, null, now), { id: 'bob', login: 'bob', isPrimary: false });
    notifyBudgetThreshold(db, makeUsage('bob', 79, 100, now), { id: 'bob', login: 'bob', isPrimary: false });
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBeNull();
  });
});

describe('checkAllAccountsUsage budget alerts', () => {
  let db: SqlJsDatabase;
  beforeEach(async () => {
    vi.clearAllMocks();
    notificationArgs.length = 0;
    handlers.clear();
    ghAccounts.length = 0;
    usageByLogin.clear();
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
    saveGitHubAuth(db, 'alice', 'tok-alice', 'user');
    saveGitHubAuth(db, 'bob', 'tok-bob', 'user');
    setPrimaryGitHubLogin(db, 'alice');
    registerHandlers(db);
    // Primary uses the legacy budget key; bob has his own per-account budget.
    setConfigValue(db, 'copilot_aic_monthly_budget', '1000');
    setConfigValue(db, 'copilot_aic_monthly_budget:bob', '100');
    mockFetch.mockImplementation(async (creds, budget, at) => {
      const used = usageByLogin.get(creds.login.toLowerCase()) ?? 0;
      return makeUsage(creds.login, used, budget, at ?? new Date());
    });
  });
  afterEach(() => db.close());

  slowIt('passes each account its own budget to the usage fetch', async () => {
    usageByLogin.set('alice', 10);
    usageByLogin.set('bob', 10);
    const results = await checkAllAccountsUsage(db, now);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const byLogin = new Map(results.map((r) => [r.account.login, r.usage]));
    expect(byLogin.get('alice')?.budgetCredits).toBe(1000);
    expect(byLogin.get('bob')?.budgetCredits).toBe(100);
    expect(getAccountBudget(db, 'bob', false)).toBe(100);
  });

  slowIt('alerts every account over its own threshold, once per month per account', async () => {
    usageByLogin.set('alice', 900); // 90% of 1000 → 80% threshold, primary → own account key
    usageByLogin.set('bob', 85); // 85% of 100 → 80% threshold, secondary → own account key

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(notificationBodies().some((b) => b.includes('for @bob'))).toBe(true);
    expect(notificationBodies().some((b) => !b.includes('@'))).toBe(true);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:80');

    // Same month: no account alerts again.
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);

    // Next month the alerts re-arm per account.
    await checkAllAccountsUsage(db, new Date('2026-10-05T00:00:00Z'));
    expect(notificationShow).toHaveBeenCalledTimes(4);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-10:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-10:80');
  });

  slowIt("does not let one account's alert suppress another's", async () => {
    saveGitHubAuth(db, 'carol', 'tok-carol', 'user');
    setConfigValue(db, 'copilot_aic_monthly_budget:carol', '100');
    usageByLogin.set('alice', 10); // under threshold
    usageByLogin.set('bob', 120); // 120% → 100% threshold
    usageByLogin.set('carol', 90); // 90% → 80% threshold

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:carol')).toBe('2026-09:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBeNull();
    expect(notificationBodies().filter((b) => b.includes('budget reached')).length).toBe(1);
  });

  slowIt('stays silent for accounts under their threshold or without a budget', async () => {
    saveGitHubAuth(db, 'carol', 'tok-carol', 'user'); // no budget configured
    usageByLogin.set('alice', 100); // 10% of 1000
    usageByLogin.set('bob', 79); // 79% of 100
    usageByLogin.set('carol', 999); // no budget → silent even over any threshold

    const results = await checkAllAccountsUsage(db, now);
    expect(results).toHaveLength(3);
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:carol')).toBeNull();
  });

  slowIt('does not alert for an errored usage reading', async () => {
    usageByLogin.set('bob', 500);
    mockFetch.mockImplementation(async (creds, budget, at) => {
      const usage = makeUsage(creds.login, usageByLogin.get(creds.login.toLowerCase()) ?? 0, budget, at ?? new Date());
      return { ...usage, error: 'HTTP 403' };
    });
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBeNull();
  });

  slowIt('alerts the primary against the legacy budget key, not a stale per-account key', async () => {
    // Budget saved via the Accounts panel (writes both keys), then cleared in the
    // Copilot settings (which updates only the legacy key).
    setConfigValue(db, 'copilot_aic_monthly_budget:alice', '100');
    setConfigValue(db, 'copilot_aic_monthly_budget', '100');
    db.run("DELETE FROM config WHERE key = 'copilot_aic_monthly_budget'");
    usageByLogin.set('alice', 150); // over the stale per-account budget of 100
    usageByLogin.set('bob', 150); // 150% of its own 100

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).toContain('for @bob');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBeNull();
  });

  slowIt('keeps alert history account-owned across a primary switch', async () => {
    setConfigValue(db, 'copilot_aic_monthly_budget:alice', '1000');
    usageByLogin.set('alice', 1200); // 120% of 1000 → 100% threshold as primary
    usageByLogin.set('bob', 10);

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');

    // Switch the primary to bob and give bob a budget through the Accounts panel
    // (which also moves the legacy budget key, as it does for any primary).
    expect(await call('github-accounts:set-primary', 'bob')).toEqual({ ok: true });
    expect(getPrimaryGitHubLogin(db)).toBe('bob');
    expect(await call('github-accounts:set-budget', 'bob', 100)).toEqual({ ok: true, budgetCredits: 100 });

    usageByLogin.set('bob', 150); // 150% of 100 as the new primary
    await checkAllAccountsUsage(db, now);
    // bob alerts (not suppressed by alice's history, and as primary his text names no
    // account); alice does not repeat.
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(notificationBodies()[1]).toContain('budget reached');
    expect(notificationBodies()[1]).not.toContain('@');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
  });

  slowIt('moves a legacy alert history to the previous primary on a primary switch', async () => {
    setConfigValue(db, LEGACY_ALERTED, '2026-09:100'); // state written by an older version

    expect(await call('github-accounts:set-primary', 'bob')).toEqual({ ok: true });
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();

    // The new primary is not suppressed by the old primary's history.
    await call('github-accounts:set-budget', 'bob', 100);
    usageByLogin.set('bob', 150);
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
  });

  slowIt('alerts the promoted account against its own budget after a primary switch, without re-saving the budget', async () => {
    // alice is primary with the legacy budget 1000; bob has his own budget of 100.
    usageByLogin.set('alice', 10);
    usageByLogin.set('bob', 90); // 90% of bob's own 100 — silent if checked against alice's 1000

    expect(await call('github-accounts:set-primary', 'bob')).toEqual({ ok: true });
    // The budget keys followed the switch: bob's own budget is now the legacy key and
    // alice keeps 1000 under her own per-account key.
    expect(getConfigValue(db, 'copilot_aic_monthly_budget')).toBe('100');
    expect(getConfigValue(db, 'copilot_aic_monthly_budget:alice')).toBe('1000');

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).toContain('90% of budget');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBeNull();
  });

  slowIt("migrates the departing primary's legacy alert history on remove, even when still listed via the gh CLI", async () => {
    setConfigValue(db, LEGACY_ALERTED, '2026-09:100'); // unadopted legacy entry from an older version
    ghAccounts.push({ host: 'github.com', login: 'alice', active: false }); // still listed via gh CLI

    expect(await call('github-accounts:remove', 'alice')).toEqual({ ok: true });
    // The history moved to alice's own account key and the legacy key is retired, so
    // the account taking over the primary role does not adopt it.
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(getPrimaryGitHubLogin(db)).toBe('bob');
    // Budget keys reconciled for the new primary: bob's own 100 is the legacy budget.
    expect(getConfigValue(db, 'copilot_aic_monthly_budget')).toBe('100');
    expect(getConfigValue(db, 'copilot_aic_monthly_budget:alice')).toBe('1000');

    usageByLogin.set('bob', 150); // 150% of 100 — would stay silent if bob adopted '2026-09:100'
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
  });

  slowIt('re-resolves the primary role after pending fetches when a switch happens mid-flight', async () => {
    usageByLogin.set('alice', 1200); // 120% of her 1000
    usageByLogin.set('bob', 150); // 150% of his own 100
    let switched = false;
    mockFetch.mockImplementation(async (creds, budget, at) => {
      if (!switched && creds.login.toLowerCase() === 'alice') {
        switched = true;
        // Primary switches (via the real handler, which reconciles the budget keys)
        // while the usage fetches are still pending.
        await call('github-accounts:set-primary', 'bob');
      }
      const used = usageByLogin.get(creds.login.toLowerCase()) ?? 0;
      return makeUsage(creds.login, used, budget, at ?? new Date());
    });

    const results = await checkAllAccountsUsage(db, now);
    const byLogin = new Map(results.map((r) => [r.account.login, r]));
    expect(byLogin.get('bob')?.account.isPrimary).toBe(true);
    expect(byLogin.get('alice')?.account.isPrimary).toBe(false);
    // The new primary's budget is the reconciled legacy key (bob's own 100), not the
    // outgoing primary's 1000 — so alice does not get a false 100% alert against 100.
    expect(byLogin.get('bob')?.usage.budgetCredits).toBe(100);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(notificationBodies().some((b) => b.includes('for @alice') && b.includes('budget reached'))).toBe(true);
    expect(notificationBodies().some((b) => !b.includes('@') && b.includes('budget reached'))).toBe(true);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
  });

  slowIt('does not resurrect a cleared primary budget when switching away and back', async () => {
    setConfigValue(db, 'copilot_aic_monthly_budget:alice', '100');
    setConfigValue(db, 'copilot_aic_monthly_budget', '100');
    // Cleared via the Copilot settings setter, which updates only the legacy key.
    db.run("DELETE FROM config WHERE key = 'copilot_aic_monthly_budget'");

    expect(await call('github-accounts:set-primary', 'bob')).toEqual({ ok: true });
    // The outgoing primary's own key is synced to the authoritative legacy value —
    // deleted here because the budget was cleared — not left stale.
    expect(getConfigValue(db, 'copilot_aic_monthly_budget:alice')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_monthly_budget')).toBe('100'); // bob's own budget

    // Switching back does not restore the cleared budget.
    expect(await call('github-accounts:set-primary', 'alice')).toEqual({ ok: true });
    expect(getConfigValue(db, 'copilot_aic_monthly_budget:alice')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_monthly_budget')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_monthly_budget:bob')).toBe('100'); // kept as bob's own
  });

  slowIt('keeps the active CLI account as primary when there is no Jarvis sign-in', async () => {
    // No signed-in accounts: the primary is the active github.com CLI account.
    db.run('DELETE FROM github_auth');
    db.run("DELETE FROM config WHERE key = 'github_primary_login'");
    ghAccounts.push({ host: 'github.com', login: 'alice', active: true });
    ghAccounts.push({ host: 'github.com', login: 'bob', active: false });
    usageByLogin.set('alice', 900); // 90% of the legacy budget 1000
    usageByLogin.set('bob', 10);

    const results = await checkAllAccountsUsage(db, now);
    const byLogin = new Map(results.map((r) => [r.account.login, r]));
    expect(byLogin.get('alice')?.account.isPrimary).toBe(true);
    // Not demoted: alerted as primary against the legacy budget, text names no account.
    expect(byLogin.get('alice')?.usage.budgetCredits).toBe(1000);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).not.toContain('@');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:80');
  });

  slowIt('keeps the legacy budget when a removed sign-in leaves the same account primary via the gh CLI', async () => {
    // The last Jarvis sign-in is removed; alice's active gh CLI login keeps her primary.
    db.run("DELETE FROM github_auth WHERE login = 'bob'");
    ghAccounts.push({ host: 'github.com', login: 'alice', active: true });
    setConfigValue(db, 'copilot_aic_monthly_budget:alice', '100'); // stale per-account value
    // legacy budget stays 1000 from beforeEach — it is authoritative for alice

    expect(await call('github-accounts:remove', 'alice')).toEqual({ ok: true });
    // The reconcile step must not replace the legacy budget with the stale per-account one.
    expect(getConfigValue(db, 'copilot_aic_monthly_budget')).toBe('1000');

    usageByLogin.set('alice', 900); // 90% of 1000
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).not.toContain('@');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBe('2026-09:80');
  });
});
