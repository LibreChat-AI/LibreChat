import React from 'react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Connect from '../Connect';

let mockConfig: { title?: string } = {};
let mockState: string | undefined;
let mockServersAvailable = true;
let mockServersQuery: {
  data?: Record<string, unknown>;
  isError: boolean;
  isFetching: boolean;
  error?: unknown;
  errorUpdatedAt?: number;
  refetch: jest.Mock;
} | null = null;

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () =>
    mockServersQuery ?? {
      data: { support: mockConfig },
      isError: false,
      isFetching: false,
      errorUpdatedAt: 0,
      refetch: jest.fn(),
    },
}));

jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    [key, values?.[0]].filter(Boolean).join(' '),
  useMCPServerManager: () => ({
    availableMCPServers: mockServersAvailable
      ? [{ serverName: 'support', config: mockConfig }]
      : [],
    connectionStatus: mockState && { support: { connectionState: mockState } },
    isInitializing: () => false,
    getOAuthUrl: () => null,
  }),
}));

jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));

describe('Connect', () => {
  beforeEach(() => {
    mockConfig = {};
    mockState = undefined;
    mockServersAvailable = true;
    mockServersQuery = null;
  });

  it.each([
    ['titled', { title: 'Support Desk' }, 'Support Desk'],
    ['untitled', {}, 'support'],
  ])('names a %s server on its Connect button', (_case, config, name) => {
    mockConfig = config;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Connect serverName="support" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole('button', { name: `com_nav_mcp_connect_server ${name}` }),
    ).toBeInTheDocument();
  });

  it.each([
    ['once the user has signed in', ['disconnected', 'connecting', 'connected', 'connected'], 1],
    ['after a sign-in that was tried again', ['error', 'connected'], 1],
    ['not for a server that was connected before', [undefined, 'connected', 'connected'], 0],
    ['not while nothing is connected', [undefined, 'disconnected', 'error'], 0],
  ])('says so %s', (_case, states, times) => {
    const onConnected = jest.fn();
    const client = new QueryClient();
    const element = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Connect serverName="support" onConnected={onConnected} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    mockState = states[0];
    const { rerender } = render(element());
    for (const state of states.slice(1)) {
      mockState = state;
      rerender(element());
    }
    expect(onConnected).toHaveBeenCalledTimes(times);
  });

  it('shows refresh guidance after a failed manual retry and omits Retry on 403 and 404', async () => {
    mockServersAvailable = false;
    const err500 = Object.assign(new Error('500'), {
      isAxiosError: true,
      response: { status: 500 },
    });
    const refetch = jest.fn().mockResolvedValue({ status: 'error', isError: true, error: err500 });
    mockServersQuery = {
      data: undefined,
      isError: true,
      isFetching: false,
      error: err500,
      errorUpdatedAt: 1,
      refetch,
    };
    const first = render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Connect serverName="support" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_servers_load_error');
    expect(screen.queryByText('Try refreshing the page')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByText('Try refreshing the page')).toBeInTheDocument());
    first.unmount();

    for (const status of [403, 404]) {
      mockServersQuery = {
        data: undefined,
        isError: true,
        isFetching: false,
        error: Object.assign(new Error(`${status}`), {
          isAxiosError: true,
          response: { status },
        }),
        errorUpdatedAt: 1,
        refetch: jest.fn(),
      };
      const view = render(
        <QueryClientProvider client={new QueryClient()}>
          <MemoryRouter>
            <Connect serverName="support" />
          </MemoryRouter>
        </QueryClientProvider>,
      );
      expect(screen.getByRole('alert')).toHaveTextContent('com_ui_mcp_servers_load_error');
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
      view.unmount();
    }
  });
});
