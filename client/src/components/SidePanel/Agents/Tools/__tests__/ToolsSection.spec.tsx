import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AgentItem } from '../items/types';
import type { MCPServerInfo } from '~/common';
import { makeSkill, makePlugin, makeMcpServer } from 'test/itemFactories';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import ToolsSection from '../ToolsSection';

let mockCatalog: AgentItem[] = [];
let mockSelected: AgentItem[] = [];
let mockAgentTools: string[] = [];
let mockMcpServers = new Map<string, MCPServerInfo>();
let mockFileEntries: {
  contextFiles: unknown[];
  knowledgeFiles: unknown[];
  codeFiles: unknown[];
} = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
const mockSetValue = jest.fn();
let mockSecrets: { uses: { coding: boolean; fields?: { tool: string }[] } }[] = [];
let mockCapabilities: string[] = [];
let mockActivePanel = 'builder';
let mockFormValues: Record<string, unknown> = {};
let mockHasSkillsAccess = true;
let mockCatalogFailure: { error: unknown; isRetrying: boolean; retry: jest.Mock } | null = null;

jest.mock('react-hook-form', () => ({
  useFormContext: () => ({
    control: {},
    getValues: (name: string) => mockFormValues[name],
    setValue: mockSetValue,
  }),
  useWatch: ({ name }: { name: string }) => mockFormValues[name],
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useHasAccess: () => mockHasSkillsAccess,
  useMCPServerManager: () => ({ getServerStatusIconProps: () => null }),
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    agentsConfig: { capabilities: mockCapabilities },
    activePanel: mockActivePanel,
    regularTools: [],
    mcpServersMap: mockMcpServers,
    actions: [],
    catalogFailure: mockCatalogFailure,
  }),
}));

jest.mock('~/data-provider', () => ({
  useSkillsInfiniteQuery: () => ({ data: { pages: [{ skills: [] }] } }),
  useDeleteAgentAction: () => ({ mutate: jest.fn() }),
  useAgentSecretsQuery: (_id: string, enabled: boolean) => ({
    data: enabled ? { secrets: mockSecrets, tools: [] } : undefined,
  }),
}));

jest.mock('~/hooks/MCP', () => ({
  useRemoveMCPTool: () => ({ removeTool: jest.fn() }),
  useVisibleTools: jest.requireActual('~/hooks/MCP/useVisibleTools').useVisibleTools,
}));

jest.mock('../hooks', () => ({
  useAgentItems: () => ({ catalog: mockCatalog, selected: mockSelected, tools: mockAgentTools }),
  useResolvedSkills: (skills?: unknown[]) => skills,
  useAgentFileEntries: () => mockFileEntries,
  useUninstallToolCredentials: () => jest.fn(),
}));

jest.mock('~/components/Secrets/Entry', () => ({
  __esModule: true,
  default: ({ secrets }: { secrets?: unknown[] }) => (
    <div data-testid="secrets">{secrets?.length}</div>
  ),
}));

jest.mock('../ToolRow', () => ({
  __esModule: true,
  default: ({
    item,
    secrets,
    onRemove,
  }: {
    item: AgentItem;
    secrets?: { text: string };
    onRemove?: (item: AgentItem) => void;
  }) => (
    <button
      type="button"
      aria-label={`remove-${item.id}`}
      data-status={item.status}
      disabled={!onRemove}
      onClick={() => onRemove?.(item)}
    >
      {item.id}
      {secrets?.text}
      {item.kind === 'builtin' && item.detail}
      {item.kind === 'mcp' ? <span>{item.toolCount}</span> : null}
    </button>
  ),
}));

jest.mock('../SkillsSection', () => ({
  __esModule: true,
  default: ({
    items,
    onAdd,
    onRemove,
  }: {
    items: AgentItem[];
    onAdd: () => void;
    onRemove: (item: AgentItem) => void;
  }) => (
    <div data-testid="skills-section">
      <button type="button" aria-label="skills-add" onClick={onAdd} />
      {items[0] && (
        <button
          type="button"
          aria-label={`skills-remove-${items[0].id}`}
          onClick={() => onRemove(items[0])}
        />
      )}
    </div>
  ),
}));

jest.mock('../SkillsDialog', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) =>
    open ? <div data-testid="skills-dialog-open" /> : null,
}));

