import '@testing-library/jest-dom/extend-expect';
import { fireEvent, render, screen } from '@testing-library/react';
import type { AgentSubagentsConfig } from 'librechat-data-provider';
import type { SVGProps } from 'react';
import ToolsMarketplaceDialog from '../ToolsMarketplaceDialog';

const mockSetValue = jest.fn();
const mockGetValues = jest.fn((_: string): unknown => []);
let mockWatchedTools: string[] = [];
let mockExecuteCode = false;
let mockMcpServersMap = new Map<string, object>();
let mockIsDesktop = true;
let mockCapabilities = ['execute_code', 'tools', 'subagents'];
let mockSubagents: AgentSubagentsConfig = {
  enabled: false,
  allowSelf: false,
  agent_ids: ['reviewer'],
};
let mockEdges: Array<{ from: string; to: string; edgeType?: 'handoff' | 'direct' }> = [];

jest.mock('react-hook-form', () => ({
  useFormContext: () => ({
    control: {},
    getValues: mockGetValues,
    setValue: mockSetValue,
  }),
  useWatch: ({ name }: { name: string }) => {
    const map: Record<string, unknown> = {
      subagents: mockSubagents,
      edges: mockEdges,
      tools: mockWatchedTools,
      skills: [],
      execute_code: mockExecuteCode,
      web_search: false,
      file_search: false,
      artifacts: '',
      context_files: [],
      knowledge_files: [],
      code_files: [],
    };
    return map[name];
  },
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    agentsConfig: { capabilities: mockCapabilities },
    regularTools: [{ pluginKey: 'dalle', name: 'DALL-E', description: 'Images' }],
    mcpServersMap: mockMcpServersMap,
    actions: [],
    availableMCPServersMap: {},
  }),
}));

const mockToggleFavorite = jest.fn();
let mockFavoriteKeys = new Set<string>();

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useAgentCapabilities: () => ({ defaultDeferLoadingEnabled: false }),
  useHasAccess: () => true,
  useMCPServerManager: () => ({ getServerStatusIconProps: () => null }),
  useCategories: () => ({ categories: [] }),
  useAuthContext: () => ({ user: { id: 'u1' } }),
  useToolFavorites: () => ({
    favoriteKeys: mockFavoriteKeys,
    toggle: mockToggleFavorite,
    isFavorite: (item: { kind: string; id: string }) =>
      mockFavoriteKeys.has(`${item.kind}:${item.id}`),
    isLoading: false,
  }),
}));

jest.mock('@ariakit/react/menu', () => ({
  MenuButton: ({ render }: { render: React.ReactNode }) => render,
}));

jest.mock('~/data-provider', () => ({
  useGetToolFavoritesQuery: () => ({ data: [] }),
  useGetStartupConfig: () => ({ data: undefined }),
}));

jest.mock('react-router-dom', () => ({
  useNavigate: () => jest.fn(),
}));

let mockFileEntries: {
  contextFiles: Array<[string, unknown]>;
  knowledgeFiles: Array<[string, unknown]>;
  codeFiles: Array<[string, unknown]>;
} = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };

