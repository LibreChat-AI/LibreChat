import type { TranslationKeys } from '~/hooks/useLocalize';

/** The localized copy for a failed admin settings save; server text is never shown. */
export function adminSaveErrorKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { code?: unknown } } } | undefined)?.response?.data
    ?.code;
  return code === 'SHARING_LOOKUP_REQUIRED'
    ? 'com_ui_admin_sharing_lookup_required'
    : 'com_ui_error_save_admin_settings';
}
