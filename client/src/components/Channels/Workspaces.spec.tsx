import React from 'react';
import userEvent from '@testing-library/user-event';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { SlackWorkspaceStatus } from 'librechat-data-provider';
import Workspaces from './Workspaces';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getSlackWorkspaces: jest.fn(),
      getSlackApps: jest.fn(),
      connectSlackWorkspace: jest.fn(),
      disconnectSlackWorkspace: jest.fn(),
      removeSlackWorkspace: jest.fn(),
      cancelSlackWorkspaceInstall: jest.fn(),
      getSlackWorkspace: jest.fn(),
      getSlackBotManagers: jest.fn(),
      searchSlackBotManagers: jest.fn(),
      setSlackBotManagers: jest.fn(),
      sendSlackWorkspaceTest: jest.fn(),
      removeSlackApp: jest.fn(),
      configureSlackApp: jest.fn(),
      openSlackSetup: jest.fn(),
      getSlackWorkspaceRoutes: jest.fn(),
      getSlackWorkspaceChannels: jest.fn(),
      assignSlackWorkspaceRoute: jest.fn(),
      removeSlackWorkspaceRoute: jest.fn(),
    },
  };
});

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
  useLocalize: () => (key: string) => key,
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

async function page(open = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Workspaces />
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

afterAll(() => {
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: previousChannel });
});

/** Opens Add workspace from the Manage list and connects the registered app. */
async function connectFromAdd() {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_connect_named' }));
}

