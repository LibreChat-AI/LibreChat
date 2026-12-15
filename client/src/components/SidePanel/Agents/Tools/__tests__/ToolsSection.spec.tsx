import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AgentItem } from '../items/types';
import type { MCPServerInfo } from '~/common';
import { makeSkill, makePlugin, makeMcpServer } from 'test/itemFactories';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import ToolsSection from '../ToolsSection';

let mockSelected: AgentItem[] = [];
let mockCatalog: AgentItem[] = [];
let mockAgentTools: string[] = [];
let mockMcpServers = new Map<string, MCPServerInfo>();
let mockFileEntries: {
  contextFiles: unknown[];
  knowledgeFiles: unknown[];
  codeFiles: unknown[];
} = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
const mockSetValue = jest.fn();
let mockFormValues: Record<string, unknown> = {};
let mockWorkspace = true;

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
  useHasAccess: () => true,
  useAgentCapabilities: jest.requireActual('~/hooks/Agents/useAgentCapabilities').default,
}));

jest.mock('~/Providers', () => ({
  useAgentPanelContext: () => ({
    agentsConfig: { capabilities: ['skills'] },
    regularTools: [],
    mcpServersMap: mockMcpServers,
    actions: [],
  }),
}));

jest.mock('~/data-provider', () => ({
  useSkillsInfiniteQuery: () => ({ data: { pages: [{ skills: [] }] } }),
  useDeleteAgentAction: () => ({ mutate: jest.fn() }),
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

jest.mock('../ToolRow', () => ({
  __esModule: true,
  default: ({ item, onRemove }: { item: AgentItem; onRemove: (item: AgentItem) => void }) => (
    <button
      type="button"
      aria-label={`remove-${item.id}`}
      data-status={item.status}
      onClick={() => onRemove(item)}
    >
      {item.id}
      {item.kind === 'mcp' ? <span>{item.toolCount}</span> : null}
    </button>
  ),
}));

jest.mock('../SkillsRow', () => ({ __esModule: true, default: () => null }));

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
  default: ({ item, onRemove }: { item: AgentItem | null; onRemove?: () => void }) =>
    item ? (
      <div data-testid="item-dialog">
        {item.id}
        {onRemove && <button type="button" aria-label="dialog-remove" onClick={onRemove} />}
      </div>
    ) : null,
}));

jest.mock('../../Files/Dialog', () => ({
  __esModule: true,
  default: ({ open, onRemove }: { open: boolean; onRemove?: () => void }) =>
    open ? (
      <div data-testid="files-dialog">
        {onRemove && <button type="button" aria-label="files-remove" onClick={onRemove} />}
      </div>
    ) : null,
}));

jest.mock('@librechat/client', () => ({
  useToastContext: () => ({ showToast: jest.fn() }),
  Button: ({
    children,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ComponentProps<'button'> & { variant?: string; size?: string }) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  Label: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  OGDialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? <div>{children}</div> : null,
  OGDialogTemplate: () => null,
  Switch: ({
    id,
    checked,
    disabled,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    disabled?: boolean;
    'aria-label'?: string;
    'aria-labelledby'?: string;
    onCheckedChange?: (value: boolean) => void;
  }) => (
    <button
      type="button"
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      disabled={disabled}
      onClick={() => onCheckedChange?.(!checked)}
    />
  ),
  HoverCard: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  HoverCardPortal: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  HoverCardContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  HoverCardTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  CircleHelpIcon: () => <svg aria-hidden="true" />,
  InfoHoverCard: () => null,
  TooltipAnchor: ({ render }: { render: React.ReactNode }) => render,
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

/** The page lists every attached item with a remove control on its row; the panel groups them. */
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <WorkspaceContext.Provider value={mockWorkspace}>{children}</WorkspaceContext.Provider>
);

beforeEach(() => {
  mockSelected = [];
  mockCatalog = [];
  mockAgentTools = [];
  mockMcpServers = new Map();
  mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
  mockFormValues = {};
  mockWorkspace = true;
  mockSetValue.mockClear();
});

describe('ToolsSection', () => {
  test('renders Tools header as a semantic section heading without an unassociated label', () => {
    const { container } = render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByRole('heading', { name: 'com_ui_tools_section_title' })).toBeInTheDocument();
    expect(container.querySelector('label')).toBeNull();
  });

  test('renders the SkillsSection component', () => {
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByTestId('skills-section')).toBeInTheDocument();
  });
  test('renders Add button that opens the marketplace dialog', () => {
    render(<ToolsSection agentId="a" />, { wrapper });
    const addButton = screen.getByRole('button', { name: 'com_ui_add_tools' });
    fireEvent.click(addButton);
    expect(screen.getByTestId('marketplace-open')).toBeInTheDocument();
  });

  test('wires SkillsSection add and remove callbacks', () => {
    mockSelected = [skillItem];
    mockFormValues = {
      skills: ['s1'],
      skills_enabled: true,
      skills_scope: 'selected',
      skill_authoring_enabled: true,
    };
    render(<ToolsSection agentId="a" />, { wrapper });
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

  test('renders the Tools empty state when nothing is selected', () => {
    mockWorkspace = false;
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByText('com_ui_tools_empty')).toBeInTheDocument();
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

    render(<ToolsSection agentId="a" />, { wrapper });

    const row = screen.getByRole('button', { name: 'remove-shared' });
    expect(row).toHaveTextContent(count);
    expect(row).not.toHaveAttribute('data-status', 'needs_setup');
    expect(screen.queryByText('com_ui_tools_empty')).not.toBeInTheDocument();
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('does not show an unattached consume-only server', () => {
    mockMcpServers.set('shared', makeMcpServer({ serverName: 'shared', consumeOnly: true }));
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.queryByRole('button', { name: 'remove-shared' })).not.toBeInTheDocument();
  });

  test('keeps an attached missing server visible as needing setup', () => {
    mockAgentTools = ['search_mcp_missing'];
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByRole('button', { name: 'remove-missing' })).toHaveAttribute(
      'data-status',
      'needs_setup',
    );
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

    render(<ToolsSection agentId="a" />, { wrapper });

    expect(screen.getByRole('button', { name: 'remove-runtime' })).toHaveTextContent('2');
  });

  test('opens the config dialog instead of toggling when a file-backed built-in holds files', () => {
    mockSelected = [fileSearchItem];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [['f1', {}]], codeFiles: [] };
    render(<ToolsSection agentId="a" />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: 'remove-file_search' }));
    expect(screen.getByTestId('item-dialog')).toHaveTextContent('file_search');
    expect(mockSetValue).not.toHaveBeenCalledWith('file_search', false, expect.anything());
  });

  test('toggles the flag off when a file-backed built-in has no files', () => {
    mockSelected = [fileSearchItem];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [] };
    render(<ToolsSection agentId="a" />, { wrapper });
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

    render(<ToolsSection agentId="a" />, { wrapper });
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
    render(<ToolsSection agentId="a" />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: `remove-${id}` }));
    expect(mockSetValue.mock.calls).toEqual(
      id === 'subagents'
        ? [['subagents', { ...subagents, enabled: false }, { shouldDirty: true }]]
        : [['edges', [direct], { shouldDirty: true }]],
    );
  },
);

