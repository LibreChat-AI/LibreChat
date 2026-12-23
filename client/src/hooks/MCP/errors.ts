import type { MCPReinitializeResponse } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';

export function getMCPReinitializeErrorMessage(
  response: MCPReinitializeResponse,
  localize: LocalizeFunction,
  title: string = response.serverName,
): string {
  switch (response.failureReason) {
    case 'unreachable':
      return localize('com_ui_mcp_server_connection_failed');
    case 'missing_custom_user_vars':
      return localize('com_ui_mcp_missing_custom_user_vars', {
        0: title,
        1: response.missingUserVars?.join(', ') ?? '',
      });
    case 'oauth_required':
      return localize('com_ui_mcp_reauthentication_required', { 0: title });
    case 'credentials_rejected':
      return localize('com_ui_mcp_credentials_rejected', { 0: title });
    default:
      return localize('com_ui_mcp_init_failed');
  }
}
