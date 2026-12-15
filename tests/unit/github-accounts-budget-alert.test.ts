/// <reference path="../../src/types/sql.js.d.ts" />
/**
 * Multi-account Copilot budget alerts — every tracked account with a budget is
 * checked against its own 80%/100% threshold, once per month per account.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import initSqlJs, { Database as SqlJsDatabase } from 'sql.js';
import { getSchema } from '../../src/storage/schema';

const notificationShow = vi.fn();
const notificationArgs: { title: string; body: string }[] = [];

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn(),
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

import { checkAllAccountsUsage, getAccountBudget } from '../../src/plugins/github-accounts/handler';
import { fetchAccountCopilotUsage } from '../../src/plugins/copilot-usage/account-usage';
import { budgetAlertKey, notifyBudgetThreshold } from '../../src/plugins/copilot-usage/budget-alert';
import { saveGitHubAuth, setPrimaryGitHubLogin } from '../../src/services/github-oauth';
import { getConfigValue, setConfigValue } from '../../src/storage/database';
import type { CopilotUsage } from '../../src/plugins/types';

const mockFetch = vi.mocked(fetchAccountCopilotUsage);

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

describe('budgetAlertKey', () => {
  it('uses the legacy key for the primary account and no account, and a per-account key otherwise', () => {
    expect(budgetAlertKey()).toBe(LEGACY_ALERTED);
    expect(budgetAlertKey({ id: 'alice', isPrimary: true })).toBe(LEGACY_ALERTED);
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

  it('writes the legacy key for the primary account and names no account', () => {
    notifyBudgetThreshold(db, makeUsage('alice', 1200, 1000, now), { id: 'alice', login: 'alice', isPrimary: true });
    expect(getConfigValue(db, LEGACY_ALERTED)).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:alice')).toBeNull();
    expect(notificationShow).toHaveBeenCalledTimes(1);
    expect(notificationBodies()[0]).toContain('budget reached');
    expect(notificationBodies()[0]).not.toContain('@alice');
  });

  it('writes a per-account key for a secondary account and names it in the text', () => {
    notifyBudgetThreshold(db, makeUsage('bob', 85, 100, now), { id: 'bob', login: 'bob', isPrimary: false });
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:80');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(notificationBodies()[0]).toContain('for @bob');
    expect(notificationBodies()[0]).toContain('85% of budget');
  });

  it('fires once per threshold per month per account and re-arms next month', () => {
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

  it('stays silent without a budget or under the threshold', () => {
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
    ghAccounts.length = 0;
    usageByLogin.clear();
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(getSchema());
    saveGitHubAuth(db, 'alice', 'tok-alice', 'user');
    saveGitHubAuth(db, 'bob', 'tok-bob', 'user');
    setPrimaryGitHubLogin(db, 'alice');
    // Primary uses the legacy budget key; bob has his own per-account budget.
    setConfigValue(db, 'copilot_aic_monthly_budget', '1000');
    setConfigValue(db, 'copilot_aic_monthly_budget:bob', '100');
    mockFetch.mockImplementation(async (creds, budget, at) => {
      const used = usageByLogin.get(creds.login.toLowerCase()) ?? 0;
      return makeUsage(creds.login, used, budget, at ?? new Date());
    });
  });
  afterEach(() => db.close());

  it('passes each account its own budget to the usage fetch', async () => {
    usageByLogin.set('alice', 10);
    usageByLogin.set('bob', 10);
    const results = await checkAllAccountsUsage(db, now);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const byLogin = new Map(results.map((r) => [r.account.login, r.usage]));
    expect(byLogin.get('alice')?.budgetCredits).toBe(1000);
    expect(byLogin.get('bob')?.budgetCredits).toBe(100);
    expect(getAccountBudget(db, 'bob', false)).toBe(100);
  });

  it('alerts every account over its own threshold, once per month per account', async () => {
    usageByLogin.set('alice', 900); // 90% of 1000 → 80% threshold, primary → legacy key
    usageByLogin.set('bob', 85); // 85% of 100 → 80% threshold, secondary → per-account key

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(notificationBodies().some((b) => b.includes('for @bob'))).toBe(true);
    expect(notificationBodies().some((b) => !b.includes('@'))).toBe(true);
    expect(getConfigValue(db, LEGACY_ALERTED)).toBe('2026-09:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:80');

    // Same month: no account alerts again.
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);

    // Next month the alerts re-arm per account.
    await checkAllAccountsUsage(db, new Date('2026-10-05T00:00:00Z'));
    expect(notificationShow).toHaveBeenCalledTimes(4);
    expect(getConfigValue(db, LEGACY_ALERTED)).toBe('2026-10:80');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-10:80');
  });

  it("does not let one account's alert suppress another's", async () => {
    saveGitHubAuth(db, 'carol', 'tok-carol', 'user');
    setConfigValue(db, 'copilot_aic_monthly_budget:carol', '100');
    usageByLogin.set('alice', 10); // under threshold
    usageByLogin.set('bob', 120); // 120% → 100% threshold
    usageByLogin.set('carol', 90); // 90% → 80% threshold

    await checkAllAccountsUsage(db, now);
    expect(notificationShow).toHaveBeenCalledTimes(2);
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBe('2026-09:100');
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:carol')).toBe('2026-09:80');
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(notificationBodies().filter((b) => b.includes('budget reached')).length).toBe(1);
  });

  it('stays silent for accounts under their threshold or without a budget', async () => {
    saveGitHubAuth(db, 'carol', 'tok-carol', 'user'); // no budget configured
    usageByLogin.set('alice', 100); // 10% of 1000
    usageByLogin.set('bob', 79); // 79% of 100
    usageByLogin.set('carol', 999); // no budget → silent even over any threshold

    const results = await checkAllAccountsUsage(db, now);
    expect(results).toHaveLength(3);
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, LEGACY_ALERTED)).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBeNull();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:carol')).toBeNull();
  });

  it('does not alert for an errored usage reading', async () => {
    usageByLogin.set('bob', 500);
    mockFetch.mockImplementation(async (creds, budget, at) => {
      const usage = makeUsage(creds.login, usageByLogin.get(creds.login.toLowerCase()) ?? 0, budget, at ?? new Date());
      return { ...usage, error: 'HTTP 403' };
    });
    await checkAllAccountsUsage(db, now);
    expect(notificationShow).not.toHaveBeenCalled();
    expect(getConfigValue(db, 'copilot_aic_budget_alerted:bob')).toBeNull();
  });
});
