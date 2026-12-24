import React from 'react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Connect from '../Connect';

let mockConfig: { title?: string } = {};
let mockState: string | undefined;

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({
    data: { support: mockConfig },
    isError: false,
    isFetching: false,
    refetch: jest.fn(),
  }),
}));

jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    [key, values?.[0]].filter(Boolean).join(' '),
  useMCPServerManager: () => ({
    availableMCPServers: [{ serverName: 'support', config: mockConfig }],
    connectionStatus: mockState && { support: { connectionState: mockState } },
    getConfigDialogProps: () => null,
    getServerStatusIconProps: () => ({ hasCustomUserVars: true, onConfigClick: jest.fn() }),
  }),
}));

jest.mock('~/components/MCP/ServerInitializationSection', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('~/components/MCP/MCPConfigDialog', () => ({ __esModule: true, default: () => null }));

describe('Connect', () => {
  it.each([
    ['titled', { title: 'Support Desk' }, 'Support Desk'],
    ['untitled', {}, 'support'],
  ])('names a %s server on its Configure button', (_case, config, name) => {
    mockConfig = config;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Connect serverName="support" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole('button', { name: `com_nav_mcp_configure_server ${name}` }),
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
});
