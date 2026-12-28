import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  Agent,
  AgentChannel,
  SlackWorkspaceStatus,
  SlackWorkspaceManifest,
} from 'librechat-data-provider';
import Workspaces from './Workspaces';

jest.mock('~/data-provider/BackgroundSignIn', () => ({
  useBackgroundSignInQuery: () => ({ data: undefined }),
}));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getChannelLinksSummary: async () => ({ providers: [] }),
      getSlackWorkspaces: jest.fn(),
      getSlackApps: jest.fn(),
      connectSlackWorkspace: jest.fn(),
      disconnectSlackWorkspace: jest.fn(),
      removeSlackWorkspace: jest.fn(),
      cancelSlackWorkspaceInstall: jest.fn(),
      getSlackWorkspace: jest.fn(),
      sendSlackWorkspaceTest: jest.fn(),
      removeSlackApp: jest.fn(),
      configureSlackApp: jest.fn(),
      openSlackSetup: jest.fn(),
      getSlackWorkspaceRoutes: jest.fn(),
      getSlackWorkspaceChannels: jest.fn(),
      assignSlackWorkspaceRoute: jest.fn(),
      removeSlackWorkspaceRoute: jest.fn(),
      listAgents: jest.fn(),
      listAgentChannels: jest.fn(),
      createWorkspaceAgentChannel: jest.fn(),
      setAgentChannelWorkspaceRoute: jest.fn(),
    },
  };
});

/* The dialog is the app's own and has its own tests; here only who is offered it matters. */
jest.mock('~/components/Sharing/GenericGrantAccessDialog', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock('~/hooks/Roles/useHasAccess', () => ({ __esModule: true, default: () => true }));

const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));

const toast = (message: string, status: 'success' | 'error' | 'info') =>
  expect.objectContaining({ message, status });

const agents = [{ channelId: 'binding-support', agentId: 'agent-support', name: 'Support Bot' }];
const directRoute = {
  channelId: 'binding-support',
  agentId: 'agent-support',
  agentName: 'Support Bot',
  revision: 'route-dm',
};

let mockUser = { id: 'admin', tenantId: 'org-a' };
jest.mock('~/hooks', () => ({
  useAuthContext: () => ({ user: mockUser }),
  useLocalize: () => (key: string, values?: { count?: number }) =>
    values?.count == null ? key : `${key} ${values.count}`,
  useCopyToClipboard: () => jest.fn(),
}));

const workspace = {
  workspaceId: 'workspace-1',
  appId: 'A123',
  teamId: 'T123',
  teamName: 'Engineering',
  botUserId: 'U123',
  revision: 'revision-1',
  status: 'active' as const,
  scopes: [],
};
let response: SlackWorkspaceStatus;
const channels: Array<{ onmessage: ((event: MessageEvent) => void) | null; close: jest.Mock }> = [];
const previousChannel = window.BroadcastChannel;
let list: jest.SpyInstance;
let disconnect: jest.SpyInstance;
let connect: jest.SpyInstance;
let cancel: jest.SpyInstance;
const popup = { opener: null, closed: false, location: { href: '' }, close: jest.fn() };

async function page(open = true, endpoints: object = { agents: {} }) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  /* The app loads this before any dialog; the agent list waits for it. */
  client.setQueryData([QueryKeys.endpoints], endpoints);
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Workspaces />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  if (open) {
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'com_ui_slack_manage_named' }));
  }
  return { ...view, client };
}

async function workspaceAction(name: string) {
  const labels: Record<string, string> = {
    com_ui_slack_workspaces_disconnect: 'com_ui_slack_disconnect_named',
    com_ui_slack_workspaces_remove: 'com_ui_slack_workspace_remove_named',
    com_ui_slack_workspaces_reconnect: 'com_ui_slack_reconnect_named',
  };
  const button = screen.queryByRole('button', { name: labels[name] });
  if (button) return button;
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: 'com_ui_slack_manage_named' }));
  return screen.findByRole('button', { name: labels[name] });
}

afterEach(() => {
  focusManager.setFocused(undefined);
});

afterAll(() => {
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: previousChannel });
});

const CHECKED = '2026-01-01T00:00:00.000Z';

/** Goes on with the saved, unconnected app from the Manage list and adds it to a workspace. */
async function connectFromAdd() {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_workspaces_connect' }));
}

async function openDialog() {
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
}

/** What a person does when they return from Slack to this tab. */
function comeBack() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

function settle(outcome: 'succeeded' | 'failed') {
  act(() =>
    channels[0].onmessage?.(
      new MessageEvent('message', { data: { flowId: 'this-flow', outcome } }),
    ),
  );
}

beforeEach(() => {
  mockToast.mockClear();
  mockUser = { id: 'admin', tenantId: 'org-a' };
  response = { configured: true, canManage: true, workspaces: [workspace] };
  jest.spyOn(dataService, 'getSlackApps').mockResolvedValue({
    configured: true,
    canManage: true,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1', eventsVerifiedAt: CHECKED }],
  });
  list = jest.spyOn(dataService, 'getSlackWorkspaces').mockImplementation(async () => response);
  disconnect = jest.spyOn(dataService, 'disconnectSlackWorkspace').mockImplementation(async () => {
    response = { ...response, workspaces: [{ ...workspace, status: 'disconnected' }] };
  });
  connect = jest.spyOn(dataService, 'connectSlackWorkspace').mockResolvedValue({
    url: 'https://slack.com/oauth/v2/authorize?state=test',
    flowId: 'this-flow',
    expiresInSeconds: 600,
  });
  cancel = jest.spyOn(dataService, 'cancelSlackWorkspaceInstall').mockResolvedValue(undefined);
  jest.spyOn(dataService, 'getSlackWorkspace').mockImplementation(async () => ({
    configured: true,
    canManage: true,
    workspace,
    gatewaySeen: true,
  }));
  jest.spyOn(dataService, 'getSlackWorkspaceRoutes').mockResolvedValue({ routes: [], agents: [] });
  jest.spyOn(dataService, 'listAgents').mockResolvedValue({
    object: 'list',
    data: [],
    first_id: '',
    last_id: '',
    has_more: false,
  });
  jest.spyOn(dataService, 'listAgentChannels').mockResolvedValue([]);
  jest.spyOn(dataService, 'removeSlackWorkspace').mockImplementation(async () => {
    response = { ...response, workspaces: [] };
  });
  popup.closed = false;
  popup.location.href = '';
  popup.close.mockClear();
  jest.spyOn(window, 'open').mockImplementation(() => popup as unknown as Window);
  Object.defineProperty(window, 'BroadcastChannel', {
    configurable: true,
    value: class {
      onmessage: ((event: MessageEvent) => void) | null = null;
      close = jest.fn();
      addEventListener(_type: string, callback: (event: MessageEvent) => void) {
        this.onmessage = callback;
      }

      constructor() {
        channels.push(this);
      }
    },
  });
  channels.length = 0;
});