jest.mock('../hooks', () => {
  const { buildCatalog } = jest.requireActual('../items/catalog');
  const { deriveSelectedItems } = jest.requireActual('../items/selectors');
  return {
    useUninstallToolCredentials: () => jest.fn(),
    useAgentFileEntries: () => mockFileEntries,
    /** Mirrors the real pipeline over the mocked panel context + form watches. */
    useAgentItems: ({ agentId }: { agentId: string }) => {
      const { useAgentPanelContext } = jest.requireMock('~/Providers');
      const { useWatch } = jest.requireMock('react-hook-form');
      const { agentsConfig, regularTools, mcpServersMap, actions } = useAgentPanelContext();
      const agentActions = (actions ?? []).filter(
        (a: { agent_id: string }) => a.agent_id === agentId,
      );
      const tools = (useWatch({ name: 'tools' }) ?? []) as string[];
      const catalog = buildCatalog({
        agentsConfig: { capabilities: agentsConfig?.capabilities ?? [] },
        regularTools: regularTools ?? [],
        mcpServersMap: mcpServersMap ?? new Map(),
        skills: [],
        actions: agentActions,
        permissions: {
          mcp: true,
          skills: false,
          webSearch: true,
          runCode: true,
          fileSearch: true,
          agentBuilder: true,
          artifacts: true,
          schedules: true,
          events: true,
        },
        showMemory: mockCapabilities.includes('memory'),
      });
      const selected = deriveSelectedItems(
        {
          subagents: useWatch({ name: 'subagents' }),
          edges: useWatch({ name: 'edges' }),
          execute_code: (useWatch({ name: 'execute_code' }) ?? false) as boolean,
          web_search: (useWatch({ name: 'web_search' }) ?? false) as boolean,
          file_search: (useWatch({ name: 'file_search' }) ?? false) as boolean,
          memory: false,
          artifacts: (useWatch({ name: 'artifacts' }) ?? '') as string,
          tools,
          skills: [],
          context_files: [],
          knowledge_files: [],
          code_files: [],
        },
        catalog,
        agentActions,
        agentsConfig?.capabilities ?? [],
      );
      return { catalog, selected, tools };
    },
  };
});

jest.mock('@librechat/client', () => {
  const React = jest.requireActual('react');
  const passthrough =
    (tag: string) =>
    ({ children, asChild, ...rest }: any) =>
      React.createElement(asChild ? React.Fragment : tag, asChild ? null : rest, children);
  return {
    FilterInput: jest.requireActual('@librechat/client').FilterInput,
    TooltipAnchor: ({ render }: any) => render,
    Button: ({ children, onClick, asChild, ...rest }: any) =>
      asChild
        ? React.createElement(React.Fragment, null, children)
        : React.createElement('button', { onClick, type: 'button', ...rest }, children),
    Input: React.forwardRef((props: any, ref: any) =>
      React.createElement('input', { ...props, ref }),
    ),
    DropdownPopup: ({ trigger }: { trigger: React.ReactNode }) =>
      React.createElement('div', null, trigger),
    OGDialog: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
      open ? React.createElement('div', null, children) : null,
    OGDialogContent: passthrough('div'),
    OGDialogHeader: passthrough('div'),
    OGDialogTitle: passthrough('h2'),
    OGDialogDescription: passthrough('p'),
    OGDialogClose: ({ children, asChild }: any) =>
      asChild
        ? React.createElement(React.Fragment, null, children)
        : React.createElement('button', { type: 'button' }, children),
    VerifiedIcon: ({
      monochrome: _monochrome,
      ...props
    }: SVGProps<SVGSVGElement> & { monochrome?: boolean }) => React.createElement('svg', props),
    useMediaQuery: () => mockIsDesktop,
    useToastContext: () => ({ showToast: jest.fn() }),
  };
});

jest.mock('../ItemDialog/ItemDialog', () => ({
  __esModule: true,
  default: ({ item }: { item: unknown }) => (item ? <div data-testid="item-dialog" /> : null),
}));
jest.mock('../ItemDialog/AddMcpServerDialog', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="add-mcp-dialog" /> : null),
}));

