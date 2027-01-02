import { getEndpointField, getModelLabel, isAgentsEndpoint } from 'librechat-data-provider';
import type { TEndpointsConfig, TInsightsModel } from 'librechat-data-provider';

/** Keep only the last locale and precision for each style, never the formatted values. */
function formatter(options: Intl.NumberFormatOptions = {}) {
  let last: { locale: string; digits?: number; format: Intl.NumberFormat['format'] } | undefined;

  return (value: number, locale: string, digits?: number) => {
    if (!last || last.locale !== locale || last.digits !== digits) {
      const number = new Intl.NumberFormat(locale, { ...options, maximumFractionDigits: digits });
      last = { locale, digits, format: number.format };
    }
    return last.format(value);
  };
}

const short = formatter({ notation: 'compact' });
const decimal = formatter();
const dollars = formatter({ style: 'currency', currency: 'USD' });
const share = formatter({ style: 'percent' });

export function compact(value: number, locale: string) {
  return short(value, locale, 1);
}

export function exact(value: number, locale: string) {
  return decimal(value, locale);
}

export function currency(value: number, locale: string) {
  return dollars(value, locale, value < 10 ? 2 : 0);
}

export function percent(value: number, locale: string, digits = 0) {
  return share(value, locale, digits);
}

/** The change against the previous period, or `null` when there is nothing to compare with. */
export function change(current: number, previous: number): number | null {
  if (previous <= 0) {
    return null;
  }
  return (current - previous) / previous;
}

const bucketPattern = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}))?$/;

/** A bucket key (`2026-12-08` or `2026-12-08T14`) as the local instant it starts at, or `null`
 *  for a key that names no real date. */
export function bucketDate(key: string): Date | null {
  const match = bucketPattern.exec(key);
  if (!match) {
    return null;
  }
  const [year, month, day, hour] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, Number.isNaN(hour) ? 0 : hour);
  return date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

/** A bucket key in a reader's words, or the key itself when it names no real date. */
export function bucketLabel(key: string, formatter: Intl.DateTimeFormat): string {
  const date = bucketDate(key);
  return date ? formatter.format(date) : key;
}

/** A model's configured display label when known, or its raw id otherwise. */
export function modelLabel(
  model: string,
  endpoint?: string,
  endpointsConfig?: TEndpointsConfig,
  scanEndpoints = false,
): string {
  if (!model || !endpointsConfig) {
    return model;
  }
  if (endpoint && !isAgentsEndpoint(endpoint)) {
    return (
      getModelLabel(getEndpointField(endpointsConfig, endpoint, 'modelLabels'), model) ?? model
    );
  }
  if (!scanEndpoints) {
    return model;
  }
  let matched: string | undefined;
  for (const config of Object.values(endpointsConfig)) {
    const label = getModelLabel(config?.modelLabels, model);
    if (!label) {
      continue;
    }
    if (matched !== undefined && matched !== label) {
      return model;
    }
    matched = label;
  }
  return matched ?? model;
}

/** Stable chart key for a model row, disambiguating unavailable agents and shared model ids. */
export function modelKey(
  row: Pick<TInsightsModel, 'model' | 'endpoint' | 'unavailableAgent'>,
  fallback: string,
): string {
  if (row.unavailableAgent) {
    return 'unavailable-agent';
  }
  const id = row.model || fallback;
  return row.endpoint ? `${row.endpoint}:${id}` : id;
}