test('members see the workspaces without management or Add workspace', async () => {
  mockUser = { id: 'member', tenantId: 'org-a' };
  response = { configured: true, canManage: false, workspaces: [workspace] };
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(await screen.findByText('Engineering')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_manage_named' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_add_workspace' })).toBeNull();
});

test.each([
  ['no workspace', [], false],
  ['a working workspace', [workspace], true],
  ['a disconnected workspace', [{ ...workspace, status: 'disconnected' as const }], false],
  ['a workspace no agent answers', [{ ...workspace, unrouted: true }], false],
])('with %s, explains account linking only if one works', async (_, workspaces, explained) => {
  response = { configured: true, canManage: true, workspaces };
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }),
  ).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channel_link_hint_slack') != null).toBe(explained);
  expect(screen.queryByText('com_ui_slack_workspaces_list') != null).toBe(workspaces.length > 0);
});

test('disconnect swaps into the workspace view, confirms, and returns to the list', async () => {
  const user = userEvent.setup();
  await page();
  expect(await screen.findByRole('heading', { name: 'Engineering' })).toBeInTheDocument();
  await user.click(await workspaceAction('com_ui_slack_workspaces_disconnect'));
  expect(disconnect).not.toHaveBeenCalled();
  const confirm = await screen.findByRole('alertdialog');
  await user.click(
    within(confirm).getByRole('button', { name: 'com_ui_slack_workspaces_disconnect' }),
  );
  await waitFor(() => expect(disconnect).toHaveBeenCalledWith('workspace-1', 'revision-1'));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_title' }),
  ).toBeInTheDocument();
});

test('disconnect carries the revision the admin confirmed, past a refresh behind the dialog', async () => {
  const user = userEvent.setup();
  const { client } = await page();
  await user.click(await workspaceAction('com_ui_slack_workspaces_disconnect'));
  const confirm = await screen.findByRole('alertdialog');
  response = { ...response, workspaces: [{ ...workspace, revision: 'revision-2' }] };
  await client.refetchQueries();
  await user.click(
    within(confirm).getByRole('button', { name: 'com_ui_slack_workspaces_disconnect' }),
  );
  await waitFor(() => expect(disconnect).toHaveBeenCalledWith('workspace-1', 'revision-1'));
});

test('a workspace short of a scope needs attention and asks for a reconnect', async () => {
  const short = { ...workspace, missingScopes: ['channels:read'] };
  response = { ...response, workspaces: [short] };
  jest
    .mocked(dataService.getSlackWorkspace)
    .mockResolvedValue({ configured: true, canManage: true, workspace: short });
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect((await screen.findAllByText('com_ui_slack_needs_attention')).length).toBeGreaterThan(0);
  await userEvent.setup().click(screen.getByRole('button', { name: 'com_ui_slack_manage_named' }));
  expect(await screen.findByText('com_ui_slack_scopes_missing')).toBeInTheDocument();
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'com_ui_slack_workspaces_reconnect' }));
  await waitFor(() => expect(connect).toHaveBeenCalledWith('workspace-1', undefined));
});

test('without the installation config a workspace reads as unavailable, and a disconnected one still needs attention', async () => {
  const gone = {
    ...workspace,
    workspaceId: 'workspace-2',
    teamName: 'Gone',
    status: 'disconnected' as const,
  };
  response = { configured: false, canManage: true, workspaces: [workspace, gone] };
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  const list = await screen.findByRole('list', { name: 'com_ui_slack_workspaces_list' });
  const [active, disconnected] = within(list).getAllByRole('listitem');
  expect(within(active).getAllByText('com_ui_slack_unavailable').length).toBeGreaterThan(0);
  expect(within(disconnected).getAllByText('com_ui_slack_needs_attention').length).toBeGreaterThan(
    0,
  );
});

test('the workspace view stays open while its test DM is still sending', async () => {
  const user = userEvent.setup();
  let finish: () => void = () => {};
  jest.mocked(dataService.sendSlackWorkspaceTest).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve();
      }),
  );
  jest
    .mocked(dataService.getSlackWorkspaceRoutes)
    .mockResolvedValue({ agents, routes: [directRoute] });
  await page();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_test_dm' }));
  const back = screen.getByRole('button', { name: 'com_ui_back' });
  await waitFor(() => expect(back).toBeDisabled());
  expect(screen.getByRole('button', { name: 'com_ui_slack_edit_app' })).toBeDisabled();
  await user.keyboard('{Escape}');
  expect(screen.getByRole('heading', { name: 'Engineering' })).toBeInTheDocument();
  await act(async () => finish());
  await waitFor(() => expect(back).toBeEnabled());
});

test.each([
  ['may', true, 1],
  ['may not', false, 0],
])(
  'when the server says this person %s share, Share is there accordingly',
  async (_, canShare, count) => {
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockResolvedValue({ configured: true, canManage: true, canShare, workspace });
    const { client } = await page();
    await screen.findByRole('list', { name: 'com_ui_slack_routing' });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryAllByRole('button', { name: 'com_ui_share_var' })).toHaveLength(count);
  },
);

