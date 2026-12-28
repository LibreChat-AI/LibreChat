import React from 'react';
import { useTranslation } from 'react-i18next';
import { Label, InfoHoverCard, ESide } from '@librechat/client';
import type {
  BalanceRefillMode,
  RefillIntervalUnit,
  TBalanceResponse,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { refillTrigger } from '~/utils';
import { useLocalize, useClockFormat } from '~/hooks';

function ensureExhaustive(value: never): void {
  void value;
}

type RefillTimestampInput = TBalanceResponse['lastRefill'] | number | null | undefined;

interface ParsedRefillTimestamp {
  date: Date | null;
  /** True when the input represents zero or a Unix epoch sentinel (`<= 0`). */
  isSentinel: boolean;
}

/**
 * Normalizes a refill timestamp for presentation only. Absent, invalid, zero,
 * and Unix epoch-sentinel values resolve to `null` so the UI shows `-` instead
 * of `1/1/1970` or `Invalid Date`, while preserving all true positive dates.
 */
export function parseRefillTimestamp(value: RefillTimestampInput): ParsedRefillTimestamp {
  if (value == null) {
    return { date: null, isSentinel: false };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { date: null, isSentinel: false };
    }
    if (value <= 0) {
      return { date: null, isSentinel: true };
    }
    return { date: new Date(value), isSentinel: false };
  }
  if (value instanceof Date) {
    const time = value.getTime();
    if (!Number.isFinite(time)) {
      return { date: null, isSentinel: false };
    }
    if (time <= 0) {
      return { date: null, isSentinel: true };
    }
    return { date: value, isSentinel: false };
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return { date: null, isSentinel: false };
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric)) {
      return { date: null, isSentinel: false };
    }
    if (numeric <= 0) {
      return { date: null, isSentinel: true };
    }
  }
  const parsed = new Date(trimmed);
  const time = parsed.getTime();
  if (!Number.isFinite(time)) {
    return { date: null, isSentinel: false };
  }
  if (time <= 0) {
    return { date: null, isSentinel: true };
  }
  return { date: parsed, isSentinel: false };
}

interface AutoRefillSettingsProps {
  refillMode?: BalanceRefillMode;
  lastRefill?: TBalanceResponse['lastRefill'] | number | null;
  /** When the next refill becomes eligible — the same date the balance summary counts down to */
  nextRefill: Date | null;
  /** What a refill that is already due waits for; its date has passed, so this shows instead */
  trigger?: ReturnType<typeof refillTrigger>;
  /** Formatted in the deployment's display mode; null hides the row (percent-only) */
  refillAmount: string | null;
  refillIntervalUnit: RefillIntervalUnit;
  refillIntervalValue: number;
}

const AutoRefillSettings: React.FC<AutoRefillSettingsProps> = ({
  refillMode = 'add',
  lastRefill,
  nextRefill,
  trigger = null,
  refillAmount,
  refillIntervalUnit,
  refillIntervalValue,
}) => {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const hour12 = useClockFormat();
  const reset = refillMode === 'reset';
  const locale = i18n.resolvedLanguage || i18n.language || undefined;

  const parsedLastRefill = parseRefillTimestamp(lastRefill);
  const lastRefillDate = parsedLastRefill.date;
  const displayNextRefill = parsedLastRefill.isSentinel
    ? null
    : parseRefillTimestamp(nextRefill).date;
  let next = displayNextRefill?.toLocaleString(locale, { hour12 }) ?? '-';
  if (displayNextRefill != null && trigger != null) {
    next = localize(
      trigger === 'message'
        ? 'com_nav_balance_next_refill_message'
        : 'com_nav_balance_next_refill_empty',
    );
  }
  const formattedIntervalValue = Number.isFinite(refillIntervalValue)
    ? new Intl.NumberFormat(locale).format(refillIntervalValue)
    : String(refillIntervalValue);

  const getLocalizedIntervalUnit = (value: number, unit: RefillIntervalUnit): string => {
    let key: TranslationKeys;
    switch (unit) {
      case 'seconds':
        key = value === 1 ? 'com_nav_balance_second' : 'com_nav_balance_seconds';
        break;
      case 'minutes':
        key = value === 1 ? 'com_nav_balance_minute' : 'com_nav_balance_minutes';
        break;
      case 'hours':
        key = value === 1 ? 'com_nav_balance_hour' : 'com_nav_balance_hours';
        break;
      case 'days':
        key = value === 1 ? 'com_nav_balance_day' : 'com_nav_balance_days';
        break;
      case 'weeks':
        key = value === 1 ? 'com_nav_balance_week' : 'com_nav_balance_weeks';
        break;
      case 'months':
        key = value === 1 ? 'com_nav_balance_month' : 'com_nav_balance_months';
        break;
      default: {
        ensureExhaustive(unit);
        key = 'com_nav_balance_seconds';
      }
    }
    return localize(key);
  };

  return (
    <div className="space-y-4">
      <h3 className="text-lg font-medium">
        {localize(
          reset ? 'com_nav_balance_auto_reset_settings' : 'com_nav_balance_auto_refill_settings',
        )}
      </h3>
      <div className="mb-1 flex items-baseline justify-between gap-4 text-sm">
        <span>
          {localize(reset ? 'com_nav_balance_last_reset' : 'com_nav_balance_last_refill')}
        </span>
        <span className="text-end tabular-nums">
          {lastRefillDate ? lastRefillDate.toLocaleString(locale, { hour12 }) : '-'}
        </span>
      </div>
      {refillAmount != null && (
        <div className="mb-1 flex items-baseline justify-between gap-4 text-sm">
          <span>
            {localize(reset ? 'com_nav_balance_reset_amount' : 'com_nav_balance_refill_amount')}
          </span>
          <span className="text-end tabular-nums">{refillAmount}</span>
        </div>
      )}
      <div className="mb-1 flex items-baseline justify-between gap-4 text-sm">
        <span>{localize('com_nav_balance_interval')}</span>
        <span className="text-end tabular-nums">
          {localize('com_nav_balance_every')} {formattedIntervalValue}{' '}
          {getLocalizedIntervalUnit(refillIntervalValue, refillIntervalUnit)}
        </span>
      </div>
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Label variant="row">
            {localize(reset ? 'com_nav_balance_next_reset' : 'com_nav_balance_next_refill')}
          </Label>
          <InfoHoverCard
            side={ESide.Bottom}
            text={localize(
              reset ? 'com_nav_balance_next_reset_info' : 'com_nav_balance_next_refill_info',
            )}
          />
        </div>

        <span className="text-text-primary text-end text-sm font-medium tabular-nums" role="note">
          {next}
        </span>
      </div>
    </div>
  );
};

export default AutoRefillSettings;
