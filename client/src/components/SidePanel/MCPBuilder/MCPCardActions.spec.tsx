import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MCPServerStatus } from 'librechat-data-provider';
import MCPCardActions from './MCPCardActions';

const mockTitles = new Map<string, string>();

jest.mock('~/hooks/MCP/useMCPIconMap', () => ({
  useMCPTitleMap: () => mockTitles,
}));
jest.mock('~/data-provider', () => ({
  useMCPServersQuery: () => ({ data: undefined }),
}));
jest.mock('~/data-provider/Tools/queries', () => ({
  useMCPAuthValuesQuery: () => ({ data: undefined }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    [key, values?.[0]].filter(Boolean).join(' '),
}));

const connectedOAuthStatus = {
  connectionState: 'connected',
  requiresOAuth: true,
} as MCPServerStatus;

describe('MCPCardActions', () => {
  test('asks before it disconnects from the server menu', async () => {
    const revoke = jest.fn();
    render(
      <MCPCardActions
        serverName="server"
        serverStatus={connectedOAuthStatus}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={false}
        canEdit={false}
        onEditClick={jest.fn()}
        onConfigClick={jest.fn()}
        onInitialize={jest.fn()}
        onCancel={jest.fn()}
        onRevoke={revoke}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_disconnect' }));
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    expect(revoke).not.toHaveBeenCalled();
  });

  test.each([
    ['disconnected', 'com_nav_mcp_connect'],
    ['error', 'com_nav_mcp_connect'],
    ['connected', 'com_nav_mcp_reconnect'],
  ] as const)(
    'does not render a manual connection action when %s and on-demand',
    (state, label) => {
      render(
        <MCPCardActions
          serverName="server"
          serverStatus={{
            connectionState: state,
            requiresOAuth: false,
            requestScoped: true,
          }}
          isInitializing={false}
          canCancel={false}
          hasCustomUserVars={false}
          canEdit={false}
          onEditClick={jest.fn()}
          onConfigClick={jest.fn()}
          onInitialize={jest.fn()}
          onCancel={jest.fn()}
        />,
      );

      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument();
    },
  );

  test('keeps custom-variable configuration available while an on-demand server is idle', () => {
    render(
      <MCPCardActions
        serverName="server"
        serverStatus={{
          connectionState: 'disconnected',
          requiresOAuth: false,
          requestScoped: true,
          configurationState: 'needs_configuration',
        }}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={true}
        canEdit={false}
        onEditClick={jest.fn()}
        onConfigClick={jest.fn()}
        onInitialize={jest.fn()}
        onCancel={jest.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: 'com_ui_configure' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_nav_mcp_connect' })).not.toBeInTheDocument();
  });

  test.each([
    ['titled', [['server', 'Support Desk']], 'Support Desk'],
    ['untitled', [], 'server'],
  ] as const)('names a %s server in the connecting label', async (_case, titles, name) => {
    mockTitles.clear();
    titles.forEach(([key, title]) => mockTitles.set(key, title));
    render(
      <MCPCardActions
        serverName="server"
        serverStatus={{ connectionState: 'connecting', requiresOAuth: false }}
        isInitializing={false}
        canCancel={false}
        hasCustomUserVars={false}
        canEdit={false}
        onEditClick={jest.fn()}
        onConfigClick={jest.fn()}
        onInitialize={jest.fn()}
        onCancel={jest.fn()}
      />,
    );

    expect(await screen.findByText(`com_nav_mcp_status_connecting ${name}`)).toHaveAttribute(
      'role',
      'status',
    );
  });

  describe('a server with saved custom variables', () => {
    const renderActions = (props: Partial<React.ComponentProps<typeof MCPCardActions>> = {}) => {
      const onConfigClick = jest.fn();
      const onInitialize = jest.fn();
      render(
        <MCPCardActions
          serverName="server"
          isInitializing={false}
          canCancel={false}
          hasCustomUserVars={true}
          canEdit={false}
          pinned
          onEditClick={jest.fn()}
          onConfigClick={onConfigClick}
          onInitialize={onInitialize}
          onCancel={jest.fn()}
          {...props}
        />,
      );
      return { onConfigClick, onInitialize };
    };
    const configured = (connectionState: MCPServerStatus['connectionState']): MCPServerStatus => ({
      connectionState,
      requiresOAuth: false,
      configurationState: 'configured',
    });

    test.each(['disconnected', 'error'] as const)(
      'offers Configure beside Connect while %s',
      (state) => {
        const { onConfigClick, onInitialize } = renderActions({ serverStatus: configured(state) });

        fireEvent.click(screen.getByRole('button', { name: 'com_ui_configure' }));
        expect(onConfigClick).toHaveBeenCalledTimes(1);
        expect(onInitialize).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
        expect(onInitialize).toHaveBeenCalledTimes(1);
      },
    );

    test('offers Configure after a failed Connect, whatever the polled transport says', () => {
      renderActions({
        serverStatus: configured('connected'),
        view: { state: 'failed', canUse: false },
      });

      expect(screen.getByRole('button', { name: 'com_ui_configure' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_nav_mcp_connect' })).toBeInTheDocument();
    });

    test('offers Configure while the status cannot be read', () => {
      renderActions({ serverStatus: undefined });

      expect(screen.getByRole('button', { name: 'com_ui_configure' })).toBeInTheDocument();
    });

    test('offers Configure and Reconnect in the connected row menu', async () => {
      renderActions({ serverStatus: configured('connected'), pinned: false });
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_more_options' }));

      expect(await screen.findByRole('menuitem', { name: 'com_ui_configure' })).toBeInTheDocument();
      expect(screen.getByRole('menuitem', { name: 'com_nav_mcp_reconnect' })).toBeInTheDocument();
    });

    test.each([
      ['connecting', { serverStatus: configured('connecting') }],
      ['initializing', { serverStatus: configured('error'), isInitializing: true }],
    ])('offers no Configure while %s', (_state, props) => {
      renderActions(props);

      expect(screen.queryByRole('button', { name: 'com_ui_configure' })).not.toBeInTheDocument();
    });
  });

  test.each(['disconnected', 'error'] as const)(
    'offers only Connect while %s without custom variables',
    (state) => {
      render(
        <MCPCardActions
          serverName="server"
          serverStatus={{ connectionState: state, requiresOAuth: false }}
          isInitializing={false}
          canCancel={false}
          hasCustomUserVars={false}
          canEdit={false}
          onEditClick={jest.fn()}
          onConfigClick={jest.fn()}
          onInitialize={jest.fn()}
          onCancel={jest.fn()}
        />,
      );

      expect(screen.getByRole('button', { name: 'com_nav_mcp_connect' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_configure' })).not.toBeInTheDocument();
    },
  );
});