test('a test DM without a linked account says where to write', async () => {
  jest
    .mocked(dataService.getSlackWorkspaceRoutes)
    .mockResolvedValue({ agents, routes: [directRoute] });
  jest.mocked(dataService.sendSlackWorkspaceTest).mockRejectedValue(
    Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { status: 409, data: { error: 'not_linked' } },
    }),
  );
  await page();
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: 'com_ui_slack_test_dm' }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(toast('com_ui_slack_test_not_linked', 'error')),
  );
});

test('while only a channel has an agent, no test DM is offered', async () => {
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
    agents,
    routes: [{ ...directRoute, externalChannelId: 'C1' }],
  });
  await page();

  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_add_channel' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_test_dm' })).toBeNull();
});

test.each([
  ['stopped, whatever its age', false, 'com_ui_slack_gateway_offline'],
  ['old but running', true, 'com_ui_slack_gateway_outdated'],
] as const)('a gateway %s gets one line', async (_name, gatewaySeen, line) => {
  jest.mocked(dataService.getSlackWorkspace).mockResolvedValue({
    configured: true,
    canManage: true,
    workspace,
    gatewaySeen,
    gatewayOutdated: true,
  });
  await page();

  expect(await screen.findByText(line)).toBeInTheDocument();
  expect(screen.getAllByText(/com_ui_slack_gateway_/)).toHaveLength(1);
});

test.each([
  ['an agent answers direct messages and no channel is routed', [directRoute], 1],
  ['a channel is routed', [{ ...directRoute, externalChannelId: 'C1' }], 0],
  ['no agent answers', [], 0],
] as const)('how to invite the bot is said while %s', async (_name, routes, lines) => {
  response = { ...response, workspaces: [{ ...workspace, appName: 'Desk' }] };
  jest
    .mocked(dataService.getSlackWorkspaceRoutes)
    .mockResolvedValue({ agents, routes: [...routes] });
  await page();

  await screen.findByRole('list', { name: 'com_ui_slack_routing' });
  expect(screen.queryAllByText('com_ui_slack_invite_channel')).toHaveLength(lines);
});

test('while a choice of agent saves, the chosen one is shown', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
    agents: [...agents, { channelId: 'binding-sales', agentId: 'agent-sales', name: 'Sales Bot' }],
    routes: [directRoute],
  });
  jest
    .mocked(dataService.assignSlackWorkspaceRoute)
    .mockImplementation(() => new Promise(() => {}));
  await page();
  const agent = await screen.findByRole('combobox', { name: 'com_ui_slack_route_agent_named' });
  await user.click(agent);
  await user.click(await screen.findByRole('option', { name: 'Sales Bot' }));
  await waitFor(() => expect(agent).toBeDisabled());
  expect(agent).toHaveTextContent('Sales Bot');
});

test('a workspace with no agent offers neither a test DM nor Add channel', async () => {
  await page();
  expect(await screen.findByRole('list', { name: 'com_ui_slack_routing' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_test_dm' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_add_channel' })).toBeNull();
});

/** An agent the person may connect, not connected to the workspace yet. */
function connectable() {
  jest.mocked(dataService.listAgents).mockResolvedValue({
    object: 'list',
    data: [{ id: 'agent-sales', name: 'Sales Bot' } as Agent],
    first_id: 'agent-sales',
    last_id: 'agent-sales',
    has_more: false,
  });
  jest.mocked(dataService.createWorkspaceAgentChannel).mockResolvedValue({
    channelId: 'binding-sales',
    revision: 'c1',
  } as AgentChannel);
}

/** Someone given the bot to manage, who is no Slack administrator. */
function asManager() {
  response = {
    configured: true,
    canManage: false,
    workspaces: [{ ...workspace, canManageBot: true }],
  };
  jest.mocked(dataService.getSlackWorkspace).mockResolvedValue({
    configured: true,
    canManage: false,
    workspace,
    gatewaySeen: true,
  });
}

test('a new workspace gets a channel before any agent answers direct messages', async () => {
  const user = userEvent.setup();
  connectable();
  jest.mocked(dataService.getSlackWorkspaceChannels).mockResolvedValue({
    channels: [{ id: 'C2', name: 'sales', private: false, routed: false }],
  });
  await page();

  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_channel' }));
  await user.type(screen.getByRole('combobox', { name: 'com_ui_slack_search_channels' }), 'sal');
  await user.click(await screen.findByRole('option', { name: /sales/ }));
  await user.click(screen.getByRole('combobox', { name: 'com_ui_slack_choose_agent' }));
  await user.click(await screen.findByRole('option', { name: 'Sales Bot' }));

  await waitFor(() =>
    expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
      'agent-sales',
      'binding-sales',
      { externalChannelId: 'C2', channelRevision: 'c1' },
    ),
  );
});

test.each([
  ['may connect an agent', true, 'com_ui_slack_unanswered_choose'],
  ['has no agent to choose', false, 'com_ui_slack_unanswered_admin'],
])('a manager who %s is told what is left to do', async (_name, offered, line) => {
  asManager();
  if (offered) connectable();
  await page();

  expect(await screen.findByText(line)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_add_channel' }) != null).toBe(offered);
});

test.each([
  ['a Slack administrator', false, false, 'com_ui_slack_agent_deleted 1'],
  ['a manager with an agent to choose', true, true, 'com_ui_slack_agent_deleted 1'],
  ['a manager with none', true, false, 'com_ui_slack_agent_deleted_admin 1'],
])(
  'a deleted agent in two rows is one agent, and %s is told what is left to do',
  async (_name, manager, offered, line) => {
    if (manager) asManager();
    else response = { ...response, workspaces: [{ ...workspace, appName: 'Desk' }] };
    if (offered) connectable();
    const gone = { channelId: 'binding-gone', agentId: 'agent-gone', agentDeleted: true as const };
    jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
      agents: [],
      routes: [
        { ...gone, revision: 'route-dm' },
        { ...gone, externalChannelId: 'C1', revision: 'route-sales' },
      ],
    });
    await page();

    expect(await screen.findByText(line)).toBeInTheDocument();
    for (const row of screen.getAllByRole('combobox', { name: 'com_ui_slack_route_agent_named' })) {
      expect(row).toHaveTextContent('com_ui_slack_agent_deleted_option');
    }
    expect(screen.queryByRole('button', { name: 'com_ui_slack_test_dm' })).toBeNull();
    expect(screen.queryByText('com_ui_slack_invite_channel')).toBeNull();
  },
);