describe('ToolsSection in the panel', () => {
  beforeEach(() => {
    mockWorkspace = false;
  });

  test('a capability switch that holds files opens its dialog instead of dropping them', () => {
    mockSelected = [
      { kind: 'builtin', id: 'execute_code', name: 'Run Code', description: '', iconKey: 'x' },
    ];
    mockFileEntries = { contextFiles: [], knowledgeFiles: [], codeFiles: [['f1', {}]] };
    mockCatalog = mockSelected;
    render(<ToolsSection agentId="a" />, { wrapper });
    fireEvent.click(screen.getByRole('switch', { name: 'Run Code' }));
    expect(screen.getByTestId('item-dialog')).toHaveTextContent('execute_code');
    expect(mockSetValue).not.toHaveBeenCalled();
  });

  test('graph teams keep their own row only when plain subagents are not offered', () => {
    const graphs: AgentItem = {
      kind: 'builtin',
      id: 'subagent_graphs',
      name: 'Graph teams',
      description: '',
      iconKey: 'subagent_graphs',
    };
    const plain: AgentItem = { ...graphs, id: 'subagents', name: 'Subagents', iconKey: 'x' };
    mockSelected = [];
    mockCatalog = [graphs];
    const { unmount } = render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByText('Graph teams')).toBeInTheDocument();
    unmount();

    mockCatalog = [plain, graphs];
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByText('Subagents')).toBeInTheDocument();
    expect(screen.queryByText('Graph teams')).not.toBeInTheDocument();
  });

  test('skill picks kept for a later Selected are not listed while skills are Off', () => {
    mockSelected = [skillItem];
    mockFormValues = { skills: ['s1'], skills_enabled: false };
    const { unmount } = render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.queryByText('Skill')).not.toBeInTheDocument();
    unmount();

    mockFormValues = { skills: ['s1'], skills_enabled: true, skills_scope: 'selected' };
    render(<ToolsSection agentId="a" />, { wrapper });
    expect(screen.getByText('Skill')).toBeInTheDocument();
  });

  test('a tool is removed from its own dialog, the only place left to remove it', () => {
    const tool: AgentItem = {
      kind: 'tool',
      id: 'wolfram',
      name: 'Wolfram',
      description: '',
      iconKey: 'tool',
      plugin: makePlugin({ pluginKey: 'wolfram' }),
    };
    mockSelected = [tool];
    mockFormValues = { tools: ['wolfram'] };
    render(<ToolsSection agentId="a" />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_manage' }));
    fireEvent.click(screen.getByRole('button', { name: 'dialog-remove' }));
    expect(mockSetValue).toHaveBeenCalledWith('tools', [], { shouldDirty: true });
    expect(screen.queryByTestId('item-dialog')).not.toBeInTheDocument();
  });
});
