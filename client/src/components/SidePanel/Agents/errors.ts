import type { TranslationKeys } from '~/hooks';
import { getBodyParserErrorKey } from '~/utils/errors';
import { getResponseErrorCode } from '~/utils';

type Localize = (key: TranslationKeys) => string;

const MESSAGE_KEYS: Record<string, TranslationKeys> = {
  ACTION_DOMAIN_NOT_ALLOWED: 'com_ui_action_domain_not_allowed',
  ACTION_ADDRESS_NOT_ALLOWED: 'com_ui_action_address_not_allowed',
};

/** The text for a failed Action save: localized for a known code, else what the server said. */
export function getActionErrorMessage(error: unknown, localize: Localize): string {
  const key = MESSAGE_KEYS[getResponseErrorCode(error) ?? ''] ?? getBodyParserErrorKey(error);
  if (key) return localize(key);
  const message = error instanceof Error ? error.message : '';
  return message || localize('com_ui_update_action_error');
}
