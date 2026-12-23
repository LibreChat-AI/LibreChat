import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { PermissionBits } from 'librechat-data-provider';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { MCPServerStatusIconProps } from '~/components/MCP/MCPServerStatusIcon';
import type { MCPServerDefinition } from '~/hooks';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import MCPServerCard from './MCPServerCard';

const mockInitializeServer = jest.fn();
const mockGetOAuthUrl = jest.fn();

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: undefined }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<number, string>) =>
    [key, values?.[0]].filter(Boolean).join(' '),
  useMCPServerManager: () => ({
    initializeServer: mockInitializeServer,
    revokeOAuthForServer: jest.fn(),
    getOAuthUrl: mockGetOAuthUrl,
  }),
}));

jest.mock('@librechat/client', () => {
  const actual = jest.requireActual('@librechat/client');
  return {
    ...actual,
    CustomIcon: () => null,
  };
});

jest.mock('./MCPCardActions', () => ({
  __esModule: true,
  default: ({ onInitialize }: { onInitialize: () => void }) => (
    <button type="button" onClick={onInitialize}>
      {'com_nav_mcp_connect'}
    </button>
  ),
}));

jest.mock('./MCPServerDialog', () => ({ __esModule: true, default: () => null }));
jest.mock('~/components/MCP/McpOAuthDialog', () => ({
  __esModule: true,
  default: ({
    open,
    oauthUrl,
    displayName,
  }: {
    open: boolean;
    oauthUrl: string;
    displayName?: string;
  }) =>
    open ? (
      <div role="dialog" data-display-name={displayName}>
        {oauthUrl}
      </div>
    ) : null,
}));

const server = {
  serverName: 'clickhouse',
  config: {},
  effectivePermissions: 0,
} as unknown as MCPServerDefinition;

/** Mirrors the manager's shared state: the flow URL exists only while initializing. */
const renderCard = (isInitializing: boolean, sharedOAuthUrl: string | null = null) => {
  mockGetOAuthUrl.mockReturnValue(sharedOAuthUrl);
  const statusProps = {
    serverName: 'clickhouse',
    serverStatus: { connectionState: 'disconnected', requiresOAuth: true },
    onConfigClick: jest.fn(),
    isInitializing,
    canCancel: true,
    onCancel: jest.fn(),
    hasCustomUserVars: false,
  } as unknown as MCPServerStatusIconProps;
  return (
    <MCPServerCard
      server={server}
      getServerStatusIconProps={() => statusProps}
      canCreateEditMCPs={false}
    />
  );
};

const firstUrl = 'https://auth.example/authorize?flow=1';

