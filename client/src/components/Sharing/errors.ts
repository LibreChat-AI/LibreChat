import type { TranslationKeys } from '~/hooks';

const PERMISSION_ERROR_KEYS: Record<string, TranslationKeys> = {
  RESOURCE_PERMISSIONS_BUSY: 'com_ui_permissions_busy',
  RESOURCE_PERMISSIONS_UNAVAILABLE: 'com_ui_permissions_unavailable',
  PERMISSION_AUDIT_UNAVAILABLE: 'com_ui_permissions_audit_unavailable',
  PRINCIPAL_PREPARATION_FAILED: 'com_ui_permissions_principal_preparation_failed',
  DIRECTORY_VERIFICATION_UNAVAILABLE: 'com_ui_permissions_directory_verification_unavailable',
  SLACK_BOT_MANAGERS_LIMIT: 'com_ui_slack_bot_managers_max_people',
  SLACK_BOT_SHARING_CHANGED: 'com_ui_slack_bot_sharing_changed',
  SLACK_BOT_SHARING_BOTH: 'com_ui_slack_bot_sharing_both',
  SLACK_BOT_SHARING_INCOMPLETE: 'com_ui_slack_bot_sharing_incomplete',
};

/** The localized message for a failed permission update, from the stable code the API returns. */
export function permissionErrorKey(error: unknown): TranslationKeys {
  const code = (error as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
  return (code && PERMISSION_ERROR_KEYS[code]) || 'com_ui_permissions_failed_update';
}