test('a person whose share is taken away is told so and not offered to set Slack up', async () => {
  asManager();
  await page();
  await screen.findByRole('list', { name: 'com_ui_slack_routing' });

  response = { configured: true, canManage: false, workspaces: [] };
  comeBack();
  expect(await screen.findByText('com_ui_slack_manage_lost')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_slack_setup')).toBeNull();
});

test('with no workspace and no app, the dialog opens on the first step', async () => {
  mockUser = { id: 'admin', tenantId: 'org-a' };
  response = { configured: true, canManage: true, workspaces: [] };
  jest
    .mocked(dataService.getSlackApps)
    .mockResolvedValue({ configured: true, canManage: true, apps: [] });
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_create_app' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_back' })).toBeNull();
  /* The app is expected from here on, so Slack's first address check can be answered. */
  expect(dataService.openSlackSetup).toHaveBeenCalled();
});

test.each([
  ['a member with a workspace to reconnect', [{ ...workspace, status: 'disconnected' as const }]],
  ['a member whose first page holds no workspace', []],
])('offers %s Manage, never Set up', async (_, workspaces) => {
  mockUser = { id: 'member', tenantId: 'org-a' };
  response = { configured: true, canManage: false, workspaces, next: 'next-page' };
  await page(false);
  const open = await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ });
  /* The button waits for the first page, which is what decides its word. */
  await waitFor(() => expect(open).toBeEnabled());
  expect(open).toHaveAccessibleName('com_ui_manage');
});

test('a member with no workspace gets no row that leads nowhere', async () => {
  mockUser = { id: 'member', tenantId: 'org-a' };
  response = { configured: true, canManage: false, workspaces: [] };
  await page(false);
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ })).toBeNull(),
  );
});

test('Add workspace connects a registered app and refreshes only for its own flow', async () => {
  response.workspaces = [];
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await connectFromAdd();
  await screen.findByText('com_ui_slack_workspaces_waiting');
  expect(connect).toHaveBeenCalledWith(undefined, 'A123');
  expect(popup.location.href).toMatch(/^https:\/\/slack.com\/oauth\/v2\/authorize/);
  act(() =>
    channels[0].onmessage?.(
      new MessageEvent('message', { data: { flowId: 'another-flow', outcome: 'succeeded' } }),
    ),
  );
  expect(screen.getByText('com_ui_slack_workspaces_waiting')).toBeInTheDocument();
  response = { ...response, workspaces: [{ ...workspace, teamName: 'Design' }] };
  act(() =>
    channels[0].onmessage?.(
      new MessageEvent('message', { data: { flowId: 'this-flow', outcome: 'succeeded' } }),
    ),
  );
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' }),
  ).toBeInTheDocument();
  expect(screen.queryByText('com_ui_slack_workspaces_waiting')).not.toBeInTheDocument();
  expect(mockToast).toHaveBeenCalledWith(toast('com_ui_slack_connected_toast', 'success'));
});

test('a connection Slack refuses says why and leaves the dialog where it was', async () => {
  response.workspaces = [];
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await connectFromAdd();
  await screen.findByText('com_ui_slack_workspaces_waiting');
  act(() =>
    channels[0].onmessage?.(
      new MessageEvent('message', {
        data: { flowId: 'this-flow', outcome: 'failed', error: 'slack_slack_refused' },
      }),
    ),
  );
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(toast('com_ui_slack_connection_refused', 'error')),
  );
  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_workspaces_connect' }),
  ).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_slack_connection_refused');
});

test('a saved app no workspace uses opens Edit app from Add workspace and can be removed', async () => {
  const user = userEvent.setup();
  let revision = 'r7';
  jest.mocked(dataService.getSlackApps).mockImplementation(async () => ({
    configured: true,
    canManage: true,
    apps: [
      { appId: 'A123', clientId: '123.456', revision: 'r1' },
      { appId: 'A777', name: 'Spare', clientId: '7.7', revision },
    ],
  }));
  const remove = jest
    .mocked(dataService.removeSlackApp)
    .mockImplementationOnce(async () => {
      /* Another admin edits the app meanwhile, and a workspace still uses it. */
      revision = 'r8';
      throw Object.assign(new Error('Request failed'), {
        isAxiosError: true,
        response: { status: 409, data: { ok: false, error: { code: 'workspace_in_use' } } },
      });
    })
    .mockResolvedValue(undefined);
  const removeApp = async () => {
    await user.click(await screen.findByRole('button', { name: 'com_ui_slack_apps_remove' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'com_ui_slack_apps_remove' }));
  };
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app_named' }));
  await removeApp();
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(toast('com_ui_slack_apps_remove_in_use', 'error')),
  );
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  await removeApp();
  await waitFor(() => expect(remove).toHaveBeenLastCalledWith('A777', 'r8'));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_title' }),
  ).toBeInTheDocument();
});

