import type { MCPReinitializeResponse } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import { getMCPReinitializeErrorMessage, getMCPFailure, mcpFailureKeys } from '../errors';

const localize = jest.fn((key: string) => key) as unknown as jest.MockedFunction<LocalizeFunction>;

const createResponse = (
  overrides: Partial<MCPReinitializeResponse> = {},
): MCPReinitializeResponse => ({
  success: false,
  message: 'Raw backend message that must not be displayed',
  serverName: 'ClickHouse',
  ...overrides,
});

describe('getMCPReinitializeErrorMessage', () => {
  beforeEach(() => {
    localize.mockClear();
  });

  it('localizes unreachable servers with the existing connection guidance', () => {
    const message = getMCPReinitializeErrorMessage(
      createResponse({ failureReason: 'unreachable' }),
      localize,
    );

    expect(message).toBe('com_ui_mcp_server_connection_failed');
    expect(localize).toHaveBeenCalledWith('com_ui_mcp_server_connection_failed');
  });

  it('localizes missing variables with the server and variable names', () => {
    const message = getMCPReinitializeErrorMessage(
      createResponse({
        failureReason: 'missing_custom_user_vars',
        missingUserVars: ['API_KEY', 'ACCOUNT_ID'],
      }),
      localize,
    );

    expect(message).toBe('com_ui_mcp_missing_custom_user_vars');
    expect(localize).toHaveBeenCalledWith('com_ui_mcp_missing_custom_user_vars', {
      0: 'ClickHouse',
      1: 'API_KEY, ACCOUNT_ID',
    });
  });

  it('localizes an OAuth failure that requires reauthentication', () => {
    const message = getMCPReinitializeErrorMessage(
      createResponse({ failureReason: 'oauth_required' }),
      localize,
    );

    expect(message).toBe('com_ui_mcp_error_sign_in');
    expect(localize).toHaveBeenCalledWith('com_ui_mcp_error_sign_in', {
      0: 'ClickHouse',
    });
  });

  it('says that a sign-in was refused, in the message and in the dialog', () => {
    const failureReason = 'sign_in_refused';
    const message = getMCPReinitializeErrorMessage(createResponse({ failureReason }), localize);

    expect(message).toBe('com_ui_mcp_error_sign_in_refused');
    expect(localize).toHaveBeenCalledWith(message, { 0: 'ClickHouse' });
    expect(mcpFailureKeys[getMCPFailure(failureReason)]).toBe(message);
  });

  it('points to the saved credentials when the server refused them', () => {
    const message = getMCPReinitializeErrorMessage(
      createResponse({ failureReason: 'credentials_rejected' }),
      localize,
    );

    expect(message).toBe('com_ui_mcp_credentials_rejected');
    expect(localize).toHaveBeenCalledWith('com_ui_mcp_credentials_rejected', { 0: 'ClickHouse' });
  });

  it('uses the localized fallback instead of exposing unknown backend messages', () => {
    const message = getMCPReinitializeErrorMessage(createResponse(), localize);

    expect(message).toBe('com_ui_mcp_error_connect');
    expect(message).not.toContain('Raw backend message');
    expect(localize).toHaveBeenCalledWith('com_ui_mcp_error_connect');
  });
});
