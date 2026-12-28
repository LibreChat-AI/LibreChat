import { useTimeTick } from '@librechat/chat/react';
import { Skeleton, InfoHoverCard, ESide } from '@librechat/client';
import AutoRefillSettings from '../SettingsTabs/Balance/AutoRefillSettings';
import { formatBalanceAmount, refillTrigger } from '~/utils';
import useBalanceSummary from '~/hooks/useBalanceSummary';
import Meter from '~/components/Balance/Meter';
import { useLocalize } from '~/hooks';

/** The same reading the context gauge shows, so both surfaces agree. */
export function TokenCredits() {
  const localize = useLocalize();
  const { enabled, state, currency } = useBalanceSummary();
  if (!enabled) {
    return null;
  }
  return (
    <div className="flex items-start gap-3">
      <Meter state={state} currency={currency} className="min-w-0 flex-1" />
      <InfoHoverCard side={ESide.Top} icon="info" text={localize('com_ui_usage_explainer')} />
    </div>
  );
}

/** Beside the balance, that row already says when nothing refills, so this one stays away. */
export function AutoRefill({ alone = false }: { alone?: boolean }) {
  const localize = useLocalize();
  const { state, currency, balance } = useBalanceSummary();
  /** The refill can come due while Settings stays open */
  useTimeTick();

  /** Settings search can show this row without the balance row beside it, so it carries its
   *  own loading and failure states rather than relying on the summary's */
  if (state.status === 'loading') {
    return (
      <div className="space-y-2" aria-busy="true" data-testid="auto-refill-loading">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div className="text-text-destructive text-sm" role="alert">
        {localize('com_nav_balance_auto_refill_error')}
      </div>
    );
  }
  if (state.status !== 'success' || balance == null) {
    return null;
  }

  const { summary } = state;
  const { lastRefill, refillIntervalUnit, refillIntervalValue } = balance;

  /** A non-positive refill amount never refills (the server requires a positive one), the same
   *  reading the balance summary gives it */
  if (!balance.autoRefillEnabled || summary.refillAmount == null) {
    return !alone ? null : (
      <div className="text-text-secondary text-sm">
        {localize('com_nav_balance_auto_refill_disabled')}
      </div>
    );
  }

  if (refillIntervalUnit === undefined || refillIntervalValue === undefined) {
    return (
      <div className="text-text-destructive text-sm">
        {localize('com_nav_balance_auto_refill_error')}
      </div>
    );
  }

  return (
    <AutoRefillSettings
      refillMode={summary.refillMode}
      lastRefill={lastRefill}
      nextRefill={summary.nextRefill}
      trigger={refillTrigger(summary, new Date())}
      /** Percent-only deployments show no credit figures anywhere */
      refillAmount={
        summary.display === 'percent'
          ? null
          : formatBalanceAmount(summary.refillAmount, summary.display, currency)
      }
      refillIntervalUnit={refillIntervalUnit}
      refillIntervalValue={refillIntervalValue}
    />
  );
}

/** The same row found by a search, where the balance may not stand above it. */
export function AutoRefillResult() {
  return <AutoRefill alone />;
}