test('Add workspace offers an app already in a workspace too, and two apps in one team are told apart', async () => {
  const user = userEvent.setup();
  response = {
    ...response,
    workspaces: [
      { ...workspace, appName: 'Support bot' },
      { ...workspace, workspaceId: 'workspace-2', appId: 'A777', appName: 'Sales bot' },
    ],
  };
  jest.mocked(dataService.getSlackApps).mockResolvedValue({
    configured: true,
    canManage: true,
    apps: [
      { appId: 'A123', name: 'Support bot', clientId: '123.456', revision: 'r1' },
      { appId: 'A777', name: 'Sales bot', clientId: '7.7', revision: 'r7' },
      { appId: 'A900', name: 'Spare', clientId: '9.9', revision: 'r9' },
    ],
  });
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(await screen.findByText('Sales bot')).toBeInTheDocument();
  expect(screen.getByText('Support bot')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_add_workspace' }));
  expect(await screen.findByRole('listitem', { name: 'Spare' })).toBeInTheDocument();
  const used = screen.getByRole('listitem', { name: 'Sales bot' });
  expect(within(used).getByRole('button', { name: 'com_ui_slack_connect_named' })).toBeEnabled();
});

test('Add workspace reads past a page of apps that are all in use', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.getSlackApps).mockImplementation(async (cursor?: string) =>
    cursor
      ? {
          configured: true,
          canManage: true,
          apps: [{ appId: 'A900', name: 'Spare', clientId: '9.9', revision: 'r9' }],
        }
      : {
          configured: true,
          canManage: true,
          apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1' }],
          next: 'p2',
        },
  );
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  expect(await screen.findByRole('listitem', { name: 'Spare' })).toBeInTheDocument();
});

test('Add workspace reads every workspace page before offering an app to connect', async () => {
  const user = userEvent.setup();
  list.mockImplementation(async (cursor?: string) =>
    cursor
      ? {
          configured: true,
          canManage: true,
          workspaces: [{ ...workspace, workspaceId: 'workspace-2', appId: 'A777' }],
        }
      : { configured: true, canManage: true, workspaces: [workspace], next: 'w2' },
  );
  jest.mocked(dataService.getSlackApps).mockResolvedValue({
    configured: true,
    canManage: true,
    apps: [
      { appId: 'A777', name: 'Sales bot', clientId: '7.7', revision: 'r7' },
      { appId: 'A900', name: 'Spare', clientId: '9.9', revision: 'r9' },
    ],
  });
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  const used = await screen.findByRole('listitem', { name: 'Sales bot' });
  /* Its workspace is on the second page, so it is offered another one rather than to go on. */
  expect(within(used).getByRole('button', { name: 'com_ui_slack_connect_named' })).toBeEnabled();
});

/** A shared app before its own values are saved, and what the server knows about it after. */
function newApp() {
  const state = { saved: false, checked: false };
  const app = () => ({
    appId: 'A555',
    clientId: '5.5',
    revision: 'r5',
    ...(state.checked ? { eventsVerifiedAt: CHECKED } : {}),
  });
  jest.mocked(dataService.getSlackApps).mockImplementation(async () => ({
    configured: true,
    canManage: true,
    apps: state.saved ? [app()] : [],
    setup: {
      redirectUri: 'https://librechat.example.com/api/channels/workspaces/oauth/callback',
      eventsBaseUrl: 'https://bot.example.com/slack/events',
      interactionsBaseUrl: 'https://bot.example.com/slack/interactions',
      manifest: {
        features: {},
        settings: { event_subscriptions: { request_url: 'https://bot.example.com/slack/events' } },
      } as object as SlackWorkspaceManifest,
    },
  }));
  jest.mocked(dataService.configureSlackApp).mockImplementation(async () => {
    state.saved = true;
    return app();
  });
  return state;
}

async function saveValues() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_have_app' }));
  await user.type(screen.getByLabelText('com_ui_slack_apps_app_id'), 'A555');
  await user.type(screen.getByLabelText('com_ui_slack_apps_client_id'), '5.5');
  await user.type(screen.getByLabelText('com_ui_slack_apps_client_secret'), 'secret');
  await user.type(screen.getByLabelText('com_ui_slack_apps_signing_secret'), 'signing');
  await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
}

const step = () => screen.getByRole('listitem', { current: 'step' }).textContent;

test('the setup goes from a new app through the check and the workspace to an agent', async () => {
  const user = userEvent.setup();
  const app = newApp();
  response.workspaces = [];
  jest.mocked(dataService.listAgents).mockResolvedValue({
    object: 'list',
    data: [{ id: 'agent-support', name: 'Support Bot' } as Agent],
    first_id: 'agent-support',
    last_id: 'agent-support',
    has_more: false,
  });
  const create = jest.mocked(dataService.createWorkspaceAgentChannel).mockResolvedValue({
    channelId: 'binding-support',
    workspaceId: 'workspace-1',
    revision: 'c1',
  } as AgentChannel);
  const route = jest.mocked(dataService.setAgentChannelWorkspaceRoute);
  await page(false);
  await openDialog();
  await screen.findByRole('heading', { name: 'com_ui_slack_create_app' });
  expect(step()).toBe('com_ui_slack_step_app');
  const name = screen.getByRole('textbox', { name: 'com_ui_slack_app_name' });
  await user.clear(name);
  /* A name Slack would reduce to nothing does not leave for Slack. */
  await user.type(name, '---');
  expect(screen.getByRole('button', { name: 'com_ui_channels_create_in_slack' })).toBeDisabled();
  await user.clear(name);
  await user.type(name, 'Desk, at Tallgrass!');
  /* Leaving for Slack tells LibreChat to expect the address check; a failure changes nothing. */
  jest.mocked(dataService.openSlackSetup).mockRejectedValue(new Error('not there yet'));
  await user.click(screen.getByRole('link', { name: 'com_ui_channels_create_in_slack' }));
  expect(dataService.openSlackSetup).toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  await saveValues();
  /* The name typed before the values were pasted is the one that is saved. */
  expect(dataService.configureSlackApp).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Desk at Tallgrass' }),
  );

  await screen.findByRole('heading', { name: 'com_ui_slack_check_title' });
  expect(step()).toBe('com_ui_slack_step_verify');
  app.checked = true;
  comeBack();

  await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_connect' });
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_workspaces_connect' }));
  expect(connect).toHaveBeenCalledWith(undefined, 'A555');
  await waitFor(() => expect(popup.location.href).not.toBe(''));
  response = { ...response, workspaces: [{ ...workspace, appId: 'A555' }] };
  settle('succeeded');

  await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' });
  await user.click(await screen.findByRole('combobox', { name: 'com_ui_slack_route_agent_named' }));
  await user.click(await screen.findByRole('option', { name: 'Support Bot' }));
  await waitFor(() =>
    expect(route).toHaveBeenCalledWith('agent-support', 'binding-support', {
      channelRevision: 'c1',
    }),
  );
  expect(create).toHaveBeenCalledWith('agent-support', 'workspace-1');
  expect(await screen.findByRole('heading', { name: 'Engineering' })).toBeInTheDocument();
});

