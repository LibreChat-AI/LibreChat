import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen } from '@testing-library/react';
import type { MCPServerStatus } from 'librechat-data-provider';
import MCPServerStatusIcon from './MCPServerStatusIcon';

let mockServers: Record<string, { title?: string }> = {};

jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: mockServers }),
}));

jest.mock('~/hooks/useCatalogWarmup', () => ({ useCatalogReady: () => true }));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    [key, values?.[0]].filter(Boolean).join(' '),
}));

jest.mock('@librechat/client', () => ({
  Spinner: jest.requireActual('@librechat/client').Spinner,
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

const requestScopedStatus: MCPServerStatus = {
  connectionState: 'disconnected',
  authorizationState: 'not_required',
  requiresOAuth: false,
  requestScoped: true,
  configurationState: 'needs_configuration',
};

describe('MCPServerStatusIcon', () => {
  it('shows Configure instead of Connect for idle request-scoped custom variables', () => {
    render(
      <MCPServerStatusIcon
        serverName="server"
        serverStatus={requestScopedStatus}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={true}
        onConfigClick={jest.fn()}
        onCancel={jest.fn()}
      />,
    );

    expect(
      screen.getByRole('button', { name: 'com_nav_mcp_configure_server server' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_nav_mcp_connect_server server' }),
    ).not.toBeInTheDocument();
  });

  it.each(['disconnected', 'error'] as const)(
    'names the dialog it opens for a %s server with saved variables',
    (connectionState) => {
      const onConfigClick = jest.fn();
      render(
        <MCPServerStatusIcon
          serverName="server"
          serverStatus={{ connectionState, requiresOAuth: false, configurationState: 'configured' }}
          isInitializing={false}
          canCancel={false}
          hasCustomUserVars={true}
          onConfigClick={onConfigClick}
          onCancel={jest.fn()}
        />,
      );

      screen.getByRole('button', { name: 'com_nav_mcp_configure_server server' }).click();
      expect(onConfigClick).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['titled', { title: 'Support Desk' }, 'Support Desk'],
    ['untitled', {}, 'server'],
  ])('names a %s server in every control label', async (_case, config, name) => {
    mockServers = { server: config };
    const icon = (
      connectionState: MCPServerStatus['connectionState'],
      props: Partial<React.ComponentProps<typeof MCPServerStatusIcon>> = {},
    ) => (
      <MCPServerStatusIcon
        serverName="server"
        serverStatus={{ connectionState, requiresOAuth: false }}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={false}
        onConfigClick={jest.fn()}
        onCancel={jest.fn()}
        {...props}
      />
    );

    const { rerender } = render(icon('disconnected'));
    expect(
      screen.getByRole('button', { name: `com_nav_mcp_connect_server ${name}` }),
    ).toBeInTheDocument();

    rerender(icon('disconnected', { hasCustomUserVars: true }));
    expect(
      screen.getByRole('button', { name: `com_nav_mcp_configure_server ${name}` }),
    ).toBeInTheDocument();

    rerender(icon('connecting'));
    expect(await screen.findByText(`com_nav_mcp_status_connecting ${name}`)).toHaveAttribute(
      'role',
      'status',
    );

    rerender(icon('disconnected', { isInitializing: true }));
    expect(await screen.findByText(`com_nav_mcp_status_connecting ${name}`)).toHaveAttribute(
      'role',
      'status',
    );
  });

  it('keeps idle request-scoped servers without custom variables actionless', () => {
    const { container } = render(
      <MCPServerStatusIcon
        serverName="server"
        serverStatus={requestScopedStatus}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={false}
        onConfigClick={jest.fn()}
        onCancel={jest.fn()}
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});
