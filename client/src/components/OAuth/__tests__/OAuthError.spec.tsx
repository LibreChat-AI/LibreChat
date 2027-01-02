import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import OAuthError from '../OAuthError';

const mockAnnounce = jest.fn();
const mockMismatch = jest.fn();

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getIntegrationMismatch: (...args: unknown[]) => mockMismatch(...args),
  },
}));

jest.mock('~/data-provider', () => ({
  announceOAuthSettled: (settlement: unknown) => mockAnnounce(settlement),
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' }, isError: false }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${Object.values(vars).join(',')}` : key,
}));

const renderAt = (path: string) => {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <OAuthError />
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

describe('OAuthError', () => {
  beforeEach(() => {
    mockAnnounce.mockReset();
    mockMismatch.mockReset();
  });

  it('names an account mismatch without closing, keeps it on focus, and falls back when unverified', async () => {
    const close = jest.spyOn(window, 'close').mockImplementation(() => {});
    try {
      mockMismatch.mockResolvedValueOnce({ expected: 'octo-dev' }).mockResolvedValueOnce({});
      const first = renderAt('/oauth/error?error=account_mismatch&flow=flow-a');
      expect(
        await screen.findByText('com_ui_oauth_error_account_mismatch_named:octo-dev'),
      ).toBeVisible();
      expect(close).not.toHaveBeenCalled();
      fireEvent(window, new Event('focus'));
      expect(screen.getByText('com_ui_oauth_error_account_mismatch_named:octo-dev')).toBeVisible();
      first.unmount();
      renderAt('/oauth/error?error=account_mismatch&flow=flow-a');
      expect(await screen.findByText('com_ui_oauth_error_account_mismatch')).toBeVisible();
    } finally {
      close.mockRestore();
    }
  });

  it('closes a cancelled connection without an opener and leaves instructions if closing fails', () => {
    const close = jest.spyOn(window, 'close').mockImplementation(() => {});
    try {
      renderAt('/oauth/error?error=access_denied&flow=flow-a');
      expect(close).toHaveBeenCalled();
      expect(screen.getByText('com_ui_oauth_cancelled_description')).toBeVisible();
    } finally {
      close.mockRestore();
    }
  });

  it('announces the failed sign-in with the flow it names', () => {
    renderAt('/oauth/error?error=callback_failed&flow=flow-a');
    expect(mockAnnounce).toHaveBeenCalledTimes(1);
    expect(mockAnnounce).toHaveBeenCalledWith({
      outcome: 'failed',
      flowId: 'flow-a',
      error: 'callback_failed',
    });
  });

  it('announces a failure without a flow when the redirect names none', () => {
    renderAt('/oauth/error?error=invalid_state');
    expect(mockAnnounce).toHaveBeenCalledWith({
      outcome: 'failed',
      flowId: undefined,
      error: 'invalid_state',
    });
  });

  it('maps a known error code to its message', () => {
    renderAt('/oauth/error?error=invalid_state');
    expect(screen.getByRole('heading', { name: 'com_ui_oauth_error_title' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_oauth_error_invalid_state')).toBeInTheDocument();
  });

  it('names the server where the redirect does', () => {
    renderAt('/oauth/error?error=issuer_mismatch&serverName=databricks');
    expect(screen.getByText('databricks')).toBeInTheDocument();
    expect(screen.getByText('com_ui_oauth_error_issuer_mismatch')).toBeInTheDocument();
  });

  it.each([
    ['csrf_validation_failed', 'com_ui_oauth_error_session_required'],
    ['access_denied', 'com_ui_oauth_error_access_denied'],
    ['issuer_mismatch', 'com_ui_oauth_error_issuer_mismatch'],
    ['invalid_scope', 'com_ui_oauth_error_invalid_scope'],
    ['invalid_client', 'com_ui_oauth_error_invalid_client'],
    ['unauthorized_client', 'com_ui_oauth_error_unauthorized_client'],
    ['invalid_grant', 'com_ui_oauth_error_invalid_grant'],
    ['invalid_request', 'com_ui_oauth_error_invalid_request'],
    ['invalid_target', 'com_ui_oauth_error_invalid_target'],
    ['unsupported_grant_type', 'com_ui_oauth_error_unsupported_grant_type'],
    ['server_error', 'com_ui_oauth_error_server_error'],
    ['temporarily_unavailable', 'com_ui_oauth_error_temporarily_unavailable'],
  ])('maps standard OAuth error code %s to %s', (code, expectedKey) => {
    renderAt(`/oauth/error?error=${code}`);
    expect(screen.getByText(expectedKey)).toBeInTheDocument();
  });

  it.each(['unknown_error', 'custom_provider_error'])(
    'falls back to the generic message for unknown code %s',
    (code) => {
      renderAt(`/oauth/error?error=${code}`);
      expect(screen.getByText('com_ui_oauth_error_generic')).toBeInTheDocument();
    },
  );
});