test('the check step waits without calling anything wrong, and resumes after closing', async () => {
  const user = userEvent.setup();
  const app = newApp();
  app.saved = true;
  response.workspaces = [];
  await page(false);
  await openDialog();
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  await screen.findByRole('heading', { name: 'com_ui_slack_check_title' });

  const reads = jest.mocked(dataService.getSlackApps).mock.calls.length;
  comeBack();
  await waitFor(() =>
    expect(jest.mocked(dataService.getSlackApps).mock.calls.length).toBeGreaterThan(reads),
  );
  /* Nothing has arrived: the check is missing, which says nothing about the saved values. */
  expect(step()).toBe('com_ui_slack_step_verify');
  expect(screen.getByText('com_ui_slack_check_waiting')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  /* What to do when it does not work stays closed: no time passing opens it. */
  expect(screen.getByRole('button', { name: 'com_ui_slack_check_still' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  app.checked = true;
  await openDialog();
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_connect' }),
  ).toBeInTheDocument();
});

test('an app already in one workspace adds a second and asks for its agent', async () => {
  const user = userEvent.setup();
  await page(false);
  await openDialog();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_connect_named' }));
  expect(await screen.findByText(/com_ui_slack_distribution$/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_workspaces_connect' }));
  expect(connect).toHaveBeenCalledWith(undefined, 'A123');
  await waitFor(() => expect(popup.location.href).not.toBe(''));
  response = {
    ...response,
    workspaces: [workspace, { ...workspace, workspaceId: 'workspace-2', teamName: 'Design' }],
  };
  settle('succeeded');
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' }),
  ).toBeInTheDocument();
  expect(await screen.findByText('com_ui_slack_agent_none')).toBeInTheDocument();
});

test('a blocked popup is actionable and does not create an installation attempt', async () => {
  jest.spyOn(window, 'open').mockReturnValue(null);
  response.workspaces = [];
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await connectFromAdd();
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(toast('com_ui_slack_popup_blocked', 'error')),
  );
  expect(connect).not.toHaveBeenCalled();
});

test('cancelling a pending installation invalidates the attempt on the server', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await connectFromAdd();
  await screen.findByText('com_ui_slack_workspaces_waiting');
  await user.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith('this-flow'));
});

test('a closed popup asks before cancelling, and Cancel retires the install', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await connectFromAdd();
  await waitFor(() => expect(popup.location.href).not.toBe(''));
  popup.closed = true;
  const dialog = await screen.findByRole(
    'dialog',
    { name: 'com_ui_slack_popup_closed' },
    { timeout: 3000 },
  );
  expect(cancel).not.toHaveBeenCalled();
  await user.click(within(dialog).getByRole('button', { name: 'com_ui_cancel' }));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith('this-flow'));
  await waitFor(() =>
    expect(
      screen.queryByRole('dialog', { name: /com_ui_slack_popup_closed|com_ui_slack_connecting/ }),
    ).not.toBeInTheDocument(),
  );
});

test('Edit app rotates one secret with the app revision and keeps the other', async () => {
  const user = userEvent.setup();
  const configure = jest
    .spyOn(dataService, 'configureSlackApp')
    .mockResolvedValue({ appId: 'A123', clientId: '123.456', revision: 'r2' });
  const { client } = await page();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app' }));
  expect(await screen.findByRole('heading', { name: 'com_ui_slack_edit_app' })).toBeInTheDocument();
  await user.type(screen.getByLabelText('com_ui_slack_apps_signing_secret'), 'rotated');
  await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() =>
    expect(configure).toHaveBeenCalledWith({
      appId: 'A123',
      clientId: '123.456',
      name: '',
      signingSecret: 'rotated',
      expectedRevision: 'r1',
    }),
  );
  const cached = client
    .getMutationCache()
    .getAll()
    .map((mutation) => mutation.state.variables);
  expect(JSON.stringify(cached ?? null)).not.toContain('rotated');
  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  expect(await screen.findByRole('heading', { name: 'Engineering' })).toBeInTheDocument();
});

test('Edit app shows a retry when a later page of apps fails instead of loading forever', async () => {
  const user = userEvent.setup();
  jest.spyOn(dataService, 'getSlackApps').mockImplementation(async (cursor?: string) => {
    if (cursor) throw new Error('page failed');
    return {
      configured: true,
      canManage: true,
      apps: [{ appId: 'A999', clientId: '9.9', revision: 'r9' }],
      next: 'p2',
    };
  });
  await page();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app' }));
  expect(await screen.findByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
});

test('None removes a channel route and Add channel routes a picked channel', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
    agents,
    routes: [
      {
        externalChannelId: 'C1',
        channelName: 'engineering',
        channelId: 'binding-support',
        agentId: 'agent-support',
        agentName: 'Support Bot',
        revision: 'route-1',
      },
    ],
  });
  jest.mocked(dataService.getSlackWorkspaceChannels).mockResolvedValue({
    channels: [
      { id: 'C1', name: 'engineering', private: false, routed: true },
      { id: 'C2', name: 'eng-alerts', private: false, routed: false },
    ],
  });
  const remove = jest.mocked(dataService.removeSlackWorkspaceRoute).mockResolvedValue(undefined);
  const assign = jest
    .mocked(dataService.assignSlackWorkspaceRoute)
    .mockResolvedValue({ revision: 'route-2' });
  await page();

  /* The localize mock drops arguments: rows are DMs and mentions, then #engineering. */
  const rows = await screen.findAllByRole('combobox', { name: 'com_ui_slack_route_agent_named' });
  await user.click(rows[1]);
  await user.click(await screen.findByRole('option', { name: 'com_ui_none' }));
  await waitFor(() =>
    expect(remove).toHaveBeenCalledWith('workspace-1', {
      externalChannelId: 'C1',
      expectedRevision: 'route-1',
    }),
  );

  await user.click(screen.getByRole('button', { name: 'com_ui_slack_add_channel' }));
  await user.type(screen.getByRole('combobox', { name: 'com_ui_slack_search_channels' }), 'eng');
  await user.click(await screen.findByRole('option', { name: /eng-alerts/ }));
  const choose = screen.getByRole('combobox', { name: 'com_ui_slack_choose_agent' });
  expect(choose).not.toHaveTextContent('none');
  await user.click(choose);
  const list = document.getElementById(choose.getAttribute('aria-controls') ?? '');
  await user.click(await within(list as HTMLElement).findByRole('option', { name: 'Support Bot' }));
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith('workspace-1', {
      externalChannelId: 'C2',
      channelId: 'binding-support',
    }),
  );
});

