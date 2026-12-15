// ── Copilot budget-threshold alerts, shared by the single- and multi-account flows ──
// Lives apart from budget-level.ts (which the renderer imports) because this
// module talks to the database and the OS notification API.
import type { Database as SqlJsDatabase } from 'sql.js';
import { showSafeNotification } from '../../services/notifications';
import { getConfigValue, saveDatabase, setConfigValue } from '../../storage/database';
import type { CopilotUsage } from '../types';

/** Legacy dedupe key, still used for the primary account so single-account behavior is unchanged. */
const KEY_ALERTED = 'copilot_aic_budget_alerted';
const ALERTED_KEY_PREFIX = 'copilot_aic_budget_alerted:';
export const ALERT_THRESHOLDS = [100, 80];

/** The account a budget alert belongs to. */
export interface BudgetAlertAccount {
  /** Account id: the bare login on github.com, `login@host` on GHE.com. */
  id: string;
  login?: string;
  isPrimary: boolean;
}

/**
 * Dedupe key for an account's alert state (`YYYY-MM:<threshold>` of the last alert).
 * The primary account keeps the legacy key shared with the single-account flow;
 * every other account gets its own key so one account's alert never suppresses
 * another's.
 */
export function budgetAlertKey(account?: BudgetAlertAccount): string {
  return account && !account.isPrimary ? `${ALERTED_KEY_PREFIX}${account.id.toLowerCase()}` : KEY_ALERTED;
}

/**
 * Fire an OS notification when the usage crossed a budget threshold (100%, then
 * 80%), at most once per threshold per month per account. Without `account` (the
 * single-account flow) the legacy key is used and the text names no account.
 */
export function notifyBudgetThreshold(db: SqlJsDatabase, usage: CopilotUsage, account?: BudgetAlertAccount): void {
  if (usage.budgetCredits === null || usage.budgetCredits <= 0) return;
  const pct = (usage.creditsUsed / usage.budgetCredits) * 100;
  const threshold = ALERT_THRESHOLDS.find((t) => pct >= t);
  if (threshold === undefined) return;

  const key = budgetAlertKey(account);
  const monthKey = `${usage.year}-${String(usage.month).padStart(2, '0')}`;
  const last = getConfigValue(db, key);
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
