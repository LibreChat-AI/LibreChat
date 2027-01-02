import type { TranslationKeys } from '~/hooks';

const reasons: Partial<Record<string, TranslationKeys>> = {
  slack_workspace_in_use: 'com_ui_slack_workspaces_in_use',
  slack_forbidden: 'com_ui_slack_workspaces_admin',
  slack_unsupported_installation: 'com_ui_slack_workspaces_unsupported',
  slack_missing_scopes: 'com_ui_slack_workspaces_scopes',
  slack_workspace_changed: 'com_ui_slack_workspaces_changed',
  slack_stale_install: 'com_ui_slack_workspaces_start_again',
  slack_invalid_install: 'com_ui_slack_workspaces_start_again',
  slack_slack_refused: 'com_ui_slack_connection_refused',
  missing_code: 'com_ui_oauth_error_missing_code',
  missing_state: 'com_ui_oauth_error_missing_state',
  invalid_state: 'com_ui_oauth_error_invalid_state',
  callback_failed: 'com_ui_oauth_error_callback_failed',
  account_mismatch: 'com_ui_oauth_error_account_mismatch',
  issuer_mismatch: 'com_ui_oauth_error_issuer_mismatch',
  session_required: 'com_ui_oauth_error_session_required',
  csrf_validation_failed: 'com_ui_oauth_error_session_required',
  access_denied: 'com_ui_oauth_error_access_denied',
  invalid_scope: 'com_ui_oauth_error_invalid_scope',
  invalid_client: 'com_ui_oauth_error_invalid_client',
  unauthorized_client: 'com_ui_oauth_error_unauthorized_client',
  invalid_grant: 'com_ui_oauth_error_invalid_grant',
  invalid_request: 'com_ui_oauth_error_invalid_request',
  invalid_target: 'com_ui_oauth_error_invalid_target',
  unsupported_grant_type: 'com_ui_oauth_error_unsupported_grant_type',
  server_error: 'com_ui_oauth_error_server_error',
  temporarily_unavailable: 'com_ui_oauth_error_temporarily_unavailable',
};

/** What a failed OAuth sign-in tells the person, by the code its landing page was given. */
export function oauthErrorKey(code: string): TranslationKeys {
  return Object.hasOwn(reasons, code) ? reasons[code]! : 'com_ui_oauth_error_generic';
}
