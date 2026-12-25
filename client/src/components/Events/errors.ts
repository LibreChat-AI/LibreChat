import { isAxiosError } from 'axios';
import type { TranslationKeys, useLocalize } from '~/hooks';

/** Copy for each stable code a setup request can fail with; the server's own text is not shown. */
const labels: Record<string, TranslationKeys> = {
  CONNECTION_INVALID: 'com_ui_events_connect_error_invalid',
  CONNECTION_STATE_INVALID: 'com_ui_events_connect_error_state',
  CONNECTION_CODE_INVALID: 'com_ui_events_connect_error_code',
  CONNECTION_NOT_ACCESSIBLE: 'com_ui_events_connect_error_inaccessible',
  CONNECTION_NOT_FOUND: 'com_ui_events_connect_error_missing',
  CONNECTION_INSTALLATION_NOT_FOUND: 'com_ui_events_connect_error_installation',
  CONNECTION_TAKEN: 'com_ui_events_connect_error_taken',
  CONNECTION_NOT_CONFIGURED: 'com_ui_events_connect_error_unconfigured',
  CONNECTION_APP_REFUSED: 'com_ui_events_connect_error_refused',
  CONNECTION_GITHUB_UNAVAILABLE: 'com_ui_events_connect_error_unavailable',
  CONNECTION_AUDIT_UNAVAILABLE: 'com_ui_events_connect_error_audit',
  CONNECTION_SOURCE_LIMIT: 'com_ui_events_connect_error_limit',
  CONNECTION_SOURCE_ROTATING: 'com_ui_events_connect_error_rotating',
  CONNECTION_SOURCE_SINGLE: 'com_ui_events_connect_error_single',
  CONNECTION_KIND_DISABLED: 'com_ui_events_connect_error_kind',
  CONNECTION_TOKEN_INVALID: 'com_ui_events_connect_error_token',
  DEAD_LETTER_INVALID: 'com_ui_events_dead_error_missing',
  DEAD_LETTER_NOT_FOUND: 'com_ui_events_dead_error_missing',
  DEAD_LETTER_NOT_REQUEUEABLE: 'com_ui_events_dead_error_requeue',
  DEAD_LETTER_NOT_DISMISSABLE: 'com_ui_events_dead_error_dismiss',
  DEAD_LETTER_UNAVAILABLE: 'com_ui_events_dead_error_unavailable',
  DEAD_LETTER_AUDIT_UNAVAILABLE: 'com_ui_events_dead_error_audit',
  FORBIDDEN: 'com_ui_events_connect_error_forbidden',
};

/** The server's code for a failed request, or `undefined` when it sent none. */
export function setupErrorCode(error: unknown): string | undefined {
  const code = isAxiosError<{ code?: unknown }>(error) ? error.response?.data?.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

export function setupErrorLabel(error: unknown): TranslationKeys {
  const code = setupErrorCode(error);
  return (code != null && labels[code]) || 'com_ui_events_error';
}

/** Copy that says which provider refused or could not be reached, as `{{0}}`. */
const naming: readonly string[] = [
  'com_ui_events_connect_error_code',
  'com_ui_events_connect_error_inaccessible',
  'com_ui_events_connect_error_refused',
  'com_ui_events_connect_error_unavailable',
];

/** A failed setup request in words, naming `provider` where the copy speaks of it. */
export function setupErrorText(
  localize: ReturnType<typeof useLocalize>,
  error: unknown,
  provider: string,
): string {
  const label = setupErrorLabel(error);
  return naming.includes(label) ? localize(label, { 0: provider }) : localize(label);
}

/**
 * Whether sending the same callback again can succeed. The provider being out of reach, or no
 * answer at all, can pass; every other refusal is about the callback itself, or came after its
 * one-time code was spent, so only a new install link helps.
 */
export function canRetry(error: unknown): boolean {
  const code = setupErrorCode(error);
  if (code != null) {
    return code === 'CONNECTION_GITHUB_UNAVAILABLE';
  }
  const status = isAxiosError(error) ? error.response?.status : undefined;
  return status == null || status >= 500;
}