describe('ToolsMarketplaceDialog', () => {
  beforeEach(() => {
    mockSetValue.mockClear();
    mockGetValues.mockClear();
    mockGetValues.mockReturnValue([]);
    mockWatchedTools = [];
    mockExecuteCode = false;
    mockMcpServersMap = new Map();
    mockToggleFavorite.mockClear();
    mockFavoriteKeys = new Set<string>();
    mockIsDesktop = true;
    mockCapabilities = ['execute_code', 'tools', 'subagents'];
    mockSubagents = { enabled: false, allowSelf: false, agent_ids: ['reviewer'] };
    mockEdges = [];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
  });

  test('renders cards from catalog when open', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    expect(screen.getByText('DALL-E')).toBeInTheDocument();
  });

  test('does not render anything when closed', () => {
    const { container } = render(
      <ToolsMarketplaceDialog open={false} onOpenChange={jest.fn()} agentId="a1" />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  test('clicking a tool card calls setValue on tools array with the id appended', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /DALL-E/ }));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      expect.arrayContaining(['dalle']),
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('an action endpoint is never offered for removal as a missing plugin', () => {
    mockCapabilities = ['tools', 'actions'];
    mockWatchedTools = ['lookup_action_example_com'];
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    expect(
      screen.queryByRole('button', { name: /com_ui_tools_unavailable/ }),
    ).not.toBeInTheDocument();
  });

  test('a removed plugin can be detached without losing an unavailable server or capability', () => {
    mockWatchedTools = ['old-plugin', 'mcp_archive', 'schedule', 'dalle'];
    mockGetValues.mockReturnValue(mockWatchedTools);
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'com_ui_tools_unavailable com_ui_tools_kind_tools com_ui_tools_unavailable_status',
        pressed: true,
      }),
    );
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['mcp_archive', 'schedule', 'dalle'],
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test('routes a file-holding built-in to its file dialog instead of clearing the flag', () => {
    /** Clearing the flag here left the row still selected (it reads the file count) while
     *  the save wrote the tool off the flag alone, silently dropping it from the agent. */
    mockExecuteCode = true;
    mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [['c1', {}]] };

    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_run_code/ }));

    expect(mockSetValue).not.toHaveBeenCalledWith('execute_code', false, expect.anything());
  });

  test('disabling Code Interpreter clears programmatic MCP callers immediately', () => {
    mockExecuteCode = true;
    mockGetValues.mockImplementation((name: string) =>
      name === 'tool_options'
        ? {
            search: { allowed_callers: ['code_execution'], defer_loading: true },
            direct: { allowed_callers: ['direct'] },
          }
        : [],
    );

    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_run_code/ }));

    expect(mockSetValue).toHaveBeenCalledWith('execute_code', false, { shouldDirty: true });
    expect(mockSetValue).toHaveBeenCalledWith(
      'tool_options',
      {
        search: { defer_loading: true },
        direct: { allowed_callers: ['direct'] },
      },
      { shouldDirty: true },
    );
  });

  test.each([
    ['com_ui_artifact_library', { tools: ['artifact_tools'], artifacts: '' }],
    ['com_ui_artifacts', { tools: [], artifacts: 'default' }],
  ])('turning on %s turns the other kind of artifacts off', (name, expected) => {
    mockCapabilities = ['artifacts', 'artifact_tools'];
    const isLibrary = name === 'com_ui_artifact_library';
    const form: Record<string, unknown> = {
      tools: isLibrary ? [] : ['artifact_tools'],
      artifacts: isLibrary ? 'default' : '',
    };
    mockWatchedTools = isLibrary ? [] : ['artifact_tools'];
    mockGetValues.mockImplementation((field: string) => form[field]);
    mockSetValue.mockImplementation((field: string, value: unknown) => {
      form[field] = value;
    });

    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${name}\\b(?!_)`) }));

    expect(form).toEqual(expected);
    mockSetValue.mockReset();
  });

  test.each([
    ['none', null],
    [undefined, undefined],
    ['read', 'read'],
  ])('adding memory to an agent with the choice %s leaves %s', (memory_access, expected) => {
    mockCapabilities = ['memory'];
    const form: Record<string, unknown> = { tools: [], memory_access };
    mockGetValues.mockImplementation((field: string) => form[field]);
    mockSetValue.mockImplementation((field: string, value: unknown) => {
      form[field] = value;
    });

    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /^com_ui_memory/ }));

    expect(form.memory).toBe(true);
    expect(form.memory_access).toBe(expected);
    mockSetValue.mockReset();
  });

  test('typing in search input filters the catalog', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    const input = screen.getByPlaceholderText('com_ui_tools_marketplace_search');
    fireEvent.change(input, { target: { value: 'zzz' } });
    expect(screen.getByText('com_ui_tools_search_no_results')).toBeInTheDocument();
  });

  test('clicking an unselected tool card toggles it without opening the detail pane', () => {
    mockSetValue.mockClear();
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /DALL-E/ }));
    expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      expect.arrayContaining(['dalle']),
      expect.objectContaining({ shouldDirty: true }),
    );
  });

  test.each([
    [true, false, true],
    [false, true, true],
    [false, true, undefined],
  ])(
    'attaches a ready empty catalog (requestScoped=%s, connected=%s, ready=%s)',
    (requestScoped, isConnected, isReadyForAgent) => {
      mockMcpServersMap = new Map([
        [
          'runtime',
          {
            serverName: 'runtime',
            tools: [],
            isConfigured: true,
            isConnected,
            isReadyForAgent,
            requestScoped,
            metadata: { name: 'runtime', pluginKey: 'runtime', description: '' },
          },
        ],
      ]);

      render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
      fireEvent.click(screen.getByRole('button', { name: /runtime/ }));

      expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
      expect(mockSetValue).toHaveBeenCalledWith(
        'tools',
        ['sys__server__sys_mcp_runtime', 'sys__all__sys_mcp_runtime'],
        { shouldDirty: true },
      );
    },
  );

  test('keeps concrete tool selection for an ordinary server with a populated catalog', () => {
    mockMcpServersMap = new Map([
      [
        'enumerated',
        {
          serverName: 'enumerated',
          tools: [{ tool_id: 'search_mcp_enumerated' }, { tool_id: 'read_mcp_enumerated' }],
          isConfigured: true,
          isConnected: true,
          isReadyForAgent: true,
          requestScoped: false,
          metadata: { name: 'enumerated', description: '' },
        },
      ],
    ]);
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(
      screen.getByRole('button', { name: /enumerated.*com_nav_mcp_status_connected/ }),
    );
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['sys__server__sys_mcp_enumerated', 'search_mcp_enumerated', 'read_mcp_enumerated'],
      { shouldDirty: true },
    );
  });

  test.each([true, false])(
    'removes a selected zero-tool server (requestScoped=%s)',
    (requestScoped) => {
      const selectedTools = [
        'sys__server__sys_mcp_runtime',
        'sys__all__sys_mcp_runtime',
        'search_mcp_runtime',
        'dalle',
      ];
      mockWatchedTools = selectedTools;
      mockGetValues.mockReturnValue(selectedTools);
      mockMcpServersMap = new Map([
        [
          'runtime',
          {
            serverName: 'runtime',
            tools: [],
            isConfigured: true,
            isConnected: true,
            isReadyForAgent: true,
            requestScoped,
            metadata: { name: 'runtime', pluginKey: 'runtime', description: '' },
          },
        ],
      ]);

      render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
      fireEvent.click(screen.getByRole('button', { name: /runtime/ }));

      expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
      expect(mockSetValue).toHaveBeenCalledWith('tools', ['dalle'], { shouldDirty: true });
    },
  );

  test.each([
    ['an ordinary disconnected', false, false, undefined],
    ['a disconnected request-scoped', true, false, undefined],
    ['an explicitly unready connected', false, true, false],
  ])(
    'clicking %s zero-tool server opens setup without changing the form',
    (_description, requestScoped, isConnected, isReadyForAgent) => {
      mockMcpServersMap = new Map([
        [
          'setup-required',
          {
            serverName: 'setup-required',
            tools: [],
            isConfigured: true,
            isConnected,
            requestScoped,
            isReadyForAgent,
            metadata: {
              name: 'setup-required',
              pluginKey: 'setup-required',
              description: '',
            },
          },
        ],
      ]);

      render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
      fireEvent.click(screen.getByRole('button', { name: /setup-required/ }));

      expect(screen.getByTestId('item-dialog')).toBeInTheDocument();
      expect(mockSetValue).not.toHaveBeenCalled();
    },
  );

  test('clicking a card star toggles the favorite without selecting the tool', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_favorite' })[0]);
    expect(mockToggleFavorite).toHaveBeenCalledTimes(1);
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('the Favorites view shows only favorited items', () => {
    mockFavoriteKeys = new Set(['tool:dalle']);
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_tools_view_favorites/ }));
    expect(screen.getByText('DALL-E')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_run_code')).not.toBeInTheDocument();
  });

  test('the Favorites view is empty without favorites', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_tools_view_favorites/ }));
    expect(screen.getByText('com_ui_tools_view_favorites_empty')).toBeInTheDocument();
  });

  test('filters the catalog on small screens', () => {
    mockIsDesktop = false;
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    expect(screen.getByRole('group', { name: 'com_ui_tools_marketplace' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /com_ui_tools_view_favorites/ }));
    expect(screen.getByText('com_ui_tools_view_favorites_empty')).toBeInTheDocument();
  });
});

describe('native collaboration tools', () => {
  beforeEach(() => {
    mockCapabilities = ['execute_code', 'tools', 'subagents'];
    mockSetValue.mockClear();
    mockGetValues.mockReset();
    mockGetValues.mockReturnValue([]);
    mockSubagents = { enabled: false, allowSelf: false, agent_ids: ['reviewer'] };
    mockEdges = [];
  });

  test.each(['subagents', 'handoffs'] as const)(
    'the marketplace removes %s independently',
    (id) => {
      mockSubagents = { enabled: true, allowSelf: false, agent_ids: ['reviewer'] };
      mockEdges = [
        { from: 'parent', to: 'reviewer' },
        { from: 'parent', to: 'other', edgeType: 'direct' },
      ];
      mockGetValues.mockImplementation((name: string) =>
        name === 'subagents' ? mockSubagents : mockEdges,
      );
      render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
      fireEvent.click(
        screen.getByRole('button', {
          name: new RegExp(id === 'subagents' ? 'com_ui_agent_subagents' : 'com_ui_agent_handoffs'),
        }),
      );
      expect(mockSetValue.mock.calls).toEqual(
        id === 'subagents'
          ? [['subagents', { ...mockSubagents, enabled: false }, { shouldDirty: true }]]
          : [['edges', [mockEdges[1]], { shouldDirty: true }]],
      );
    },
  );

  test('adding subagents enables the retained configuration without touching handoffs', () => {
    mockGetValues.mockImplementation(() => mockSubagents);
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_agent_subagents/ }));
    expect(mockSetValue.mock.calls).toEqual([
      ['subagents', { ...mockSubagents, enabled: true }, { shouldDirty: true }],
    ]);
  });

  test.each([undefined, true])(
    'graph-only deployments offer configuration for legacy teams and removal after explicit opt-in (%s)',
    (graphsEnabled) => {
      mockCapabilities = ['subagent_graphs'];
      mockSubagents = {
        enabled: true,
        graphsEnabled,
        graphs: [
          {
            type: 'team',
            name: 'Team',
            description: 'Work',
            agent_ids: ['reviewer'],
            entry_agent_id: 'reviewer',
            result_agent_id: 'reviewer',
            edges: [],
          },
        ],
      };
      mockGetValues.mockImplementation(() => mockSubagents);
      render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
      const card = screen.getByRole('button', { name: /com_ui_agent_graphs/ });
      expect(card).toHaveAttribute('aria-pressed', String(graphsEnabled === true));
      fireEvent.click(card);
      if (graphsEnabled === true) {
        expect(mockSetValue.mock.calls).toEqual([
          ['subagents', { ...mockSubagents, graphsEnabled: false }, { shouldDirty: true }],
        ]);
        expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
      } else {
        expect(screen.getByTestId('item-dialog')).toBeInTheDocument();
        expect(mockSetValue).not.toHaveBeenCalled();
      }
    },
  );

  test('adding handoffs opens only their destination dialog without mutating the form', () => {
    render(<ToolsMarketplaceDialog open onOpenChange={jest.fn()} agentId="a1" />);
    fireEvent.click(screen.getByRole('button', { name: /com_ui_agent_handoffs/ }));
    expect(screen.getByTestId('item-dialog')).toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();
  });
});
