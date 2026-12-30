import '@testing-library/jest-dom/extend-expect';
import userEvent from '@testing-library/user-event';
import { OGDialog, OGDialogContent } from '@librechat/client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { McpItem } from '../../items/types';
import Section from '../sections/McpSection';

function McpSection(props: { agentId: string; item: McpItem }) {
  return (
    <OGDialog open={true}>
      <OGDialogContent>
        <Section {...props} />
      </OGDialogContent>
    </OGDialog>
  );
}

const mockSetValue = jest.fn();
const mockGetValues = jest.fn((): string[] => []);
const mockGetToolOptions = jest.fn((): Record<string, object> | undefined => undefined);
const mockMcpServersMap = jest.fn((): Map<string, object> => new Map());
let mockMcpToolsLoading = false;
const mockGetServerStatusIconProps = jest.fn((): object | null => null);
const mockInitializeServer = jest.fn();
const mockDisconnectServer = jest.fn();
const mockCancelOAuth = jest.fn();
const mockIsConnectionDeferred = jest.fn((): boolean => false);
const mockToggleIntentAll = jest.fn();
const mockIsToolProgrammaticOnly = jest.fn((_toolId: string): boolean => false);
const mockAreAllToolsProgrammatic = jest.fn((): boolean => false);
const mockAreAllToolsBackground = jest.fn((): boolean => false);
const mockCapabilities = {
  codeEnabled: false,
  deferredToolsEnabled: false,
  defaultDeferLoadingEnabled: false,
  programmaticToolsEnabled: false,
  backgroundToolsEnabled: false,
  toolIntentsEnabled: false,
};
const mockLocalize = jest.fn((key: string) => key);

const mockMCPRefresh = jest.fn();

jest.mock('~/components/MCP/ServerIcon', () => () => null);
jest.mock('../../List', () => ({
  CompactEmpty: ({ title }: { title: string }) => <span>{title}</span>,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { interface: { mcpServers: { contacts: true } } } }),
  useMCPServersQuery: () => ({ data: undefined }),
}));

jest.mock('~/data-provider/Tools/queries', () => ({
  useMCPAuthValuesQuery: () => ({ data: undefined }),
}));

jest.mock('~/components/Secrets/Choices', () => ({
  __esModule: true,
  default: ({ toolKey }: { toolKey: string }) => <div data-testid="choices">{toolKey}</div>,
}));

jest.mock('~/hooks/MCP/useMCPRefresh', () => ({
  useMCPRefresh: (options: { enabled: boolean; tools?: boolean }) => mockMCPRefresh(options),
}));

jest.mock('react-hook-form', () => ({
  useFormContext: () => ({ control: {}, setValue: mockSetValue, getValues: mockGetValues }),
  useWatch: ({ name }: { name: string }) => {
    if (name === 'tool_options') {
      return mockGetToolOptions();
    }
    if (name === 'execute_code') {
      return mockCodeInterpreterSelected();
    }
    return mockGetValues();
  },
}));

const mockCodeInterpreterSelected = jest.fn((): boolean => false);

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    mcpServersMap: mockMcpServersMap(),
    mcpToolsLoading: mockMcpToolsLoading,
  }),
}));

jest.mock('~/components/ui', () => ({
  Collapse: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? children : null,
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => mockLocalize,
  useCopyToClipboard: () => jest.fn(),
  useAgentCapabilities: () => mockCapabilities,
  useGetAgentsConfig: () => ({ agentsConfig: { capabilities: [] } }),
  useMCPServerManager: () => ({
    availableMCPServers: [{ serverName: 'srv', dbId: 'orchard' }],
    disconnectServer: mockDisconnectServer,
    getServerStatusIconProps: mockGetServerStatusIconProps,
    getConfigDialogProps: () => null,
    initializeServer: mockInitializeServer,
    isConnectionDeferred: mockIsConnectionDeferred,
    resetConnectionDeferred: jest.fn(),
    isCancellable: () => false,
    cancelOAuthFlow: jest.fn(),
  }),
  useMCPToolOptions: () => ({
    isToolDeferred: () => false,
    isToolProgrammatic: () => false,
    isToolBackground: () => false,
    isToolIntent: (id: string) => mockGetToolOptions()?.[id] != null,
    isToolProgrammaticOnly: mockIsToolProgrammaticOnly,
    toggleToolDefer: jest.fn(),
    toggleToolProgrammatic: jest.fn(),
    toggleToolBackground: jest.fn(),
    toggleToolIntent: jest.fn(),
    areAllToolsDeferred: () => false,
    areAllToolsProgrammatic: mockAreAllToolsProgrammatic,
    areAllToolsBackground: mockAreAllToolsBackground,
    areAllToolsIntent: () => false,
    toggleDeferAll: jest.fn(),
    toggleProgrammaticAll: jest.fn(),
    toggleBackgroundAll: jest.fn(),
    toggleIntentAll: mockToggleIntentAll,
  }),
}));

