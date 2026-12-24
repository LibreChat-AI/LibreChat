import React, { useEffect } from 'react';
import { CircleX } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { announceOAuthSettled } from '~/data-provider';
import { useLocalize } from '~/hooks';
import Shell from './Shell';

export default function OAuthError() {
  const localize = useLocalize();
  const [searchParams] = useSearchParams();
  const error = searchParams.get('error') || 'unknown_error';
  const flowId = searchParams.get('flow') ?? undefined;

  useEffect(() => {
    /** Ends the watch on this sign-in in the window that started it, which no longer polls. */
    announceOAuthSettled({ outcome: 'failed', flowId });
  }, [flowId]);

  const getErrorMessage = (error: string): string => {
    switch (error) {
      case 'slack_workspace_in_use':
        return localize('com_ui_slack_workspaces_in_use');
      case 'slack_forbidden':
        return localize('com_ui_slack_workspaces_admin');
      case 'slack_unsupported_installation':
        return localize('com_ui_slack_workspaces_unsupported');
      case 'slack_missing_scopes':
        return localize('com_ui_slack_workspaces_scopes');
      case 'slack_workspace_changed':
        return localize('com_ui_slack_workspaces_changed');
      case 'slack_stale_install':
      case 'slack_invalid_install':
        return localize('com_ui_slack_workspaces_start_again');
      case 'missing_code':
        return localize('com_ui_oauth_error_missing_code');
      case 'missing_state':
        return localize('com_ui_oauth_error_missing_state');
      case 'invalid_state':
        return localize('com_ui_oauth_error_invalid_state');
      case 'callback_failed':
        return localize('com_ui_oauth_error_callback_failed');
      case 'access_denied':
        return localize('com_ui_oauth_error_access_denied');
      case 'invalid_scope':
        return localize('com_ui_oauth_error_invalid_scope');
      case 'invalid_client':
        return localize('com_ui_oauth_error_invalid_client');
      case 'unauthorized_client':
        return localize('com_ui_oauth_error_unauthorized_client');
      case 'invalid_grant':
        return localize('com_ui_oauth_error_invalid_grant');
      case 'invalid_request':
        return localize('com_ui_oauth_error_invalid_request');
      case 'invalid_target':
        return localize('com_ui_oauth_error_invalid_target');
      case 'unsupported_grant_type':
        return localize('com_ui_oauth_error_unsupported_grant_type');
      case 'server_error':
        return localize('com_ui_oauth_error_server_error');
      case 'temporarily_unavailable':
        return localize('com_ui_oauth_error_temporarily_unavailable');
      default:
        return localize('com_ui_oauth_error_generic');
    }
  };

  return (
    <Shell icon={CircleX} tone="error" title={localize('com_ui_oauth_error_title')}>
      <p className="text-text-secondary text-sm">{getErrorMessage(error)}</p>
    </Shell>
  );
}
