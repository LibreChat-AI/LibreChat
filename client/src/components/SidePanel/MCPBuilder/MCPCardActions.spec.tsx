import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MCPServerStatus } from 'librechat-data-provider';
import MCPCardActions from './MCPCardActions';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const connectedOAuthStatus = {
  connectionState: 'connected',
  requiresOAuth: true,
} as MCPServerStatus;

describe('MCPCardActions', () => {
  test('revoke icon keeps its destructive color while hovered', () => {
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
        onRevoke={jest.fn()}
      />,
    );

    const revokeButton = screen.getByRole('button', { name: 'com_ui_revoke' });
    /** The control takes the shared row-action appearance, and the icon states its
     *  own colour, so hovering the row cannot repaint a destructive action. */
    expect(revokeButton).toHaveClass('hover:bg-surface-hover-alt', 'rounded-md');
    expect(revokeButton.querySelector('svg')).toHaveClass('text-text-destructive');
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

    test('keeps Configure beside Reconnect while connected', () => {
      renderActions({ serverStatus: configured('connected') });

      expect(screen.getByRole('button', { name: 'com_ui_configure' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'com_nav_mcp_reconnect' })).toBeInTheDocument();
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