jest.mock('../../../ApprovalOption', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../../../MCPToolItem', () => ({
  __esModule: true,
  default: ({
    tool,
    isSelected,
    onToggleSelect,
  }: {
    tool: { tool_id: string; name?: string; metadata?: { name?: string } };
    isSelected: boolean;
    onToggleSelect: () => void;
  }) => (
    <button
      type="button"
      data-testid={`tool-${tool.tool_id}`}
      aria-pressed={isSelected}
      onClick={onToggleSelect}
    >
      {tool.metadata?.name || tool.name || tool.tool_id}
    </button>
  ),
}));

jest.mock('~/components/MCP/MCPConfigDialog', () => ({
  __esModule: true,
  default: ({ isOpen, serverName }: { isOpen: boolean; serverName: string }) =>
    isOpen ? <div data-testid="sign-in-dialog">{serverName}</div> : null,
}));
jest.mock('~/components/MCP/MCPServerStatusIcon', () => ({
  __esModule: true,
  default: () => null,
}));

const item: McpItem = {
  kind: 'mcp',
  id: 'srv',
  name: 'srv',
  description: 'desc',
  iconKey: 'mcp',
  server: {
    serverName: 'srv',
    isConfigured: true,
    tools: [
      { tool_id: 'mcp:srv:a', metadata: { name: 'A' } },
      { tool_id: 'mcp:srv:b', metadata: { name: 'B' } },
    ],
    metadata: { description: 'desc' },
  } as never,
  toolCount: 2,
};

