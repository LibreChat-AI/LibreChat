import { isAxiosError } from 'axios';
import type { TranslationKeys } from '~/hooks';

/** Show only supported setup codes; remote error text and serialized requests stay private. */
export function channelErrorLabel(
  error: unknown,
  fallback: TranslationKeys = 'com_ui_channels_action_error',
): TranslationKeys {
  const failure = isAxiosError<{ error?: unknown }>(error)
    ? error.response?.data?.error
    : undefined;
  const code =
    typeof failure === 'object' && failure !== null && 'code' in failure ? failure.code : failure;
  if (code === 'workspace_in_use' && fallback === 'com_ui_slack_workspaces_error')
    return 'com_ui_slack_workspaces_in_use';
  if (code === 'workspace_in_use' && fallback === 'com_ui_slack_apps_remove_error')
    return 'com_ui_slack_apps_remove_in_use';
  if (code === 'reauthenticate' && fallback === 'com_ui_slack_workspaces_error')
    return 'com_ui_oauth_error_session_required';
  if (code === 'bot_access_required') return 'com_ui_channels_bot_access_required';
  if (code === 'not_linked') return 'com_ui_slack_test_not_linked';
  if (code === 'missing_scopes') return 'com_ui_slack_channels_scopes';
  return fallback;
}
