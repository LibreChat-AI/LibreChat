import type { TranslationKeys } from '~/hooks';
import { getApiErrorMessage, getResponseErrorCode } from '~/utils';

type Localize = (key: TranslationKeys) => string;

const MESSAGE_KEYS: Record<string, TranslationKeys> = {
  ACTION_DOMAIN_NOT_ALLOWED: 'com_ui_action_domain_not_allowed',
  ACTION_ADDRESS_NOT_ALLOWED: 'com_ui_action_address_not_allowed',
};

/** The text for a failed Action save: localized for a known code, else what the server said. */
export function getActionErrorMessage(error: unknown, localize: Localize): string {
  const key = MESSAGE_KEYS[getResponseErrorCode(error) ?? ''];
  if (key) return localize(key);
  const fallback = error instanceof Error ? error.message : '';
  return getApiErrorMessage(error, fallback) || localize('com_ui_update_action_error');
}
