import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MCPServerStatus } from 'librechat-data-provider';
import ServerInitializationSection from './ServerInitializationSection';

const mockInitializeServer = jest.fn();
const mockCancel = jest.fn();
const mockConnectionStatus = jest.fn((): MCPServerStatus | undefined => undefined);

const mockMCPRefresh = jest.fn();
const mockGetOAuthUrl = jest.fn((): string | undefined => undefined);
let mockServersMap: Record<string, { requestScoped?: boolean; title?: string }> = {
  server: { requestScoped: true },
};

jest.mock('~/hooks/MCP/useMCPRefresh', () => ({
  useMCPRefresh: (options: { enabled: boolean; tools?: boolean }) => mockMCPRefresh(options),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    values?.[0] != null ? `${key}:${values[0]}` : key,
  useMCPServerManager: () => ({
    getOAuthUrl: mockGetOAuthUrl,
    isCancellable: () => false,
    isInitializing: () => false,
    cancelOAuthFlow: mockCancel,
    initializeServer: mockInitializeServer,
    availableMCPServers: [{ serverName: 'server' }],
    availableMCPServersMap: mockServersMap,
    connectionStatus: { server: mockConnectionStatus() },
    revokeOAuthForServer: jest.fn(),
  }),
}));

jest.mock('~/components/MCP/Revoke', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

jest.mock('@librechat/client', () => ({
  Spinner: (props: React.ComponentProps<'span'>) => <span {...props} />,
  TooltipAnchor: ({ render }: { render: React.ReactElement }) => render,
  Button: ({
    children,
    asChild,
    variant: _variant,
    size: _size,
    ...props
  }: React.ComponentProps<'button'> & { variant?: string; size?: string; asChild?: boolean }) =>
    asChild ? <span {...props}>{children}</span> : <button {...props}>{children}</button>,
}));

describe('ServerInitializationSection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetOAuthUrl.mockReturnValue(undefined);
    mockServersMap = { server: { requestScoped: true } };
  });

  it('offers deferred initialization after request-scoped custom variables are configured', () => {
    mockConnectionStatus.mockReturnValue({
      connectionState: 'disconnected',
      requiresOAuth: false,
      requestScoped: true,
      configurationState: 'needs_configuration',
    });
    const { rerender } = render(
      <ServerInitializationSection
        serverName="server"
        requiresOAuth={false}
        hasCustomUserVars={true}
      />,
    );

    expect(screen.queryByRole('button', { name: 'com_ui_mcp_initialize' })).not.toBeInTheDocument();

    mockConnectionStatus.mockReturnValue({
      connectionState: 'disconnected',
      requiresOAuth: false,
      requestScoped: true,
      configurationState: 'configured',
    });
    rerender(
      <ServerInitializationSection
        serverName="server"
        requiresOAuth={false}
        hasCustomUserVars={true}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_initialize' }));
    expect(mockInitializeServer).toHaveBeenCalledWith('server', false);
  });

  it('renders the OAuth sign-in action as a real link naming the server title or key', () => {
    mockServersMap = { server: { title: 'GitHub' } };
    mockConnectionStatus.mockReturnValue({
      connectionState: 'connecting',
      requiresOAuth: true,
    });
    mockGetOAuthUrl.mockReturnValue('https://auth.example/authorize?x=1');
    render(<ServerInitializationSection serverName="server" requiresOAuth={true} />);
    const anchor = screen.getByText('com_ui_sign_in_to_domain:GitHub').closest('a');
    expect(anchor).not.toBeNull();
    expect(anchor).toHaveAttribute('href', 'https://auth.example/authorize?x=1');
    expect(anchor).toHaveAttribute('target', '_blank');
    expect(anchor).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('can cancel a sign-in that was begun elsewhere, beside revoking', () => {
    mockServersMap = { server: {} };
    mockConnectionStatus.mockReturnValue({ connectionState: 'connecting', requiresOAuth: true });
    render(<ServerInitializationSection serverName="server" requiresOAuth={true} />);
    expect(screen.getByRole('button', { name: 'com_ui_revoke' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    expect(mockCancel).toHaveBeenCalledWith('server');
  });

  it('names the server on the initial OAuth sign-in button and falls back to the key', () => {
    mockServersMap = { server: {} };
    mockConnectionStatus.mockReturnValue({
      connectionState: 'disconnected',
      requiresOAuth: true,
    });
    render(<ServerInitializationSection serverName="server" requiresOAuth={true} />);
    expect(
      screen.getByRole('button', { name: 'com_ui_sign_in_to_domain:server' }),
    ).toBeInTheDocument();
  });
});