describe('MCPServerCard', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test.each([
    ['titled', { title: 'Support Desk' }, 'Support Desk'],
    ['untitled', {}, 'clickhouse'],
  ])('names a %s server in the card status', (_case, config, name) => {
    const statusProps = {
      serverName: 'clickhouse',
      serverStatus: { connectionState: 'connecting', requiresOAuth: false },
      isInitializing: false,
    } as unknown as MCPServerStatusIconProps;
    render(
      <MCPServerCard
        server={{ ...server, config } as unknown as MCPServerDefinition}
        getServerStatusIconProps={() => statusProps}
        canCreateEditMCPs={false}
      />,
    );

    expect(
      screen.getByRole('group', { name: `${name} - com_nav_mcp_status_connecting ${name}` }),
    ).toBeInTheDocument();
  });

  test('surfaces the authorization URL in the OAuth dialog instead of opening a tab', async () => {
    const open = jest.spyOn(window, 'open').mockImplementation(() => null);
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: firstUrl,
    });
    const { rerender } = render(renderCard(false));

    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalledWith('clickhouse', false));
    rerender(renderCard(true, firstUrl));

    expect(await screen.findByRole('dialog')).toHaveTextContent(firstUrl);
    expect(screen.getByRole('dialog')).toHaveAttribute('data-display-name', 'clickhouse');
    expect(open).not.toHaveBeenCalled();

    rerender(renderCard(false));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    open.mockRestore();
  });

  test('keeps the OAuth dialog closed when connecting needs no authorization', async () => {
    mockInitializeServer.mockResolvedValue({ success: true, oauthRequired: false });
    const { rerender } = render(renderCard(false));

    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalled());
    rerender(renderCard(true));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('stays closed for flows it did not start once its own flow ended', async () => {
    mockInitializeServer.mockResolvedValueOnce({
      success: true,
      oauthRequired: true,
      oauthUrl: firstUrl,
    });
    const { rerender } = render(renderCard(false));
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    rerender(renderCard(true, firstUrl));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    rerender(renderCard(false));

    /** Another surface, such as the chat's MCP menu, initializes the same server. */
    rerender(renderCard(true, 'https://auth.example/authorize?flow=2'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('does not reopen a previous flow while the next connect is pending', async () => {
    mockInitializeServer.mockResolvedValueOnce({
      success: true,
      oauthRequired: true,
      oauthUrl: firstUrl,
    });
    const { rerender } = render(renderCard(false));
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    rerender(renderCard(true, firstUrl));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    rerender(renderCard(false));

    let finishSecond: ((value: { success: boolean; oauthRequired: boolean }) => void) | undefined;
    mockInitializeServer.mockReturnValueOnce(
      new Promise((resolve) => {
        finishSecond = resolve;
      }),
    );
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    rerender(renderCard(true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    finishSecond!({ success: true, oauthRequired: false });
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  describe('description truncation and tooltip', () => {
    const LONG_DESCRIPTION =
      'Allows searching the university website, directory, and course catalog across departments';

    let resizeCallbacks: Array<() => void> = [];
    const OriginalResizeObserver = global.ResizeObserver;

    beforeEach(() => {
      jest.useFakeTimers();
      resizeCallbacks = [];
      global.ResizeObserver = class {
        private callback: ResizeObserverCallback;

        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }

        observe(target: Element) {
          resizeCallbacks.push(() =>
            this.callback(
              [{ target, contentRect: target.getBoundingClientRect() } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            ),
          );
        }

        unobserve() {}

        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });

    afterEach(() => {
      act(() => {
        jest.runOnlyPendingTimers();
      });
      jest.useRealTimers();
      global.ResizeObserver = OriginalResizeObserver;
    });

    const setOverflow = (el: HTMLElement, truncated: boolean) => {
      Object.defineProperty(el, 'clientWidth', { value: 170, configurable: true });
      Object.defineProperty(el, 'scrollWidth', {
        value: truncated ? 320 : 120,
        configurable: true,
      });
      Object.defineProperty(el, 'clientHeight', { value: 16, configurable: true });
      Object.defineProperty(el, 'scrollHeight', { value: 16, configurable: true });
    };

    const renderWithDescription = (
      description?: string,
      options: { workspace?: boolean; canCreateEditMCPs?: boolean; onOpen?: jest.Mock } = {},
    ) => {
      const cardServer = {
        serverName: 'uni-search',
        config: { title: 'Uni Search', description },
        effectivePermissions: options.canCreateEditMCPs ? PermissionBits.EDIT : 0,
      } as unknown as MCPServerDefinition;
      const statusProps = {
        serverName: 'uni-search',
        serverStatus: { connectionState: 'connected', requiresOAuth: false },
        onConfigClick: jest.fn(),
        isInitializing: false,
        canCancel: false,
        onCancel: jest.fn(),
        hasCustomUserVars: false,
      } as unknown as MCPServerStatusIconProps;

      const card = (
        <MCPServerCard
          server={cardServer}
          getServerStatusIconProps={() => statusProps}
          canCreateEditMCPs={options.canCreateEditMCPs ?? false}
          onOpen={options.onOpen}
        />
      );
      return render(
        options.workspace ? (
          <WorkspaceContext.Provider value={true}>{card}</WorkspaceContext.Provider>
        ) : (
          card
        ),
      );
    };

    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });

    test('omits tooltip and tab stop when the description fits without truncation', async () => {
      renderWithDescription('Short helper');
      const desc = screen.getByText('Short helper');
      setOverflow(desc, false);
      act(() => resizeCallbacks.forEach((cb) => cb()));

      expect(desc).not.toHaveAttribute('tabindex');
      expect(desc).not.toHaveAttribute('role');

      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 20, screenY: 20 });
      await settle(1000);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    test('reveals truncated descriptions on hover and keyboard focus, and clears after resize', async () => {
      renderWithDescription(LONG_DESCRIPTION);
      const desc = screen.getByText(LONG_DESCRIPTION);
      setOverflow(desc, true);
      act(() => resizeCallbacks.forEach((cb) => cb()));

      expect(desc).toHaveAttribute('tabindex', '0');
      expect(desc).toHaveAttribute('role', 'note');

      fireEvent.mouseEnter(desc);
      fireEvent.mouseMove(desc, { screenX: 40, screenY: 40 });
      await settle(600);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);

      fireEvent.mouseLeave(desc);
      await settle(200);

      fireEvent.keyDown(document.body, { key: 'Tab' });
      act(() => desc.focus());
      await settle(50);
      expect(screen.getByRole('tooltip')).toHaveTextContent(LONG_DESCRIPTION);

      act(() => desc.blur());
      setOverflow(desc, false);
      act(() => resizeCallbacks.forEach((cb) => cb()));
      expect(desc).not.toHaveAttribute('tabindex');
      expect(desc).not.toHaveAttribute('role');
    });

    test('renders no description element for whitespace-only descriptions', () => {
      const { container } = renderWithDescription('   ');
      expect(container.querySelector('p')).toBeNull();
    });

    test('opens the server page when clicking a truncated description on an editable workspace tile', () => {
      const onOpen = jest.fn();
      renderWithDescription(LONG_DESCRIPTION, {
        workspace: true,
        canCreateEditMCPs: true,
        onOpen,
      });
      const desc = screen.getByText(LONG_DESCRIPTION);
      setOverflow(desc, true);
      act(() => resizeCallbacks.forEach((cb) => cb()));

      expect(desc).toHaveClass('pointer-events-auto', 'cursor-pointer');
      fireEvent.click(desc);
      expect(onOpen).toHaveBeenCalledWith('uni-search');
    });
  });
});