test('a failed routing load offers a retry that brings the table back', async () => {
  const user = userEvent.setup();
  jest
    .mocked(dataService.getSlackWorkspaceRoutes)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({ agents: [], routes: [] });
  await page();
  await user.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
  expect(await screen.findByRole('list', { name: 'com_ui_slack_routing' })).toBeInTheDocument();
});

test('a DM route is labelled as a direct message, not an unreadable channel', async () => {
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
    agents: [{ channelId: 'binding-support', agentId: 'agent-support', name: 'Support Bot' }],
    routes: [
      {
        externalChannelId: 'D9ABCDEF',
        channelId: 'binding-support',
        agentId: 'agent-support',
        agentName: 'Support Bot',
        revision: 'route-1',
      },
    ],
  });
  await page();
  const table = await screen.findByRole('list', { name: 'com_ui_slack_routing' });
  expect(await within(table).findByText('com_ui_slack_dm_route')).toBeInTheDocument();
  expect(within(table).queryByText('com_ui_slack_channel_unnamed')).not.toBeInTheDocument();
});

/** The one agent the caller may connect. */
function oneAgent() {
  jest.mocked(dataService.listAgents).mockResolvedValue({
    object: 'list',
    data: [{ id: 'agent-support', name: 'Support Bot' } as Agent],
    first_id: 'agent-support',
    last_id: 'agent-support',
    has_more: false,
  });
}

/** Opens the agent step from the line of a workspace no agent answers. */
async function resumeFromList() {
  const user = userEvent.setup();
  await openDialog();
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' });
  return user;
}

/** Opens the agent step from the workspace's own page. */
async function chooseFromPage() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_agent_title' }));
  await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' });
  return user;
}

test('a workspace no agent answers says so in the list and leads to choosing one', async () => {
  response.workspaces = [{ ...workspace, unrouted: true }];
  await page(false);
  await openDialog();
  expect(await screen.findByText('com_ui_slack_agent_chip')).toBeInTheDocument();
  await userEvent.setup().keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const user = await resumeFromList();
  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  expect(await screen.findByText('com_ui_slack_agent_chip')).toBeInTheDocument();
});

test('a workspace that answers in a channel is not told that no agent answers', async () => {
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({
    routes: [
      {
        externalChannelId: 'C1',
        channelName: 'support',
        channelId: 'binding-support',
        agentId: 'agent-support',
        agentName: 'Support Bot',
        revision: 'route-c1',
      },
    ],
    agents,
  });
  await page();
  expect(await screen.findByText('support')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_slack_agent_unset')).toBeNull();
});

test('an agent step another admin left a connection behind for makes its own', async () => {
  oneAgent();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([
    {
      channelId: 'theirs',
      workspaceId: 'workspace-1',
      createdBy: 'someone-else',
      status: 'pending_install',
      revision: 't1',
    } as AgentChannel,
  ]);
  const create = jest.mocked(dataService.createWorkspaceAgentChannel).mockResolvedValue({
    channelId: 'mine',
    revision: 'c1',
  } as AgentChannel);
  await page();
  const user = await chooseFromPage();
  await user.click(await screen.findByRole('combobox', { name: 'com_ui_slack_route_agent_named' }));
  await user.click(await screen.findByRole('option', { name: 'Support Bot' }));
  await waitFor(() =>
    expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
      'agent-support',
      'mine',
      {
        channelRevision: 'c1',
      },
    ),
  );
  expect(create).toHaveBeenCalledWith('agent-support', 'workspace-1');
});

test('the agent step says there is no agent where agents are turned off', async () => {
  await page(true, {});
  await chooseFromPage();
  expect(await screen.findByText('com_ui_slack_agent_none')).toBeInTheDocument();
});

test('a workspace disconnected, or a right taken away, elsewhere replaces the view with why', async () => {
  response.workspaces = [{ ...workspace, unrouted: true }];
  await page(false);
  await resumeFromList();
  response = { ...response, workspaces: [{ ...workspace, status: 'disconnected' }] };
  comeBack();
  expect(await screen.findByText('com_ui_slack_workspace_gone')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_ui_slack_start_new' })).toBeInTheDocument();

  response = { configured: true, canManage: false, workspaces: [] };
  comeBack();
  expect(await screen.findByText('com_ui_slack_workspaces_admin')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_start_new' })).toBeNull();
});

test('back from an app opened in the list returns to the list, not to Add workspace', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  await page(false);
  await openDialog();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app_named' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_back' }));
  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_apps_add' })).toBeNull();
});

