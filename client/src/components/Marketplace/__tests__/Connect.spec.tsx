import React from 'react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Connect from '../Connect';

let mockConfig: { title?: string } = {};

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
});
