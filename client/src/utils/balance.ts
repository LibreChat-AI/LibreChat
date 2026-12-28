import {
  parseRefillAnchor,
  getNextRefillDate,
  getGrantedAllotment,
  isBalanceRefillDue,
} from 'librechat-data-provider';
import type { BalanceDisplay, BalanceRefillMode, TBalanceResponse } from 'librechat-data-provider';

/** Share of the allotment spent at which the balance reads as running low. */
export const BALANCE_WARNING_PERCENT = 90;

export type BalanceTone = 'normal' | 'warning' | 'danger';

/**
 * One reading of the user's balance. Every surface that shows the balance renders
 * from this, so the gauge popover and the settings dialog cannot disagree.
 */
export interface BalanceSummary {
  display: BalanceDisplay;
  credits: number;
  /** Credits the current period started with: the stored grant, else the configured refill
   *  amount under auto-refill, else the starting balance. */
  allotment: number | null;
  /** Whole percent of the allotment spent, 0–100; 100 once credits run out, else null without
   *  an allotment to measure against. */
  usedPercent: number | null;
  tone: BalanceTone;
  /** Credits the next auto-refill adds; null without auto-refill. */
  refillAmount: number | null;
  refillMode: BalanceRefillMode;
  /** When the next auto-refill becomes eligible; null without auto-refill. */
  nextRefill: Date | null;
  /** Periods fall on fixed calendar boundaries, so the reset reads as a date, not a countdown. */
  anchored: boolean;
  /** What the server decides a refill by. Read at render: a period can end while a view is open. */
  schedule: Parameters<typeof isBalanceRefillDue>[0];
}

interface SummaryOptions {
  display?: BalanceDisplay;
  startBalance?: number;
}

const positive = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;

/**
 * Percent spent is floored while credits remain, so a nearly drained balance never
 * reads "100% used" before it is actually empty; an empty balance is fully spent
 * whatever it is measured against.
 */
function getUsedPercent(credits: number, allotment: number | null): number | null {
  if (credits <= 0) {
    return 100;
  }
  if (allotment == null) {
    return null;
  }
  const spent = (1 - credits / allotment) * 100;
  return Math.min(Math.max(Math.floor(spent), 0), 99);
}

export function summarizeBalance(
  balance: TBalanceResponse,
  { display = 'credits', startBalance }: SummaryOptions = {},
): BalanceSummary {
  const credits = Number.isFinite(balance.tokenCredits) ? balance.tokenCredits : 0;
  const refillAmount = balance.autoRefillEnabled ? positive(balance.refillAmount) : null;
  const allotment = getGrantedAllotment(balance) ?? refillAmount ?? positive(startBalance);
  const usedPercent = getUsedPercent(credits, allotment);

  let tone: BalanceTone = 'normal';
  if (credits <= 0) {
    tone = 'danger';
  } else if (usedPercent != null && usedPercent >= BALANCE_WARNING_PERCENT) {
    tone = 'warning';
  }

  return {
    display,
    credits,
    allotment,
    usedPercent,
    tone,
    refillAmount,
    refillMode: balance.refillMode ?? 'add',
    nextRefill: balance.autoRefillEnabled ? getNextRefillDate(balance) : null,
    anchored: balance.autoRefillEnabled === true && parseRefillAnchor(balance.refillAnchor) != null,
    schedule: balance,
  };
}

/**
 * What a due `add` refill still waits for: the credits to run out, or the next message once they
 * have. Null while the period runs, and in reset mode, where reading the balance refills it.
 */
export function refillTrigger(
  { credits, refillMode, schedule }: BalanceSummary,
  now: Date,
): 'empty' | 'message' | null {
  if (refillMode === 'reset' || !isBalanceRefillDue(schedule, now)) {
    return null;
  }
  return credits <= 0 ? 'message' : 'empty';
}

import { formatBalanceAmount } from '@librechat/chat';
import type { CurrencyConfig } from './tokens';

export { formatBalanceAmount };

export type UsageUnit =
  | 'com_ui_usage_used'
  | 'com_ui_usage_credits_used'
  | 'com_ui_usage_remaining';

/**
 * The balance's figure in the unit the deployment chose to show: what has been used, measured
 * against the allowance. Without an allowance there is nothing to measure a percent against and
 * an amount cannot be told from the whole, so an amount falls back to what remains; a percent
 * has no such fallback and is null. Credits above the allowance (a grant or top-up) leave
 * nothing to count as used, so an amount reads what remains there too rather than "0 used".
 * `compact` shortens an amount too long for a tight spot.
 */
export function usageFigure(
  summary: BalanceSummary,
  currency?: CurrencyConfig,
  compact = false,
): { value: string; unit: UsageUnit } | null {
  const { display, credits, allotment, usedPercent } = summary;
  if (display === 'percent') {
    return usedPercent == null ? null : { value: `${usedPercent}%`, unit: 'com_ui_usage_used' };
  }
  if (allotment == null || credits > allotment) {
    return {
      value: formatBalanceAmount(credits, display, currency, { compact }),
      unit: 'com_ui_usage_remaining',
    };
  }
  const used = Math.min(allotment - credits, allotment);
  return {
    value: formatBalanceAmount(used, display, currency, { compact }),
    unit: display === 'credits' ? 'com_ui_usage_credits_used' : 'com_ui_usage_used',
  };
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "Mon, Nov 17, 12:00 AM" in the viewer's locale and time zone; null once the moment has passed. */
export function formatResetDate(target: Date, now: number, locale?: string): string | null {
  if (!(target.getTime() > now)) {
    return null;
  }
  return new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(target);
}

/** "in 5 minutes" / "in 3 hours" / "in 4 days"; null once the moment has passed. */
export function formatTimeUntil(target: Date, now: number, locale?: string): string | null {
  const remaining = target.getTime() - now;
  if (!(remaining > 0)) {
    return null;
  }
  const format = new Intl.RelativeTimeFormat(locale, { numeric: 'always' });
  if (remaining < HOUR_MS) {
    return format.format(Math.max(1, Math.ceil(remaining / MINUTE_MS)), 'minute');
  }
  if (remaining < 2 * DAY_MS) {
    return format.format(Math.ceil(remaining / HOUR_MS), 'hour');
  }
  return format.format(Math.ceil(remaining / DAY_MS), 'day');
}
