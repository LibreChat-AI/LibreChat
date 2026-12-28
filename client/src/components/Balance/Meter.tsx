import { useTranslation } from 'react-i18next';
import { useTimeTick } from '@librechat/chat/react';
import { Progress, Skeleton } from '@librechat/client';
import type { BalanceSummary, BalanceTone, CurrencyConfig } from '~/utils';
import type { BalanceState } from '~/hooks/useBalanceSummary';
import {
  formatBalanceAmount,
  formatResetDate,
  formatTimeUntil,
  refillTrigger,
  usageFigure,
} from '~/utils/balance';
import useLocalize from '~/hooks/useLocalize';
import cn from '~/utils/cn';

export const TONE_TEXT: Record<BalanceTone, string> = {
  normal: 'text-text-primary',
  warning: 'text-status-warning',
  danger: 'text-status-error',
};

export const TONE_VARIANT = {
  normal: 'default',
  warning: 'warning',
  danger: 'error',
} as const satisfies Record<BalanceTone, 'default' | 'warning' | 'error'>;

/** What has been used, in the unit the deployment chose to show (what remains without an
 *  allowance, or above it). `compact` shortens an amount too long for a glance. */
export function useFigure(summary: BalanceSummary, currency?: CurrencyConfig, compact = false) {
  const localize = useLocalize();
  const figure = usageFigure(summary, currency, compact);
  if (figure == null) {
    return null;
  }
  return { value: figure.value, unit: localize(figure.unit) };
}

export function useRefillText(summary: BalanceSummary, currency?: CurrencyConfig): string {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  /** Re-render once a minute so "in 5 minutes" counts down while the view stays open */
  useTimeTick();

  const { display, credits, refillAmount, refillMode, nextRefill, anchored } = summary;
  if (refillAmount == null) {
    return localize('com_ui_balance_no_refill');
  }
  let when: string | null = null;
  if (nextRefill != null && anchored) {
    const date = formatResetDate(nextRefill, Date.now(), i18n.resolvedLanguage);
    when = date != null ? localize('com_ui_balance_on_date', { 0: date }) : null;
  } else if (nextRefill != null) {
    when = formatTimeUntil(nextRefill, Date.now(), i18n.resolvedLanguage);
  }
  if (refillMode === 'reset') {
    if (display === 'percent') {
      return when != null
        ? localize('com_ui_balance_reset_in', { 0: when })
        : localize('com_ui_balance_reset_due');
    }
    const amount = formatBalanceAmount(refillAmount, display, currency);
    return when != null
      ? localize('com_ui_balance_reset_amount_in', { 0: amount, 1: when })
      : localize('com_ui_balance_reset_amount_due', { 0: amount });
  }
  const ready = refillTrigger(summary, new Date()) === 'message';
  /** The refill is added to what is owed and never leaves less than zero, so none is left to spend */
  if (ready && credits + refillAmount <= 0) {
    return localize('com_ui_balance_refill_owed');
  }
  if (display === 'percent') {
    if (ready) {
      return localize('com_ui_balance_refill_due');
    }
    return when != null
      ? localize('com_ui_balance_refill_in', { 0: when })
      : localize('com_ui_balance_refill_when_empty');
  }
  const amount = formatBalanceAmount(refillAmount, display, currency);
  if (ready) {
    return localize('com_ui_balance_refill_amount_due', { 0: amount });
  }
  return when != null
    ? localize('com_ui_balance_refill_amount_in', { 0: amount, 1: when })
    : localize('com_ui_balance_refill_amount_when_empty', { 0: amount });
}

function Reading({
  summary,
  currency,
  compact,
}: {
  summary: BalanceSummary;
  currency?: CurrencyConfig;
  compact?: boolean;
}) {
  const localize = useLocalize();
  const figure = useFigure(summary, currency, compact);
  const refill = useRefillText(summary, currency);
  const { tone, usedPercent } = summary;
  return (
    <>
      {figure == null ? (
        <p className="text-text-secondary text-sm" data-testid="balance-value">
          {localize('com_ui_balance_usage_unavailable')}
        </p>
      ) : (
        <p className="flex flex-wrap items-baseline gap-x-1.5" data-testid="balance-value">
          <span
            className={cn(
              'min-w-0 text-2xl font-semibold wrap-anywhere tabular-nums',
              TONE_TEXT[tone],
            )}
          >
            {figure.value}
          </span>{' '}
          <span className="text-text-secondary text-sm">{figure.unit}</span>
        </p>
      )}
      {usedPercent != null && (
        <Progress
          value={usedPercent}
          aria-label={localize('com_ui_balance_used_label')}
          variant={TONE_VARIANT[tone]}
          className="h-1.5"
        />
      )}
      <p
        className={cn('text-xs', tone === 'danger' ? 'text-status-error' : 'text-text-secondary')}
        data-testid="balance-refill"
      >
        {tone === 'danger' ? localize('com_ui_balance_empty_refill', { 0: refill }) : refill}
      </p>
    </>
  );
}

/** One figure, a thin bar and a line on the reset; the sidebar card and Settings both show it.
 *  The sidebar passes `compact` to read a billion credits short; Settings keeps the exact one. */
export default function Meter({
  state,
  currency,
  compact,
  className,
}: {
  state: BalanceState;
  currency?: CurrencyConfig;
  compact?: boolean;
  className?: string;
}) {
  const localize = useLocalize();
  if (state.status === 'empty') {
    return null;
  }
  return (
    <div
      role="group"
      aria-label={localize('com_ui_usage')}
      aria-busy={state.status === 'loading'}
      data-testid="balance-summary"
      className={cn('flex flex-col gap-2.5', className)}
    >
      {state.status === 'loading' && (
        <>
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-1.5 w-full rounded-full" />
          <Skeleton className="h-3 w-32" />
        </>
      )}
      {state.status === 'error' && (
        <p className="text-text-destructive text-sm" role="alert">
          {localize('com_ui_balance_error')}
        </p>
      )}
      {state.status === 'success' && (
        <Reading summary={state.summary} currency={currency} compact={compact} />
      )}
    </div>
  );
}
