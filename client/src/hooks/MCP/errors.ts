import type { MCPReinitializeResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { LocalizeFunction } from '~/common';
import type { MCPFailure } from '~/store/mcp';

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
      return localize('com_ui_mcp_error_sign_in', { 0: title });
    case 'sign_in_refused':
      return localize('com_ui_mcp_error_sign_in_refused', { 0: title });
    case 'credentials_rejected':
      return localize('com_ui_mcp_credentials_rejected', { 0: title });
    default:
      return localize('com_ui_mcp_error_connect');
  }
}

/** The failure the server's dialog reports for a response that did not connect. */
export function getMCPFailure(reason: MCPReinitializeResponse['failureReason']): MCPFailure {
  if (reason === 'credentials_rejected') return 'rejected';
  if (reason === 'oauth_required') return 'sign_in';
  if (reason === 'sign_in_refused') return 'refused';
  return 'connect';
}

export function isSignInFailure(failure: MCPFailure | null) {
  return failure != null && ['declined', 'cancelled', 'timeout', 'refused'].includes(failure);
}

export const mcpFailureKeys: Record<MCPFailure, TranslationKeys> = {
  save: 'com_ui_mcp_error_save',
  disconnect: 'com_ui_mcp_error_disconnect',
  remove: 'com_ui_mcp_error_remove',
  rejected: 'com_ui_mcp_error_rejected',
  sign_in: 'com_ui_mcp_error_sign_in',
  refused: 'com_ui_mcp_error_sign_in_refused',
  declined: 'com_ui_mcp_sign_in_declined',
  cancelled: 'com_ui_mcp_sign_in_cancelled',
  timeout: 'com_ui_mcp_error_timeout',
  connect: 'com_ui_mcp_error_connect',
};
