import axios from 'axios';
import type { TranslationKeys } from '~/hooks';

/** The stable code a Discord management route answered with, if any. */
export function failureCode(error: unknown): string | undefined {
  return axios.isAxiosError<{ error?: { code?: string } }>(error)
    ? error.response?.data?.error?.code
    : undefined;
}

/** What a failed Discord write tells the manager, with `fallback` for a changed record. */
export function failureMessage(
  code: string | undefined,
  fallback: TranslationKeys,
): TranslationKeys {
  switch (code) {
    case 'forbidden':
      return 'com_ui_discord_write_forbidden';
    case 'outgoing_share_required':
      return 'com_ui_discord_share_required';
    case 'missing_permissions':
    case 'unsupported_channel':
      return 'com_ui_discord_access_needed';
    case 'owner_token_required':
      return 'com_ui_discord_owner_token_required';
    case 'rate_limited':
      return 'com_ui_channel_links_rate_limited';
    case 'unavailable':
    case 'provider_unavailable':
    case 'timeout':
      return 'com_ui_discord_unavailable';
    default:
      return fallback;
  }
}
