import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks';

type Localize = (phraseKey: TranslationKeys, options?: TOptions) => string;

function formatKeyExpiryLabel(localize: Localize, expiry: string, hour12?: boolean): string {
  const formattedExpiry = new Date(expiry).toLocaleString(undefined, { hour12 });
  const localizedLabel = localize('com_endpoint_config_key_encryption', {
    0: formattedExpiry,
  });

  return localizedLabel.includes(formattedExpiry)
    ? localizedLabel
    : `${localizedLabel} ${formattedExpiry}`;
}

/** Refuses an empty or blank value with `message`, shown at the field. */
export const required =
  (message: string) =>
  (value?: string): true | string =>
    !!value?.trim() || message;

/** What to say about a stored key, or `null` when there is none (or it is still loading). */
export function getKeyStatus(
  localize: Localize,
  expiry?: string | null,
  hour12?: boolean,
): { label: string; expired: boolean } | null {
  if (!expiry) {
    return null;
  }
  if (expiry === 'never') {
    return { label: localize('com_endpoint_config_key_never_expires'), expired: false };
  }
  const date = new Date(expiry);
  if (date < new Date()) {
    const label = localize('com_error_expired_user_key_generic', {
      0: date.toLocaleString(undefined, { hour12 }),
    });
    return { label, expired: true };
  }
  return { label: formatKeyExpiryLabel(localize, expiry, hour12), expired: false };
}
