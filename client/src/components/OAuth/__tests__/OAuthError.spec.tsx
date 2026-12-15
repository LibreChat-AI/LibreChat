import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import OAuthError from '../OAuthError';

const mockAnnounce = jest.fn();

jest.mock('~/data-provider', () => ({
  announceOAuthSettled: (settlement: unknown) => mockAnnounce(settlement),
  useGetStartupConfig: () => ({ data: { appTitle: 'LibreChat' }, isError: false }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <OAuthError />
    </MemoryRouter>,
    { wrapper },
  );

describe('OAuthError', () => {
  beforeEach(() => mockAnnounce.mockReset());

  it('announces the failed sign-in with the flow it names', () => {
    renderAt('/oauth/error?error=callback_failed&flow=flow-a');
    expect(mockAnnounce).toHaveBeenCalledTimes(1);
    expect(mockAnnounce).toHaveBeenCalledWith({ outcome: 'failed', flowId: 'flow-a' });
  });

  it('announces a failure without a flow when the redirect names none', () => {
    renderAt('/oauth/error?error=invalid_state');
    expect(mockAnnounce).toHaveBeenCalledWith({ outcome: 'failed', flowId: undefined });
  });

  it('maps a known error code to its message', () => {
    renderAt('/oauth/error?error=invalid_state');
    expect(screen.getByRole('heading', { name: 'com_ui_oauth_error_title' })).toBeInTheDocument();
    expect(screen.getByText('com_ui_oauth_error_invalid_state')).toBeInTheDocument();
  });
});