describe('McpSection', () => {
  beforeEach(() => {
    mockSetValue.mockReset();
    mockGetValues.mockReset();
    mockGetValues.mockReturnValue([]);
    mockInitializeServer.mockReset();
    mockDisconnectServer.mockReset();
    mockCancelOAuth.mockReset();
    mockIsConnectionDeferred.mockReset();
    mockIsConnectionDeferred.mockReturnValue(false);
    mockToggleIntentAll.mockClear();
    mockIsToolProgrammaticOnly.mockReset();
    mockIsToolProgrammaticOnly.mockReturnValue(false);
    mockAreAllToolsProgrammatic.mockReset();
    mockAreAllToolsProgrammatic.mockReturnValue(false);
    mockAreAllToolsBackground.mockReset();
    mockAreAllToolsBackground.mockReturnValue(false);
    mockGetToolOptions.mockReset();
    mockGetToolOptions.mockReturnValue(undefined);
    mockMcpServersMap.mockReset();
    mockMcpServersMap.mockReturnValue(new Map());
    mockMcpToolsLoading = false;
    mockGetServerStatusIconProps.mockReset();
    mockGetServerStatusIconProps.mockReturnValue(null);
    mockLocalize.mockClear();
    mockCodeInterpreterSelected.mockReset();
    mockCodeInterpreterSelected.mockReturnValue(false);
    mockCapabilities.codeEnabled = false;
    mockCapabilities.deferredToolsEnabled = false;
    mockCapabilities.defaultDeferLoadingEnabled = false;
    mockCapabilities.programmaticToolsEnabled = false;
    mockCapabilities.backgroundToolsEnabled = false;
    mockCapabilities.toolIntentsEnabled = false;
  });

  test('renders one row per tool', () => {
    render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByTestId('tool-mcp:srv:a')).toBeInTheDocument();
    expect(screen.getByTestId('tool-mcp:srv:b')).toBeInTheDocument();
  });

  test('lists tools by display name, ignoring case and comparing numbers by value', () => {
    const rawTools = [
      { tool_id: 'mcp:srv:t10', metadata: { name: 'tool10' } },
      { tool_id: 'mcp:srv:beta', metadata: { name: 'Beta' } },
      { tool_id: 'mcp:srv:t2', metadata: { name: 'tool2' } },
      { tool_id: 'mcp:srv:alpha', metadata: { name: 'alpha' } },
    ];
    const unsortedItem: McpItem = {
      ...item,
      server: {
        ...item.server,
        tools: rawTools,
      } as never,
      toolCount: 4,
    };
    render(<McpSection agentId="agent_1" item={unsortedItem} />);
    expect(screen.getAllByTestId(/^tool-/).map((el) => el.dataset.testid)).toEqual([
      'tool-mcp:srv:alpha',
      'tool-mcp:srv:beta',
      'tool-mcp:srv:t2',
      'tool-mcp:srv:t10',
    ]);
    expect(rawTools.map((tool) => tool.tool_id)).toEqual([
      'mcp:srv:t10',
      'mcp:srv:beta',
      'mcp:srv:t2',
      'mcp:srv:alpha',
    ]);
  });

  test('breaks display-name ties deterministically by tool_id and tolerates missing names', () => {
    const tiedItem: McpItem = {
      ...item,
      server: {
        ...item.server,
        tools: [
          { tool_id: 'mcp:srv:z_alpha', metadata: { name: 'Alpha' } },
          { tool_id: 'mcp:srv:a_alpha', metadata: { name: 'alpha' } },
          { tool_id: 'mcp:srv:unnamed' },
        ],
      } as never,
      toolCount: 3,
    };
    render(<McpSection agentId="agent_1" item={tiedItem} />);
    expect(screen.getAllByTestId(/^tool-/).map((el) => el.dataset.testid)).toEqual([
      'tool-mcp:srv:unnamed',
      'tool-mcp:srv:a_alpha',
      'tool-mcp:srv:z_alpha',
    ]);
  });

  test('select-all writes sorted tool ids when the server returned them unsorted', () => {
    const unsortedItem: McpItem = {
      ...item,
      server: {
        ...item.server,
        tools: [
          { tool_id: 'mcp:srv:t10', metadata: { name: 'tool10' } },
          { tool_id: 'mcp:srv:t2', metadata: { name: 'tool2' } },
          { tool_id: 'mcp:srv:a', metadata: { name: 'alpha' } },
        ],
      } as never,
      toolCount: 3,
    };
    render(<McpSection agentId="agent_1" item={unsortedItem} />);
    fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_select_all'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_srv', 'mcp:srv:a', 'mcp:srv:t2', 'mcp:srv:t10'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('a database ID alone offers no menu, and Remove sign-in and contact open through the real menu', async () => {
    const user = userEvent.setup();
    const server = { ...item.server, dbId: 'orchard' };
    const { rerender } = render(<McpSection agentId="agent_1" item={{ ...item, server }} />);
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).not.toBeInTheDocument();

    const support_contact = { name: 'Mina Brook', email: 'orchard@example.test' };
    const status = { connectionState: 'disconnected', requiresOAuth: true, signInEnded: true };
    mockGetServerStatusIconProps.mockReturnValue({
      serverStatus: status,
      view: { state: 'needs_authorization', canUse: false, observation: status },
    });
    rerender(
      <McpSection agentId="agent_1" item={{ ...item, server: { ...server, support_contact } }} />,
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();

    const menuButton = screen.getByRole('button', { name: 'com_ui_more_options' });
    await user.click(menuButton);
    const removeItem = await screen.findByRole('menuitem', { name: 'com_ui_mcp_remove_sign_in' });
    await user.click(removeItem);

    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(mockDisconnectServer).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(removeItem).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(menuButton).toHaveFocus();
    });

    await user.click(menuButton);
    await user.click(await screen.findByRole('menuitem', { name: 'com_ui_mcp_contact' }));
    expect(await screen.findByText(support_contact.name)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: support_contact.email })).toHaveAttribute(
      'href',
      'mailto:orchard@example.test',
    );
  });

  test('filtered selection preserves tools outside the results and clears no hidden choices', () => {
    mockGetValues.mockReturnValue(['mcp:srv:a', 'mcp:srv:b']);
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' a ' } });
    fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_deselect_all'));
    expect(mockSetValue).toHaveBeenCalledWith('tools', ['sys__server__sys_mcp_srv', 'mcp:srv:b'], {
      shouldDirty: true,
    });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'missing' } });
    expect(screen.getByText('com_ui_no_results_found')).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  test('customized can find a saved option outside the selection', () => {
    mockCapabilities.toolIntentsEnabled = true;
    mockGetValues.mockReturnValue(['mcp:srv:a']);
    mockGetToolOptions.mockReturnValue({ 'mcp:srv:b': { describe_intent: true } });
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByText('com_ui_mcp_selected'));
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.queryByText('B')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('com_ui_mcp_customized'));
    expect(screen.getByText('B')).toBeInTheDocument();
    expect(screen.queryByText('A')).not.toBeInTheDocument();
  });

  test('distinguishes an expired sign-in from initial setup and keeps the selected subset on retry', () => {
    mockGetValues.mockReturnValue(['mcp:srv:a']);
    const status = { connectionState: 'disconnected', requiresOAuth: true, signInEnded: true };
    mockGetServerStatusIconProps.mockReturnValue({
      serverStatus: status,
      view: { state: 'needs_authorization', canUse: false, observation: status },
    });
    const { rerender } = render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_mcp_status_expired');
    mockInitializeServer.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_reconnect' }));
    mockGetServerStatusIconProps.mockReturnValue({ view: { state: 'succeeded', canUse: true } });
    rerender(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByRole('status')).toHaveTextContent('com_nav_mcp_status_connected');
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('names the state when another manager reports a connecting server', () => {
    mockGetServerStatusIconProps.mockReturnValue({
      serverStatus: {
        connectionState: 'connecting',
        requiresOAuth: true,
      },
      isInitializing: false,
    });

    render(<McpSection agentId="agent_1" item={item} />);

    expect(screen.getByText('com_ui_connecting')).toBeInTheDocument();
  });

  test('toggling a tool writes its id plus the server token into agent.tools', () => {
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByTestId('tool-mcp:srv:a'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_srv', 'mcp:srv:a'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('selecting a current tool replaces stale catalog ids for the same server', () => {
    mockGetValues.mockReturnValue(['removed_mcp_srv', 'dalle']);

    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByTestId('tool-mcp:srv:a'));

    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['dalle', 'sys__server__sys_mcp_srv', 'mcp:srv:a'],
      { shouldDirty: true },
    );
  });

  test('select-all writes every tool id', () => {
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_select_all'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      expect.arrayContaining(['mcp:srv:a', 'mcp:srv:b']),
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('deselect-all strips every tool id but keeps the server attached via its token', () => {
    mockGetValues.mockReturnValue(['mcp:srv:a', 'mcp:srv:b', 'sys__server__sys_mcp_srv']);
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_deselect_all'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_srv'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('starts only newly added tools deferred when the admin default is on', () => {
    mockCapabilities.defaultDeferLoadingEnabled = true;
    mockGetValues.mockImplementation(((name: string) =>
      name === 'tools' ? ['mcp:srv:a'] : undefined) as never);
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByTestId('tool-mcp:srv:b'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tool_options',
      { 'mcp:srv:b': { defer_loading: true } },
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('selection state tracks the watched tools field (re-render on toggle)', () => {
    mockGetValues.mockReturnValue(['mcp:srv:a']);
    render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByTestId('tool-mcp:srv:a')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tool-mcp:srv:b')).toHaveAttribute('aria-pressed', 'false');
  });

  test('renders an inline Connect button when the server is not connected', () => {
    render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByText('com_nav_mcp_connect')).toBeInTheDocument();
  });

  test.each(['disconnected', 'error'] as const)(
    'opens the saved variables from Connect while the server is %s',
    (connectionState) => {
      const onConfigClick = jest.fn();
      mockGetServerStatusIconProps.mockReturnValue({
        serverName: 'srv',
        serverStatus: { connectionState, requiresOAuth: false, configurationState: 'configured' },
        isInitializing: false,
        canCancel: false,
        hasCustomUserVars: true,
        onConfigClick,
      });
      render(<McpSection agentId="agent_1" item={item} />);

      fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
      expect(onConfigClick).toHaveBeenCalledTimes(1);
      expect(mockInitializeServer).not.toHaveBeenCalled();
    },
  );

  test('clicking Connect initializes the server without auto-opening OAuth', () => {
    mockInitializeServer.mockResolvedValue({ success: true });
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    expect(mockInitializeServer).toHaveBeenCalledWith('srv', false);
  });

  test('selects discovered tools after Connect succeeds and the serving replica has no observation', async () => {
    mockInitializeServer.mockResolvedValue({ success: true });
    const { rerender } = render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));

    mockGetServerStatusIconProps.mockReturnValue({
      serverStatus: {
        connectionState: 'disconnected',
        connectionStateSource: 'unobserved',
        requiresOAuth: false,
      },
      view: { state: 'succeeded', canUse: true },
    });
    rerender(<McpSection agentId="agent_1" item={item} />);

    expect(screen.queryByText('com_ui_mcp_status_not_connected')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_nav_mcp_connect' })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(mockSetValue).toHaveBeenCalledWith(
        'tools',
        ['sys__server__sys_mcp_srv', 'mcp:srv:a', 'mcp:srv:b'],
        { shouldDirty: true },
      ),
    );
  });

  test('opens the sign-in step only when initialize reports oauthRequired', async () => {
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/authorize?x=1',
    });
    const titledItem: McpItem = {
      ...item,
      name: 'GitHub',
      server: { ...item.server, metadata: { name: 'GitHub', description: 'desc' } } as never,
    };
    render(<McpSection agentId="agent_1" item={titledItem} />);
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    const dialog = await screen.findByTestId('sign-in-dialog');
    expect(dialog).toHaveTextContent('srv');
  });

  test.each([true, false])(
    'offers cancellation for pending OAuth (local initialization=%s)',
    (isInitializing) => {
      mockGetServerStatusIconProps.mockReturnValue({
        serverStatus: { connectionState: 'connecting', requiresOAuth: true },
        isInitializing,
        canCancel: true,
        onCancel: mockCancelOAuth,
      });

      render(<McpSection agentId="agent_1" item={item} />);

      const cancel = screen.getByRole('button', { name: 'com_ui_cancel' });
      expect(cancel).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'com_nav_mcp_connect' })).not.toBeInTheDocument();
      fireEvent.click(cancel);
      expect(mockCancelOAuth).toHaveBeenCalledTimes(1);
      expect(mockInitializeServer).not.toHaveBeenCalled();
    },
  );

  test('keeps Connect disabled until initialization becomes cancellable', () => {
    mockGetServerStatusIconProps.mockReturnValue({
      isInitializing: true,
      canCancel: false,
    });

    render(<McpSection agentId="agent_1" item={item} />);

    expect(screen.getByRole('button', { name: 'com_nav_mcp_connect' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'com_ui_cancel' })).not.toBeInTheDocument();
  });

  test('cancelling closes OAuth and prevents a late connection from selecting tools', async () => {
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/authorize',
    });
    const { rerender } = render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();

    mockGetServerStatusIconProps.mockReturnValue({
      isInitializing: true,
      canCancel: true,
      onCancel: mockCancelOAuth,
    });
    rerender(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));

    expect(screen.queryByTestId('sign-in-dialog')).not.toBeInTheDocument();
    expect(mockCancelOAuth).toHaveBeenCalledTimes(1);
    mockGetServerStatusIconProps.mockReturnValue({
      serverStatus: { connectionState: 'connected' },
      isInitializing: false,
      canCancel: false,
    });
    rerender(<McpSection agentId="agent_1" item={item} />);
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('allows a fresh OAuth attempt after cancellation', async () => {
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/first',
    });
    const { rerender } = render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();

    mockGetServerStatusIconProps.mockReturnValue({
      isInitializing: true,
      canCancel: true,
      onCancel: mockCancelOAuth,
    });
    rerender(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));

    mockGetServerStatusIconProps.mockReturnValue({ view: { state: 'connected', canUse: true } });
    rerender(<McpSection agentId="agent_1" item={item} />);
    mockGetServerStatusIconProps.mockReturnValue(null);
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/second',
    });
    rerender(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();
  });

  test('shows empty hint when the server exposes no tools', () => {
    const empty: McpItem = {
      ...item,
      server: { ...item.server, tools: [] } as never,
      toolCount: 0,
    };
    render(<McpSection agentId="agent_1" item={empty} />);
    expect(screen.getByText('com_ui_tools_mcp_no_tools')).toBeInTheDocument();
  });

  test.each([true, false])(
    'lets a ready server attach runtime tools (requestScoped=%s)',
    (requestScoped) => {
      const runtimeItem: McpItem = {
        ...item,
        server: {
          ...item.server,
          tools: [],
          isConnected: !requestScoped,
          isReadyForAgent: true,
          requestScoped,
        } as never,
        toolCount: 0,
      };

      render(<McpSection agentId="agent_1" item={runtimeItem} />);

      expect(screen.getByText('com_ui_tools_mcp_runtime_tools_available')).toBeInTheDocument();
      expect(mockSetValue).not.toHaveBeenCalled();

      fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_select_all'));
      expect(mockSetValue).toHaveBeenCalledWith(
        'tools',
        ['sys__server__sys_mcp_srv', 'sys__all__sys_mcp_srv'],
        { shouldDirty: true },
      );
    },
  );

  test.each([true, false])(
    'detaches runtime tools without affecting unrelated tools (requestScoped=%s)',
    (requestScoped) => {
      mockGetValues.mockReturnValue([
        'sys__server__sys_mcp_srv',
        'sys__all__sys_mcp_srv',
        'search_mcp_srv',
        'dalle',
      ]);
      const runtimeItem: McpItem = {
        ...item,
        server: {
          ...item.server,
          tools: [],
          isConnected: true,
          isReadyForAgent: true,
          requestScoped,
        } as never,
        toolCount: 0,
      };

      render(<McpSection agentId="agent_1" item={runtimeItem} />);

      expect(screen.getByText('com_ui_tools_mcp_runtime_tools')).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_deselect_all'));
      expect(mockSetValue).toHaveBeenCalledWith('tools', ['dalle'], { shouldDirty: true });
    },
  );

  test.each([true, false])(
    'does not offer runtime attachment before readiness (requestScoped=%s)',
    (requestScoped) => {
      const disconnectedRuntimeItem: McpItem = {
        ...item,
        server: {
          ...item.server,
          tools: [],
          isConnected: false,
          requestScoped,
        } as never,
        toolCount: 0,
      };

      render(<McpSection agentId="agent_1" item={disconnectedRuntimeItem} />);

      expect(screen.queryByLabelText('com_ui_tools_mcp_select_all')).not.toBeInTheDocument();
      expect(
        screen.queryByText('com_ui_tools_mcp_runtime_tools_available'),
      ).not.toBeInTheDocument();
      expect(screen.getByText('com_ui_tools_mcp_no_tools')).toBeInTheDocument();
      expect(mockSetValue).not.toHaveBeenCalled();
    },
  );

  test('attaches after OAuth succeeds with an empty catalog, but waits for catalog loading', async () => {
    const empty: McpItem = {
      ...item,
      server: { ...item.server, tools: [], isReadyForAgent: false, requestScoped: false },
      toolCount: 0,
    };
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/authorize',
    });
    const { rerender } = render(<McpSection agentId="agent_1" item={empty} />);
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();

    mockMcpServersMap.mockReturnValue(
      new Map([
        [
          'srv',
          {
            ...empty.server,
            isConnected: true,
            isReadyForAgent: true,
          },
        ],
      ]),
    );
    mockMcpToolsLoading = true;
    rerender(<McpSection agentId="agent_1" item={empty} />);
    expect(screen.queryByTestId('sign-in-dialog')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_tools_mcp_select_all')).not.toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();

    mockMcpToolsLoading = false;
    rerender(<McpSection agentId="agent_1" item={empty} />);
    await waitFor(() =>
      expect(mockSetValue).toHaveBeenCalledWith(
        'tools',
        ['sys__server__sys_mcp_srv', 'sys__all__sys_mcp_srv'],
        { shouldDirty: true },
      ),
    );
    rerender(<McpSection agentId="agent_1" item={empty} />);
    expect(mockSetValue).toHaveBeenCalledTimes(1);
  });

  test('an explicitly unready server cannot attach despite a stale connected flag', () => {
    render(
      <McpSection
        agentId="agent_1"
        item={{
          ...item,
          toolCount: 0,
          server: {
            ...item.server,
            tools: [],
            isConnected: true,
            isReadyForAgent: false,
          },
        }}
      />,
    );
    expect(screen.queryByLabelText('com_ui_tools_mcp_select_all')).not.toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('deferred connect attaches the whole server via the mcp_all wildcard', async () => {
    // Request-scoped servers (runtime {{LIBRECHAT_BODY_*}} placeholders) defer
    // their connection to the next chat turn, so no tool list arrives here —
    // Connect should attach the server-wide wildcard instead of waiting.
    mockInitializeServer.mockResolvedValue({ success: true, connectionDeferred: true });
    mockIsConnectionDeferred.mockReturnValue(true);
    const empty: McpItem = {
      ...item,
      server: { ...item.server, tools: [] } as never,
      toolCount: 0,
    };
    render(<McpSection agentId="agent_1" item={empty} />);
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    await waitFor(() =>
      expect(mockSetValue).toHaveBeenCalledWith(
        'tools',
        ['sys__server__sys_mcp_srv', 'sys__all__sys_mcp_srv'],
        expect.objectContaining({ shouldDirty: true }),
      ),
    );
  });

  test('deferred connect does not duplicate an already-attached wildcard', async () => {
    mockInitializeServer.mockResolvedValue({ success: true, connectionDeferred: true });
    mockIsConnectionDeferred.mockReturnValue(true);
    mockGetValues.mockReturnValue(['sys__server__sys_mcp_srv', 'sys__all__sys_mcp_srv']);
    const empty: McpItem = {
      ...item,
      server: { ...item.server, tools: [] } as never,
      toolCount: 0,
    };
    render(<McpSection agentId="agent_1" item={empty} />);
    fireEvent.click(screen.getByText('com_nav_mcp_connect'));
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalled());
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('wildcard attachment shows every enumerable tool as selected', () => {
    // The mcp_all wildcard grants every tool at runtime; if the server's tools
    // become enumerable, the display must reflect that instead of showing
    // unchecked boxes while runtime grants everything.
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByTestId('tool-mcp:srv:a')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tool-mcp:srv:b')).toHaveAttribute('aria-pressed', 'true');
  });

  test('touching a selection converts the wildcard to concrete tool ids', () => {
    // With a wildcard attached and tools enumerable, deselecting one tool must
    // rewrite the form with the remaining concrete ids and drop the wildcard —
    // otherwise runtime would still grant every tool while the UI shows a subset.
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByTestId('tool-mcp:srv:a'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_srv', 'mcp:srv:b'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('bulk intent toggle renders only when the tool_intents capability is enabled', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    const { unmount } = render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.queryByRole('button', { name: 'com_ui_mcp_intent_all' })).not.toBeInTheDocument();
    unmount();

    mockCapabilities.toolIntentsEnabled = true;
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_intent_all' }));
    expect(mockToggleIntentAll).toHaveBeenCalledWith(item.server.tools);
  });

  test('bulk programmatic toggle requires Code Interpreter to be available and selected', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    mockCapabilities.programmaticToolsEnabled = true;
    const { unmount } = render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByRole('button', { name: 'com_ui_mcp_programmatic_all' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    unmount();

    mockCapabilities.codeEnabled = true;
    mockCodeInterpreterSelected.mockReturnValue(true);
    render(<McpSection agentId="agent_1" item={item} />);
    expect(screen.getByRole('button', { name: 'com_ui_mcp_programmatic_all' })).not.toHaveAttribute(
      'aria-disabled',
    );
  });

  test('bulk programmatic toggle can clear a legacy programmatic configuration', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    mockCapabilities.programmaticToolsEnabled = true;
    mockAreAllToolsProgrammatic.mockReturnValue(true);

    render(<McpSection agentId="agent_1" item={item} />);

    expect(
      screen.getByRole('button', { name: 'com_ui_mcp_unprogrammatic_all' }),
    ).not.toHaveAttribute('aria-disabled');
  });

  test('bulk background toggle uses the shared semantic pressed state', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    mockCapabilities.backgroundToolsEnabled = true;
    mockAreAllToolsBackground.mockReturnValue(true);

    render(<McpSection agentId="agent_1" item={item} />);

    expect(screen.getByRole('button', { name: 'com_ui_mcp_unbackground_all' })).toHaveClass(
      'border-series-1',
      'text-series-1',
      'hover:text-series-1',
    );
  });

  test('bulk intent skips programmatic-only tools (label can never reach them)', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    mockCapabilities.toolIntentsEnabled = true;
    mockIsToolProgrammaticOnly.mockImplementation((toolId: string) => toolId === 'mcp:srv:a');
    render(<McpSection agentId="agent_1" item={item} />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_mcp_intent_all' }));
    expect(mockToggleIntentAll).toHaveBeenCalledWith([
      expect.objectContaining({ tool_id: 'mcp:srv:b' }),
    ]);
  });

  test('legacy raw-keyed form ids show as selected for a special-character server', () => {
    /** Tool ids in the catalog now embed the normalized server name; an agent
     *  saved before that convention must still show its tools checked. */
    const specialItem: McpItem = {
      ...item,
      id: 'Connector: Company',
      name: 'Connector: Company',
      server: {
        serverName: 'Connector: Company',
        isConfigured: true,
        tools: [{ tool_id: 'search_mcp_Connector__Company', name: 'Search' }],
        metadata: { description: 'desc' },
      } as never,
      toolCount: 1,
    };
    mockGetValues.mockReturnValue(['search_mcp_Connector: Company']);
    render(<McpSection agentId="agent_1" item={specialItem} />);
    expect(screen.getByTestId('tool-search_mcp_Connector__Company')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  test('selection updates REPLACE legacy raw-keyed ids instead of letting them survive', () => {
    const specialItem: McpItem = {
      ...item,
      id: 'Connector: Company',
      name: 'Connector: Company',
      server: {
        serverName: 'Connector: Company',
        isConfigured: true,
        tools: [{ tool_id: 'search_mcp_Connector__Company', name: 'Search' }],
        metadata: { description: 'desc' },
      } as never,
      toolCount: 1,
    };
    mockGetValues.mockReturnValue(['search_mcp_Connector: Company']);
    render(<McpSection agentId="agent_1" item={specialItem} />);
    /** Deselecting the (legacy-selected) tool must drop the raw id rather
     *  than leave it behind for the runtime heal to keep active. */
    fireEvent.click(screen.getByTestId('tool-search_mcp_Connector__Company'));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_Connector: Company'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('migrates legacy raw-keyed tool_options to the current normalized ids', () => {
    /** Persisted options must be readable and clearable through the toggles,
     *  which index by the normalized catalog id; an existing normalized entry
     *  wins over the legacy one on collision. */
    const specialItem: McpItem = {
      ...item,
      id: 'Connector: Company',
      name: 'Connector: Company',
      server: {
        serverName: 'Connector: Company',
        isConfigured: true,
        tools: [{ tool_id: 'search_mcp_Connector__Company', name: 'Search' }],
        metadata: { description: 'desc' },
      } as never,
      toolCount: 1,
    };
    mockGetToolOptions.mockReturnValue({
      'search_mcp_Connector: Company': { run_in_background: true, defer_loading: true },
      search_mcp_Connector__Company: { run_in_background: false },
      other_tool: { describe_intent: true },
    });
    render(<McpSection agentId="agent_1" item={specialItem} />);
    expect(mockSetValue).toHaveBeenCalledWith('tool_options', {
      other_tool: { describe_intent: true },
      search_mcp_Connector__Company: { run_in_background: false, defer_loading: true },
    });
  });

  test('never migrates keys of a SHADOWED server (normalized slot claimed by another)', () => {
    /** With servers `foo` and `foo!`, rewriting `search_mcp_foo!` would land
     *  on `search_mcp_foo` — the WINNER server's key — so saving would apply
     *  the shadowed server's defer/background/intent settings to the other
     *  server's tool. The runtime heal leaves shadowed keys raw; the form
     *  migration must fail closed the same way. */
    mockMcpServersMap.mockReturnValue(
      new Map<string, object>([
        ['foo', {}],
        ['foo!', {}],
      ]),
    );
    const shadowedServer: McpItem = {
      ...item,
      id: 'foo!',
      name: 'foo!',
      server: {
        serverName: 'foo!',
        isConfigured: true,
        tools: [{ tool_id: 'search_mcp_foo', name: 'Search' }],
        metadata: { description: 'desc' },
      } as never,
      toolCount: 1,
    };
    mockGetToolOptions.mockReturnValue({
      'search_mcp_foo!': { run_in_background: true },
    });
    render(<McpSection agentId="agent_1" item={shadowedServer} />);
    expect(mockSetValue).not.toHaveBeenCalledWith('tool_options', expect.anything());
  });

  test('never migrates entries that belong to a LONGER server sharing this suffix', () => {
    /** With servers `!bar` and `foo_mcp_!bar`, the longer server's legacy key
     *  also suffix-ends with `_mcp_!bar` — opening the shorter server's dialog
     *  must not reassign or corrupt the longer server's persisted settings. */
    mockMcpServersMap.mockReturnValue(
      new Map<string, object>([
        ['!bar', {}],
        ['foo_mcp_!bar', {}],
      ]),
    );
    const shortServer: McpItem = {
      ...item,
      id: '!bar',
      name: '!bar',
      server: {
        serverName: '!bar',
        isConfigured: true,
        tools: [{ tool_id: 'search_mcp_bar', name: 'Search' }],
        metadata: { description: 'desc' },
      } as never,
      toolCount: 1,
    };
    mockGetToolOptions.mockReturnValue({
      'search_mcp_foo_mcp_!bar': { run_in_background: true },
    });
    render(<McpSection agentId="agent_1" item={shortServer} />);
    expect(mockSetValue).not.toHaveBeenCalledWith('tool_options', expect.anything());
  });

  test('shows the runtime-tools hint when attached via the wildcard', () => {
    mockGetValues.mockReturnValue(['sys__all__sys_mcp_srv']);
    const empty: McpItem = {
      ...item,
      server: { ...item.server, tools: [] } as never,
      toolCount: 0,
    };
    render(<McpSection agentId="agent_1" item={empty} />);
    expect(screen.getByText('com_ui_tools_mcp_runtime_tools')).toBeInTheDocument();
  });

  const renderExpiredServer = (initial: string[]) => {
    let formTools = [...initial];
    mockGetValues.mockImplementation(() => formTools);
    mockSetValue.mockImplementation((field: string, next: string[]) => {
      if (field === 'tools') formTools = next;
    });
    const expiredItem: McpItem = {
      ...item,
      server: { ...item.server, tools: [], isConnected: false, isReadyForAgent: false } as never,
      toolCount: 0,
    };
    const loadedTools = [
      { tool_id: 'a_mcp_srv', metadata: { name: 'A' } },
      { tool_id: 'b_mcp_srv', metadata: { name: 'B' } },
    ];
    const view = render(<McpSection agentId="agent_1" item={expiredItem} />);
    const rerender = () => view.rerender(<McpSection agentId="agent_1" item={expiredItem} />);
    const settleConnected = (oauth = false) => {
      mockGetServerStatusIconProps.mockReturnValue({
        serverName: 'srv',
        serverStatus: { connectionState: 'connected', requiresOAuth: oauth },
        view: { state: 'succeeded', canUse: true },
        isInitializing: false,
        canCancel: false,
      });
      mockMcpServersMap.mockReturnValue(
        new Map([
          [
            'srv',
            { ...expiredItem.server, tools: loadedTools, isConnected: true, isReadyForAgent: true },
          ],
        ]),
      );
      rerender();
      rerender();
    };
    const expire = () => {
      mockGetServerStatusIconProps.mockReturnValue(null);
      mockMcpServersMap.mockReturnValue(new Map());
      rerender();
    };
    return { rerender, settleConnected, expire, getTools: () => formTools };
  };

  test('keeps a chosen tool after sign-in expires and reconnects', async () => {
    const initial = ['sys__server__sys_mcp_srv', 'a_mcp_srv'];
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/authorize',
    });
    const { settleConnected, getTools } = renderExpiredServer(initial);

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();
    settleConnected(true);

    expect(getTools()).toEqual(initial);
    expect(screen.getByTestId('tool-a_mcp_srv')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tool-b_mcp_srv')).toHaveAttribute('aria-pressed', 'false');
  });

  test('selects all tools on connect when only the server marker is present', async () => {
    mockInitializeServer.mockResolvedValue({ success: true });
    const { settleConnected, rerender, expire, getTools } = renderExpiredServer([
      'sys__server__sys_mcp_srv',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalledWith('srv', false));
    settleConnected();

    await waitFor(() =>
      expect(getTools()).toEqual(['sys__server__sys_mcp_srv', 'a_mcp_srv', 'b_mcp_srv']),
    );
    rerender();
    expect(screen.getByTestId('tool-a_mcp_srv')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('tool-b_mcp_srv')).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByLabelText('com_ui_tools_mcp_deselect_all'));
    expect(getTools()).toEqual(['sys__server__sys_mcp_srv']);
    expire();
    mockInitializeServer.mockResolvedValue({
      success: true,
      oauthRequired: true,
      oauthUrl: 'https://oauth.example/authorize',
    });
    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    expect(await screen.findByTestId('sign-in-dialog')).toBeInTheDocument();
    settleConnected(true);
    expect(getTools()).toEqual(['sys__server__sys_mcp_srv', 'a_mcp_srv', 'b_mcp_srv']);
  });

  test('does not turn a chosen tool into the wildcard on a deferred server', async () => {
    const initial = ['sys__server__sys_mcp_srv', 'a_mcp_srv'];
    mockInitializeServer.mockResolvedValue({ success: true, connectionDeferred: true });
    const { rerender, getTools } = renderExpiredServer(initial);

    fireEvent.click(screen.getByRole('button', { name: 'com_nav_mcp_connect' }));
    await waitFor(() => expect(mockInitializeServer).toHaveBeenCalledWith('srv', false));
    mockIsConnectionDeferred.mockReturnValue(true);
    rerender();
    rerender();

    expect(getTools()).toEqual(initial);
  });
});
