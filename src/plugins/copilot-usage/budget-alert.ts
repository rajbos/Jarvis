// ── Copilot budget-threshold alerts, shared by the single- and multi-account flows ──
// Lives apart from budget-level.ts (which the renderer imports) because this
// module talks to the database and the OS notification API.
import type { Database as SqlJsDatabase } from 'sql.js';
import { showSafeNotification } from '../../services/notifications';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import type { CopilotUsage } from '../types';

/**
 * Legacy dedupe key of the single-account flow. It used to hold the primary
 * account's alert state; that state now lives under the per-account key, so the
 * legacy key is adopted once (see {@link notifyBudgetThreshold}) and then retired.
 */
const KEY_ALERTED = 'copilot_aic_budget_alerted';
const ALERTED_KEY_PREFIX = 'copilot_aic_budget_alerted:';
export const ALERT_THRESHOLDS = [100, 80];

/** The account a budget alert belongs to. */
export interface BudgetAlertAccount {
  /** Account id: the bare login on github.com, `login@host` on GHE.com; empty when unknown. */
  id: string;
  login?: string;
  isPrimary: boolean;
}

/**
 * Dedupe key for an account's alert state (`YYYY-MM:<threshold>` of the last alert).
 * Every account owns its key — `copilot_aic_budget_alerted:<accountId>` — so one
 * account's alert never suppresses another's and the state survives primary changes.
 * The legacy key is only used when no account id is known.
 */
export function budgetAlertKey(account?: BudgetAlertAccount): string {
  return account && account.id ? `${ALERTED_KEY_PREFIX}${account.id.toLowerCase()}` : KEY_ALERTED;
}

/**
 * Hand the legacy alert history to the account that was primary until now and retire
 * the legacy key, so a primary switch neither suppresses the new primary's alerts with
 * the previous primary's history nor repeats them for the previous one.
 */
export function migrateLegacyAlertKey(db: SqlJsDatabase, previousPrimaryId: string | null): void {
  const legacy = getConfigValue(db, KEY_ALERTED);
  if (legacy === null || legacy === '') return;
  if (previousPrimaryId) {
    const previousKey = budgetAlertKey({ id: previousPrimaryId, isPrimary: false });
    if (getConfigValue(db, previousKey) === null) setConfigValue(db, previousKey, legacy);
  }
  db.run('DELETE FROM config WHERE key = ?', [KEY_ALERTED]);
}

/**
 * Fire an OS notification when the usage crossed a budget threshold (100%, then
 * 80%), at most once per threshold per month per account. Without an account id the
 * legacy key is used and the text names no account; non-primary alerts name the account.
 */
export function notifyBudgetThreshold(db: SqlJsDatabase, usage: CopilotUsage, account?: BudgetAlertAccount): void {
  if (usage.budgetCredits === null || usage.budgetCredits <= 0) return;
  const pct = (usage.creditsUsed / usage.budgetCredits) * 100;
  const threshold = ALERT_THRESHOLDS.find((t) => pct >= t);
  if (threshold === undefined) return;

  const key = budgetAlertKey(account);
  let last = getConfigValue(db, key);
  if (last === null && account && account.id && account.isPrimary) {
    // Adopt the legacy single-account state once, then retire the legacy key so a
    // later primary switch starts from the new primary's own (empty) history.
    const legacy = getConfigValue(db, KEY_ALERTED);
    if (legacy !== null && legacy !== '') {
      setConfigValue(db, key, legacy);
      db.run('DELETE FROM config WHERE key = ?', [KEY_ALERTED]);
      last = legacy;
    }
  }
  const monthKey = `${usage.year}-${String(usage.month).padStart(2, '0')}`;
  const [lastMonth, lastThreshold] = (last ?? '').split(':');
  if (lastMonth === monthKey && Number(lastThreshold) >= threshold) return;

  setConfigValue(db, key, `${monthKey}:${threshold}`);
  saveDatabase();
  const who = account && !account.isPrimary && account.login ? ` for @${account.login}` : '';
  showSafeNotification(
    'Jarvis',
    threshold >= 100
      ? `GitHub Copilot budget reached${who} — ${Math.round(usage.creditsUsed)} of ${usage.budgetCredits} AI credits used this month.`
      : `GitHub Copilot at ${Math.round(pct)}% of budget${who} — ${Math.round(usage.creditsUsed)} of ${usage.budgetCredits} AI credits used this month.`,
    { tag: '[copilot-usage]' },
  );
}