jest.mock('../ItemDialog/ItemDialog', () => ({
  __esModule: true,
  default: ({ item }: { item: AgentItem | null }) =>
    item ? <div data-testid="item-dialog">{item.id}</div> : null,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('../ToolsMarketplaceDialog', () => ({
  __esModule: true,
  default: ({ open }: { open: boolean }) => (open ? <div data-testid="marketplace-open" /> : null),
}));

const fileSearchItem: AgentItem = {
  kind: 'builtin',
  id: 'file_search',
  name: 'com_ui_tool_name_file_search',
  description: '',
  iconKey: 'file_search',
};
const skillItem: AgentItem = {
  kind: 'skill',
  id: 's1',
  name: 'Skill',
  description: '',
  iconKey: 'skill',
  skill: makeSkill({ _id: 's1', name: 'Skill' }),
};

beforeEach(() => {
  mockCatalog = [];
  mockSelected = [];
  mockAgentTools = [];
  mockMcpServers = new Map();
  mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
  mockFormValues = {};
  mockSecrets = [];
  mockCapabilities = ['skills'];
  mockActivePanel = 'builder';
  mockHasSkillsAccess = true;
  mockCatalogFailure = null;
  mockSetValue.mockClear();
});

describe('ToolsSection', () => {
  test('renders Tools header as a semantic section heading without an unassociated label', () => {
    const { container } = render(<ToolsSection agentId="a" />);
    expect(screen.getByRole('heading', { name: 'com_ui_tools_section_title' })).toBeInTheDocument();
    expect(container.querySelector('label')).toBeNull();
  });

  test('renders the SkillsSection component', () => {
    render(<ToolsSection agentId="a" />);
    expect(screen.getByTestId('skills-section')).toBeInTheDocument();
  });
  test('renders Add button that opens the marketplace dialog', () => {
    render(<ToolsSection agentId="a" />);
    const addButton = screen.getByRole('button', { name: 'com_ui_add_tools' });
    fireEvent.click(addButton);
    expect(screen.getByTestId('marketplace-open')).toBeInTheDocument();
  });

  test.each([
    ['unset', undefined, undefined],
    ['read', false, 'read'],
    ['none', true, 'none'],
    ['update', true, undefined],
  ])('always lists memory, without a remove button, as %s', (label, memory, memory_access) => {
    const memoryItem: AgentItem = {
      kind: 'builtin',
      id: 'memory',
      name: 'com_ui_memory',
      description: '',
      iconKey: 'memory',
    };
    mockCatalog = [fileSearchItem, memoryItem];
    mockSelected = label === 'update' ? [fileSearchItem, memoryItem] : [fileSearchItem];
    mockFormValues = { memory, memory_access };
    render(<ToolsSection agentId="a" />);

    const rows = screen.getAllByRole('button', { name: /^remove-/ });
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual([
      'remove-file_search',
      'remove-memory',
    ]);
    expect(rows[1]).toHaveTextContent(`com_agents_memory_access_${label}`);
    expect(rows[1]).toBeDisabled();
    expect(rows[0]).toBeEnabled();
  });

  test('does not list memory where the deployment or the person has it off', () => {
    render(<ToolsSection agentId="a" />);
    expect(screen.queryByRole('button', { name: 'remove-memory' })).toBeNull();
  });

  test('wires SkillsSection add and remove callbacks', () => {
    mockSelected = [skillItem];
    mockFormValues = {
      skills: ['s1'],
      skills_enabled: true,
      skills_scope: 'selected',
      skill_authoring_enabled: true,
    };
    render(<ToolsSection agentId="a" />);
    fireEvent.click(screen.getByRole('button', { name: 'skills-add' }));
    expect(screen.getByTestId('skills-dialog-open')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'skills-remove-s1' }));

    expect(mockSetValue).toHaveBeenCalledWith('skills', [], { shouldDirty: true });
    expect(mockSetValue).not.toHaveBeenCalledWith(
      'skills_enabled',
      expect.anything(),
      expect.anything(),
    );
    expect(mockSetValue).not.toHaveBeenCalledWith(
      'skills_scope',
      expect.anything(),
      expect.anything(),
    );
    expect(mockSetValue).not.toHaveBeenCalledWith(
      'skill_authoring_enabled',
      expect.anything(),
      expect.anything(),
    );
  });

  test('renders the Tools empty state without inline explanation and puts the hint in the heading info button', () => {
    render(<ToolsSection agentId="a" />);
    expect(screen.getByText('com_ui_tools_empty')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_tools_empty_hint')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_tools_empty_hint' })).toBeInTheDocument();
  });

  test.each([
    ['search_mcp_shared', '1'],
    ['sys__server__sys_mcp_shared', '0'],
    ['sys__all__sys_mcp_shared', '2'],
    ['shared', '0'],
    ['mcp_shared', '0'],
  ])('shows an attached consume-only server referenced by %s', (token, count) => {
    mockAgentTools = [token];
    mockMcpServers.set(
      'shared',
      makeMcpServer({
        serverName: 'shared',
        consumeOnly: true,
        isConfigured: true,
        tools: [
          {
            tool_id: 'search_mcp_shared',
            metadata: makePlugin({ pluginKey: 'search_mcp_shared' }),
          },
          { tool_id: 'read_mcp_shared', metadata: makePlugin({ pluginKey: 'read_mcp_shared' }) },
        ],
      }),
    );

    render(<ToolsSection agentId="a" />);

    const row = screen.getByRole('button', { name: 'remove-shared' });
    expect(row).toHaveTextContent(count);
    expect(row).not.toHaveAttribute('data-status', 'needs_setup');
    expect(screen.queryByText('com_ui_tools_empty')).not.toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('does not show an unattached consume-only server', () => {
    mockMcpServers.set('shared', makeMcpServer({ serverName: 'shared', consumeOnly: true }));
    render(<ToolsSection agentId="a" />);
    expect(screen.queryByRole('button', { name: 'remove-shared' })).not.toBeInTheDocument();
  });

  test('keeps an attached missing server visible as needing setup', () => {
    mockAgentTools = ['search_mcp_missing'];
    render(<ToolsSection agentId="a" />);
    expect(screen.getByRole('button', { name: 'remove-missing' })).toHaveAttribute(
      'data-status',
      'needs_setup',
    );
  });

  test('shows admin-hidden regular and ask-user tools as unavailable without changing agent.tools on load', () => {
    mockCapabilities = ['tools', 'ask_user_question', 'actions'];
    mockAgentTools = [
      'calculator',
      'ask_user_question',
      'image_edit',
      'ocr',
      'lookup_action_example_com',
    ];
    mockFormValues = { tools: mockAgentTools };

    render(<ToolsSection agentId="a" />);

    expect(screen.getByRole('button', { name: 'remove-calculator' })).toHaveAttribute(
      'data-status',
      'needs_setup',
    );
    expect(screen.getByRole('button', { name: 'remove-ask_user_question' })).toHaveAttribute(
      'data-status',
      'needs_setup',
    );
    expect(screen.queryByRole('button', { name: 'remove-image_edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'remove-ocr' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'remove-lookup_action_example_com' }),
    ).not.toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'remove-calculator' }));
    expect(mockSetValue).toHaveBeenCalledWith(
      'tools',
      ['ask_user_question', 'image_edit', 'ocr', 'lookup_action_example_com'],
      { shouldDirty: true },
    );
  });

  test('merges attached unlisted MCP servers into the sorted MCP group by display name', () => {
    mockAgentTools = ['search_mcp_shared-alpha', 'search_mcp_zebra'];
    mockMcpServers.set(
      'shared-alpha',
      makeMcpServer({
        serverName: 'shared-alpha',
        consumeOnly: true,
        isConfigured: true,
        metadata: makePlugin({ name: 'Alpha Shared', pluginKey: 'shared-alpha' }),
      }),
    );
    mockSelected = [
      {
        kind: 'mcp',
        id: 'zebra',
        name: 'Zebra',
        description: '',
        iconKey: 'mcp',
        toolCount: 1,
        server: makeMcpServer({ serverName: 'zebra' }),
      },
      {
        kind: 'tool',
        id: 'dalle',
        name: 'DALL-E',
        description: '',
        iconKey: 'tool',
        plugin: makePlugin({ pluginKey: 'dalle', name: 'DALL-E' }),
      },
    ];

    render(<ToolsSection agentId="a" />);

    const rows = screen
      .getAllByRole('button', { name: /^remove-/ })
      .map((button) => button.getAttribute('aria-label'));
    expect(rows).toEqual(['remove-shared-alpha', 'remove-zebra', 'remove-dalle']);
  });

  test('counts every enumerable MCP tool when the server is attached by wildcard', () => {
    mockAgentTools = ['sys__all__sys_mcp_runtime'];
    mockSelected = [
      {
        kind: 'mcp',
        id: 'runtime',
        name: 'runtime',
        description: '',
        iconKey: 'mcp',
        toolCount: 0,
        server: {
          serverName: 'runtime',
          tools: [{ tool_id: 'search_mcp_runtime' }, { tool_id: 'read_mcp_runtime' }],
          isConfigured: true,
          isConnected: true,
          metadata: { name: 'runtime', pluginKey: 'runtime', description: '' },
        } as never,
      },
    ];

    render(<ToolsSection agentId="a" />);

    expect(screen.getByRole('button', { name: 'remove-runtime' })).toHaveTextContent('2');
  });

  test('opens the config dialog instead of toggling when a file-backed built-in holds files', () => {
    mockSelected = [fileSearchItem];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [['f1', {}]], codeFiles: [] };
    render(<ToolsSection agentId="a" />);
    fireEvent.click(screen.getByRole('button', { name: 'remove-file_search' }));
    expect(screen.getByTestId('item-dialog')).toHaveTextContent('file_search');
    expect(mockSetValue).not.toHaveBeenCalledWith('file_search', false, expect.anything());
  });

  test('toggles the flag off when a file-backed built-in has no files', () => {
    mockSelected = [fileSearchItem];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
    render(<ToolsSection agentId="a" />);
    fireEvent.click(screen.getByRole('button', { name: 'remove-file_search' }));
    expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
    expect(mockSetValue).toHaveBeenCalledWith('file_search', false, { shouldDirty: true });
  });

  test('clears programmatic MCP callers when Code Interpreter is removed', () => {
    mockSelected = [
      {
        kind: 'builtin',
        id: 'execute_code',
        name: 'Run Code',
        description: '',
        iconKey: 'execute_code',
      },
    ];
    mockFormValues = {
      tool_options: {
        search: { allowed_callers: ['code_execution'], defer_loading: true },
        direct: { allowed_callers: ['direct'] },
      },
    };

    render(<ToolsSection agentId="a" />);
    fireEvent.click(screen.getByRole('button', { name: 'remove-execute_code' }));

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
});

test.each(['subagents', 'handoffs'] as const)(
  'removing %s only writes that tool’s fields',
  (id) => {
    mockSelected = [{ kind: 'builtin', id, name: '', description: '', iconKey: id }];
    const subagents = {
      enabled: true,
      allowSelf: false,
      shareFiles: true,
      agent_ids: ['reviewer'],
    };
    const handoff = { from: 'parent', to: 'reviewer' };
    const direct = { from: 'parent', to: ['left', 'right'] };
    mockFormValues = { subagents, edges: [handoff, direct] };
    render(<ToolsSection agentId="a" />);
    fireEvent.click(screen.getByRole('button', { name: `remove-${id}` }));
    expect(mockSetValue.mock.calls).toEqual(
      id === 'subagents'
        ? [['subagents', { ...subagents, enabled: false }, { shouldDirty: true }]]
        : [['edges', [direct], { shouldDirty: true }]],
    );
  },
);

describe('the secrets of the agent', () => {
  const code: AgentItem = {
    kind: 'builtin',
    id: 'execute_code',
    name: '',
    description: '',
    iconKey: 'execute_code',
  };

  beforeEach(() => {
    mockCapabilities = ['skills', 'secrets'];
    mockSecrets = [{ uses: { coding: true } }, { uses: { coding: false } }];
    mockSelected = [code, fileSearchItem];
  });

  test('are listed for a stored agent, and beside the coding tools that use them', () => {
    render(<ToolsSection agentId="agent_1" />);
    expect(screen.getByTestId('secrets')).toHaveTextContent('2');
    expect(screen.getByRole('button', { name: 'remove-execute_code' })).toHaveTextContent(
      'com_ui_secret_count_used',
    );
    expect(screen.getByRole('button', { name: 'remove-file_search' })).not.toHaveTextContent(
      'com_ui_secret_count_used',
    );
  });

  test('are left out for a new agent, and where there are none and the operator has them off', () => {
    const { rerender } = render(<ToolsSection agentId="" />);
    expect(screen.queryByTestId('secrets')).toBeNull();
    mockCapabilities = ['skills'];
    mockSecrets = [];
    rerender(<ToolsSection agentId="agent_1" />);
    expect(screen.queryByTestId('secrets')).toBeNull();
  });

  test('stay within reach where the operator turned them off after they were saved', () => {
    mockCapabilities = ['skills'];
    mockSecrets = [{ uses: { coding: true, fields: [{ tool: 'file_search' }] } }];
    render(<ToolsSection agentId="agent_1" />);
    expect(screen.getByTestId('secrets')).toHaveTextContent('1');
    expect(screen.getByRole('button', { name: 'remove-execute_code' })).not.toHaveTextContent(
      'com_ui_secret',
    );
    expect(screen.getByRole('button', { name: 'remove-file_search' })).toHaveTextContent(
      'com_ui_secret_line_off',
    );
  });

  test('close the dialog that led to their page', () => {
    const { rerender } = render(<ToolsSection agentId="agent_1" />);
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_add_tools' }));
    expect(screen.getByTestId('marketplace-open')).toBeInTheDocument();
    mockActivePanel = 'secrets';
    rerender(<ToolsSection agentId="agent_1" />);
    expect(screen.queryByTestId('marketplace-open')).toBeNull();
  });
});

describe('ToolsSection page view (workspace)', () => {
  const makeToolItems = (count: number): AgentItem[] =>
    Array.from({ length: count }, (_, index) => ({
      kind: 'tool',
      id: `tool-${index + 1}`,
      name: `Tool ${index + 1}`,
      description: '',
      iconKey: 'tool',
      plugin: makePlugin({ pluginKey: `tool-${index + 1}`, name: `Tool ${index + 1}` }),
    }));

  const renderPage = (agentId = 'agent_1') =>
    render(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId={agentId} />
      </WorkspaceContext.Provider>,
    );

  test('renders the compact empty state when empty and hides it when a catalog load failure is shown', () => {
    const { rerender } = renderPage();
    expect(screen.getByText('com_ui_tools_empty')).toBeInTheDocument();

    mockAgentTools = ['missing_tool'];
    mockCatalogFailure = { error: new Error('boom'), isRetrying: false, retry: jest.fn() };
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );
    expect(screen.getByText('com_ui_tools_load_error')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_tools_empty')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();

    mockCatalogFailure = {
      error: { isAxiosError: true, response: { status: 403 } },
      isRetrying: false,
      retry: jest.fn(),
    };
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );
    expect(screen.getByText('com_ui_tools_load_error')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  test('renders 4 and 5+ tools directly without a View all or Show less toggle', () => {
    mockSelected = makeToolItems(4);
    const { rerender } = renderPage();

    expect(screen.getAllByRole('button', { name: /^remove-tool-/ })).toHaveLength(4);
    expect(screen.queryByRole('button', { name: /view_all|show_less/i })).not.toBeInTheDocument();

    mockSelected = makeToolItems(6);
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );

    expect(screen.getAllByRole('button', { name: /^remove-tool-/ })).toHaveLength(6);
    expect(screen.queryByRole('button', { name: /view_all|show_less/i })).not.toBeInTheDocument();
  });

  test('moves focus to the next row after removing a focused tool, then to previous or Add when emptied', () => {
    const items = makeToolItems(3);
    mockSelected = items;
    const { rerender } = renderPage();

    const first = screen.getByRole('button', { name: 'remove-tool-1' });
    first.focus();
    expect(first).toHaveFocus();

    mockSelected = items.slice(1);
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'remove-tool-2' })).toHaveFocus();

    const last = screen.getByRole('button', { name: 'remove-tool-3' });
    last.focus();
    mockSelected = [items[1]];
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'remove-tool-2' })).toHaveFocus();

    mockSelected = [];
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'com_ui_add_tool' })).toHaveFocus();
  });

  test('places Secrets after Skills in page view tab order and preserves it when skills are hidden', () => {
    mockCapabilities = ['skills', 'secrets'];
    mockSecrets = [{ uses: { coding: true } }];
    const { rerender } = renderPage();

    const toolsHeading = screen.getByRole('heading', { name: 'com_ui_tools_section_title' });
    const skills = screen.getByTestId('skills-section');
    const secrets = screen.getByTestId('secrets');
    expect(
      toolsHeading.compareDocumentPosition(skills) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(skills.compareDocumentPosition(secrets) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    mockHasSkillsAccess = false;
    rerender(
      <WorkspaceContext.Provider value={true}>
        <ToolsSection agentId="agent_1" />
      </WorkspaceContext.Provider>,
    );

    expect(screen.getByRole('heading', { name: 'com_ui_tools_section_title' })).toBeInTheDocument();
    expect(screen.getByTestId('secrets')).toHaveTextContent('1');
    expect(screen.queryByTestId('skills-section')).not.toBeInTheDocument();
  });
});