beforeEach(() => {
  mockToast.mockClear();
  mockUser = { id: 'admin', tenantId: 'org-a' };
  response = { configured: true, canManage: true, workspaces: [workspace] };
  jest.spyOn(dataService, 'getSlackApps').mockResolvedValue({
    configured: true,
    canManage: true,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1' }],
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
  jest
    .spyOn(dataService, 'getSlackBotManagers')
    .mockResolvedValue({ managers: [], revision: 'm1', maxManagers: 20 });
  jest.spyOn(dataService, 'searchSlackBotManagers').mockResolvedValue([]);
  jest.spyOn(dataService, 'getSlackWorkspaceRoutes').mockResolvedValue({ routes: [], agents: [] });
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
  expect(await screen.findByText('com_ui_slack_workspaces_reinstall')).toBeInTheDocument();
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

test('bot access stops taking edits when the list cannot be read again after a conflict', async () => {
  const user = userEvent.setup();
  const ana = { id: 'u-ana', name: 'Ana', email: 'ana@example.com' };
  jest
    .mocked(dataService.getSlackBotManagers)
    .mockResolvedValueOnce({ managers: [ana], revision: 'm1', maxManagers: 20 })
    .mockRejectedValue(new Error('offline'));
  jest.mocked(dataService.setSlackBotManagers).mockRejectedValue(
    Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { status: 409, data: { error: 'stale_revision' } },
    }),
  );
  await page();
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_bot_managers_remove' }));
  expect(await screen.findByText('com_ui_slack_bot_managers_load_error')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_bot_managers_remove' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'com_ui_slack_bot_managers_search' })).toBeNull();
});

test.each([
  ['direct messages have an agent', directRoute, 'com_ui_slack_test_not_linked'],
  [
    'only a channel has an agent',
    { ...directRoute, externalChannelId: 'C1' },
    'com_ui_slack_test_not_linked_channel',
  ],
])('a test DM without a linked account says where to write when %s', async (_, route, message) => {
  jest.mocked(dataService.getSlackWorkspaceRoutes).mockResolvedValue({ agents, routes: [route] });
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
  await waitFor(() => expect(mockToast).toHaveBeenCalledWith(toast(message, 'error')));
});

test('a workspace with no agent offers neither a test DM nor Add channel', async () => {
  await page();
  expect(await screen.findByRole('list', { name: 'com_ui_slack_routing' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_test_dm' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'com_ui_slack_add_channel' })).toBeNull();
});

test('with no workspace, an admin reads why and can add one', async () => {
  mockUser = { id: 'admin', tenantId: 'org-a' };
  response = { configured: true, canManage: true, workspaces: [] };
  await page(false);
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(await screen.findByText('com_ui_slack_empty')).toBeInTheDocument();
  expect(screen.getByText('com_ui_slack_empty_hint')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_ui_slack_add_workspace' })).toBeEnabled();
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
    await screen.findByRole('heading', { name: 'com_ui_slack_workspaces_title' }),
  ).toBeInTheDocument();
  expect(await screen.findByText('Design')).toBeInTheDocument();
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
  expect(await screen.findByRole('button', { name: 'com_ui_slack_connect_named' })).toBeEnabled();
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

test('Add workspace leaves out an app whose workspace is active, and two apps in one team are told apart', async () => {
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
  expect(screen.queryByRole('listitem', { name: 'Sales bot' })).toBeNull();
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
  expect(await screen.findByRole('listitem', { name: 'Spare' })).toBeInTheDocument();
  expect(screen.queryByRole('listitem', { name: 'Sales bot' })).toBeNull();
});

test('Add Slack app saves a new app from its own dialog and offers it to connect', async () => {
  const user = userEvent.setup();
  let saved = false;
  jest.mocked(dataService.getSlackApps).mockImplementation(async () => ({
    configured: true,
    canManage: true,
    apps: saved ? [{ appId: 'A555', clientId: '5.5', revision: 'r5' }] : [],
  }));
  jest.mocked(dataService.configureSlackApp).mockImplementation(async () => {
    saved = true;
    return { appId: 'A555', clientId: '5.5', revision: 'r5' };
  });
  response.workspaces = [];
  await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_apps_add' }));
  const form = await screen.findByRole('dialog', { name: 'com_ui_slack_apps_add' });
  /* The create step is open, so LibreChat is told to answer Slack's address check. */
  expect(dataService.openSlackSetup).toHaveBeenCalled();
  await user.type(within(form).getByLabelText('com_ui_slack_apps_app_id'), 'A555');
  await user.type(within(form).getByLabelText('com_ui_slack_apps_client_id'), '5.5');
  await user.type(within(form).getByLabelText('com_ui_slack_apps_client_secret'), 'secret');
  await user.type(within(form).getByLabelText('com_ui_slack_apps_signing_secret'), 'signing');
  await user.click(within(form).getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(form).not.toBeInTheDocument());
  expect(
    await screen.findByRole('button', { name: 'com_ui_slack_connect_named' }),
  ).toBeInTheDocument();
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

test('Edit app fetches page 2 once after a stale cached page 1 refetches, and stops on error', async () => {
  const user = userEvent.setup();
  const principalKey = JSON.stringify([mockUser.tenantId, mockUser.id]);
  const page1 = {
    configured: true,
    canManage: true,
    apps: [{ appId: 'A999', clientId: '9.9', revision: 'r9' }],
    next: 'p2',
  };
  const page2 = {
    configured: true,
    canManage: true,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1' }],
  };
  let finishRefetch: (value: typeof page1) => void = () => undefined;
  const getApps = jest.spyOn(dataService, 'getSlackApps').mockImplementation((cursor?: string) => {
    if (!cursor) {
      return new Promise((resolve) => {
        finishRefetch = resolve;
      });
    }
    return Promise.resolve(page2);
  });

  const { client } = await page();
  client.setQueryData([QueryKeys.slackApps, principalKey], {
    pages: [page1],
    pageParams: [undefined],
  });
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app' }));
  expect(await screen.findByRole('heading', { name: 'com_ui_slack_edit_app' })).toBeInTheDocument();
  await waitFor(() => expect(getApps).toHaveBeenCalledWith(undefined));
  expect(getApps).not.toHaveBeenCalledWith('p2');

  await act(async () => finishRefetch(page1));
  expect(await screen.findByDisplayValue('123.456')).toBeInTheDocument();
  expect(getApps.mock.calls.filter(([cursor]) => cursor === 'p2')).toHaveLength(1);

  /* A failed page 2 stops automatic loading instead of looping. */
  await user.click(screen.getByRole('button', { name: 'com_ui_back' }));
  getApps.mockClear();
  getApps.mockImplementation((cursor?: string) => {
    if (!cursor) return Promise.resolve(page1);
    return Promise.reject(new Error('page 2 failed'));
  });
  client.setQueryData([QueryKeys.slackApps, principalKey], {
    pages: [page1],
    pageParams: [undefined],
  });
  await user.click(await screen.findByRole('button', { name: 'com_ui_slack_edit_app' }));
  expect(await screen.findByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
  expect(getApps.mock.calls.filter(([cursor]) => cursor === 'p2')).toHaveLength(1);
});

test('Add workspace fetches page 2 of apps and workspaces after stale cached page 1 refetches', async () => {
  const user = userEvent.setup();
  const principalKey = JSON.stringify([mockUser.tenantId, mockUser.id]);
  const wsPage1 = { configured: true, canManage: true, workspaces: [workspace], next: 'w2' };
  const wsPage2 = { configured: true, canManage: true, workspaces: [] };
  const appsPage1 = {
    configured: true,
    canManage: true,
    apps: [{ appId: 'A123', clientId: '123.456', revision: 'r1' }],
    next: 'p2',
  };
  const appsPage2 = {
    configured: true,
    canManage: true,
    apps: [{ appId: 'A456', name: 'Second App', clientId: '456.789', revision: 'r2' }],
  };

  let finishWsRefetch: ((value: typeof wsPage1) => void) | null = null;
  let holdNextWs = false;
  list.mockImplementation((cursor?: string) => {
    if (!cursor && holdNextWs) {
      holdNextWs = false;
      return new Promise((resolve) => {
        finishWsRefetch = resolve;
      });
    }
    return Promise.resolve(cursor ? wsPage2 : wsPage1);
  });

  let finishAppsRefetch: (value: typeof appsPage1) => void = () => undefined;
  const getApps = jest.spyOn(dataService, 'getSlackApps').mockImplementation((cursor?: string) => {
    if (!cursor) {
      return new Promise((resolve) => {
        finishAppsRefetch = resolve;
      });
    }
    return Promise.resolve(appsPage2);
  });

  const { client } = await page(false);
  await user.click(await screen.findByRole('button', { name: /com_ui_manage|com_ui_slack_setup/ }));
  expect(await screen.findByText('Engineering')).toBeInTheDocument();

  client.setQueryData([QueryKeys.slackApps, principalKey], {
    pages: [appsPage1],
    pageParams: [undefined],
  });
  holdNextWs = true;
  void client.invalidateQueries([QueryKeys.slackWorkspaces, principalKey]);
  await user.click(screen.getByRole('button', { name: 'com_ui_slack_add_workspace' }));
  await waitFor(() => expect(finishWsRefetch).not.toBeNull());
  expect(list.mock.calls.filter(([cursor]) => cursor === 'w2')).toHaveLength(0);

  await act(async () => finishWsRefetch?.(wsPage1));
  await waitFor(() =>
    expect(list.mock.calls.filter(([cursor]) => cursor === 'w2')).toHaveLength(1),
  );
  await waitFor(() => expect(getApps).toHaveBeenCalledWith(undefined));
  expect(getApps.mock.calls.filter(([cursor]) => cursor === 'p2')).toHaveLength(0);

  await act(async () => finishAppsRefetch(appsPage1));
  expect(await screen.findByText('Second App')).toBeInTheDocument();
  expect(getApps.mock.calls.filter(([cursor]) => cursor === 'p2')).toHaveLength(1);
});