test('Cancel in Slack is noted calmly, and only for that attempt', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  await page(false);
  await openDialog();
  await connectFromAdd();
  await screen.findByText('com_ui_slack_workspaces_waiting');
  await waitFor(() => expect(popup.location.href).not.toBe(''));
  act(() =>
    channels[0].onmessage?.(
      new MessageEvent('message', {
        data: { flowId: 'this-flow', outcome: 'failed', error: 'access_denied' },
      }),
    ),
  );
  expect(await screen.findByText('com_ui_slack_install_cancelled')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(mockToast).not.toHaveBeenCalledWith(toast('com_ui_oauth_error_access_denied', 'error'));

  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_connect' });
  expect(screen.queryByText('com_ui_slack_install_cancelled')).toBeNull();
});

test('two presses of Add to workspace open one Slack window', async () => {
  response.workspaces = [];
  await page(false);
  await openDialog();
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }));
  const button = await screen.findByRole('button', { name: 'com_ui_slack_workspaces_connect' });
  act(() => {
    button.click();
    button.click();
  });
  expect(window.open).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(popup.location.href).not.toBe(''));
});

test('the check step sees a message to the bot while it waits', async () => {
  const user = userEvent.setup();
  const app = newApp();
  app.saved = true;
  response.workspaces = [{ ...workspace, appId: 'A555' }];
  await page(false);
  await openDialog();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_connect_named' }));
  await screen.findByRole('heading', { name: 'com_ui_slack_check_title' });
  response = { ...response, workspaces: [{ ...workspace, appId: 'A555', lastEventAt: CHECKED }] };
  expect(
    await screen.findByRole(
      'heading',
      { name: 'com_ui_slack_workspaces_connect' },
      { timeout: 6000 },
    ),
  ).toBeInTheDocument();
}, 15000);

/** From a workspace whose check is missing to step 2: the list, then the workspace's page. */
async function checkFromPage() {
  jest.mocked(dataService.getSlackApps).mockResolvedValue({
    configured: true,
    canManage: true,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1' }],
  });
  const { client } = await page();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_check_finish' }));
  await screen.findByRole('heading', { name: 'com_ui_slack_check_title' });
  /** Another admin changes something, and the tab hears of it. */
  const reread = () => act(() => client.refetchQueries());
  return { user, reread };
}

test('back passes over every view that is gone, and closes where nothing is left', async () => {
  const { user, reread } = await checkFromPage();
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_check_still' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_check_values' }));
  await screen.findByRole('heading', { name: 'com_ui_slack_edit_app' });
  response = { ...response, workspaces: [] };
  await reread();
  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  /* Step 2 and the workspace page before it are gone: one press reaches the list. */
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  await screen.findByRole('heading', { name: 'com_ui_slack_check_title' });

  jest
    .mocked(dataService.getSlackApps)
    .mockResolvedValue({ configured: true, canManage: true, apps: [] });
  await reread();
  await screen.findByText('com_ui_slack_app_gone');
  /* The list would only open step 1 again, so there is nothing to go back to. */
  expect(screen.queryByRole('button', { name: 'com_ui_back' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_start_new' }));
  await screen.findByRole('heading', { name: 'com_ui_slack_create_app' });
  expect(screen.queryByRole('button', { name: 'com_ui_back' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_have_app' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a new setup after a lost workspace goes on with its app', async () => {
  const { user, reread } = await checkFromPage();
  response = { ...response, workspaces: [] };
  await reread();
  await screen.findByText('com_ui_slack_workspace_gone');
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_start_new' }));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_check_title' }),
  ).toBeInTheDocument();
});

test('a failed workspace read opens the help at step 2, and recovering does not close it', async () => {
  const user = userEvent.setup();
  const app = newApp();
  app.saved = true;
  response.workspaces = [];
  await page(false);
  await openDialog();
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  );
  const help = await screen.findByRole('button', { name: 'com_ui_slack_check_still' });

  list.mockRejectedValue(new Error('offline'));
  comeBack();
  /* The settings row behind the dialog reports the same read, so the dialog is asked. */
  const dialog = () => within(screen.getByRole('dialog'));
  await waitFor(() =>
    expect(dialog().getByText('com_ui_slack_workspaces_load_error')).toBeInTheDocument(),
  );
  expect(help).toHaveAttribute('aria-expanded', 'true');

  list.mockImplementation(async () => response);
  comeBack();
  await waitFor(() => expect(screen.queryByText('com_ui_slack_workspaces_load_error')).toBeNull());
  expect(help).toHaveAttribute('aria-expanded', 'true');
});

test('a failed read after returning from Slack says so and does not offer to add again', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  await page(false);
  await openDialog();
  await connectFromAdd();
  await waitFor(() => expect(popup.location.href).not.toBe(''));
  list.mockRejectedValue(new Error('offline'));
  settle('succeeded');
  const dialog = () => within(screen.getByRole('dialog'));
  await waitFor(() =>
    expect(dialog().getByText('com_ui_slack_workspaces_load_error')).toBeInTheDocument(),
  );
  expect(screen.queryByRole('button', { name: 'com_ui_slack_workspaces_connect' })).toBeNull();

  response = { ...response, workspaces: [workspace] };
  list.mockImplementation(async () => response);
  await user.click(dialog().getByRole('button', { name: 'com_ui_retry' }));
  expect(
    await screen.findByRole('heading', { name: 'com_ui_slack_agent_title' }),
  ).toBeInTheDocument();
});

test('an app saved elsewhere since the last opening is listed, not passed over for step 1', async () => {
  const user = userEvent.setup();
  response.workspaces = [];
  const none = { configured: true, canManage: true, apps: [] };
  jest.mocked(dataService.getSlackApps).mockResolvedValue(none);
  await page(false);
  await openDialog();
  await screen.findByRole('heading', { name: 'com_ui_slack_create_app' });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  /* Another tab or another admin saved an app; this cache still says there is none. */
  jest.mocked(dataService.getSlackApps).mockResolvedValue({
    ...none,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1', eventsVerifiedAt: CHECKED }],
  });
  await openDialog();
  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_setup_continue_named' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'com_ui_slack_create_app' })).toBeNull();
});
