import React from 'react';
import axios from 'axios';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { dataService, request, QueryKeys, MutationKeys } from 'librechat-data-provider';
import { SLACK_CHANNEL_BOT_SCOPES, SLACK_CHANNEL_BOT_EVENTS } from 'librechat-data-provider';
import type { AgentChannel, SlackChannelManifest, SlackWorkspace } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { settingsOpenAtom } from '~/components/Nav/Settings';
import Channels from '../Channels';

const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
const toast = (status: 'success' | 'error', message: string) =>
  expect.objectContaining({ message, status });
/** A failed action says so in the toast, in words of our own. */
const failed = (message = 'com_ui_channels_action_error') =>
  waitFor(() => expect(mockToast).toHaveBeenCalledWith(toast('error', message)));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useDebounce: jest.requireActual('~/hooks/Input/useDebounce').default,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    listAgentChannels: jest.fn(),
    getSlackWorkspaces: jest.fn(),
    getSlackWorkspace: jest.fn(),
    createWorkspaceAgentChannel: jest.fn(),
    getAgentChannelWorkspaceRoutes: jest.fn(),
    getAgentChannelWorkspaceTarget: jest.fn(),
    setAgentChannelWorkspaceRoute: jest.fn(),
    removeAgentChannelWorkspaceRoute: jest.fn(),
    createAgentChannel: jest.fn(),
    getAgentChannelManifest: jest.fn(),
    activateAgentChannel: jest.fn(),
    disableAgentChannel: jest.fn(),
    deleteAgentChannel: jest.fn(),
    changeAgentChannelMode: jest.fn(),
    setAgentChannelThreadContext: jest.fn(),
    getDiscordApplications: jest.fn(),
    getDiscordGuilds: jest.fn(),
    getDiscordAgentBindings: jest.fn(),
  },
}));
const pending: AgentChannel = {
  revision: 'revision-1',
  channelId: 'channel-1',
  agentId: 'agent-1',
  createdBy: 'admin-1',
  type: 'slack',
  status: 'pending_install',
  credentialMode: 'per_user',
};
const manifest: SlackChannelManifest = {
  display_information: { name: 'Test agent' },
  features: {
    bot_user: { display_name: 'test_agent' },
    agent_view: { agent_description: 'Test agent' },
    app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false },
  },
  oauth_config: { scopes: { bot: [...SLACK_CHANNEL_BOT_SCOPES] } },
  settings: {
    socket_mode_enabled: true,
    event_subscriptions: { bot_events: [...SLACK_CHANNEL_BOT_EVENTS] },
    interactivity: { is_enabled: true },
    org_deploy_enabled: false,
    token_rotation_enabled: false,
  },
};
function renderChannels({
  agentId = 'agent-1',
  wrapInForm = false,
  userId = 'admin-1',
  tenantId = 'tenant-a',
  isAdmin = false,
  discord = false,
  page = false,
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const submit = jest.fn((event) => event.preventDefault());
  const component = (
    <Channels
      agentId={agentId || undefined}
      userId={userId}
      tenantId={tenantId}
      isAdmin={isAdmin}
      discord={discord}
    />
  );
  const view = render(
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider value={page}>
        {wrapInForm ? (
          <form onSubmit={submit}>
            {component}
            <button type="submit">{'Save agent'}</button>
          </form>
        ) : (
          component
        )}
      </WorkspaceContext.Provider>
    </QueryClientProvider>,
  );
  return { ...view, client, submit };
}
async function openConnection(
  user: ReturnType<typeof userEvent.setup>,
  status: AgentChannel['status'] = 'pending_install',
) {
  await user.click(
    await screen.findByRole('button', {
      name: status === 'pending_install' ? 'com_ui_channels_setup' : 'com_ui_channels_manage',
    }),
  );
}
async function chooseBot(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' }));
  await user.click(await screen.findByRole('option', { name: /Engineering/ }));
}
async function next(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'com_ui_continue' }));
}

async function openAdd(user: ReturnType<typeof userEvent.setup>) {
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'com_ui_channels_add' })).toBeEnabled(),
  );
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_add' }));
  await user.click(await screen.findByRole('button', { name: /com_ui_channels_slack/ }));
}
beforeEach(() => {
  mockToast.mockClear();
  jest
    .mocked(dataService.getSlackWorkspaces)
    .mockReset()
    .mockResolvedValue({ configured: false, canManage: false, workspaces: [] });
  jest.mocked(dataService.listAgentChannels).mockReset().mockResolvedValue([]);
  jest.mocked(dataService.createAgentChannel).mockReset().mockResolvedValue(pending);
  jest.mocked(dataService.getAgentChannelManifest).mockReset().mockResolvedValue(manifest);
  jest
    .mocked(dataService.activateAgentChannel)
    .mockReset()
    .mockResolvedValue({ ...pending, status: 'active' });
  jest
    .mocked(dataService.disableAgentChannel)
    .mockReset()
    .mockResolvedValue({ ...pending, status: 'disabled' });
  jest.mocked(dataService.deleteAgentChannel).mockReset().mockResolvedValue(undefined);
  jest
    .mocked(dataService.changeAgentChannelMode)
    .mockReset()
    .mockResolvedValue({ ...pending, status: 'disabled', credentialMode: 'shared' });
});
test('unsaved Agent shows a disabled row without fetching', () => {
  renderChannels({ agentId: '' });
  expect(screen.getByRole('heading', { name: 'com_ui_channels_title' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_ui_channels_add' })).toBeDisabled();
  expect(screen.queryByText('com_ui_channels_save_first')).not.toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(dataService.listAgentChannels).not.toHaveBeenCalled();
});
test('each connection is a row: the Slack mark with a status dot, the name, and its manage action', async () => {
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([
      pending,
      { ...pending, channelId: 'channel-2', status: 'active', revision: 'r2' },
    ]);
  renderChannels();
  const rows = await screen.findAllByRole('listitem');
  expect(rows).toHaveLength(2);

  rows.forEach((row) => {
    expect(row.querySelector('svg')).toBeInTheDocument();
    expect(row.querySelector('img')).not.toBeInTheDocument();
    expect(within(row).getByText('com_ui_channels_slack')).toBeInTheDocument();
    expect(
      within(row).queryByRole('button', { name: 'com_ui_channels_delete_connection' }),
    ).not.toBeInTheDocument();
  });

  // The state is the dot on the mark; its words stay for assistive technology only.
  expect(rows[0].querySelector('.bg-status-warning')).toBeInTheDocument();
  expect(rows[1].querySelector('.bg-status-success')).toBeInTheDocument();
  /** Only the active state is left to the dot; a state that needs an action is named on the row. */
  expect(within(rows[0]).getByText('com_ui_channels_pending')).not.toHaveClass('sr-only');
  expect(within(rows[1]).getByText('com_ui_channels_active')).toHaveClass('sr-only');

  // Every row's action waits for hover or focus.
  const setup = within(rows[0]).getByRole('button', { name: 'com_ui_channels_setup' });
  const manage = within(rows[1]).getByRole('button', { name: 'com_ui_channels_manage' });
  expect(setup.parentElement).toHaveClass('no-touch:opacity-0', 'group-hover:opacity-100');
  expect(manage.parentElement).toHaveClass('no-touch:opacity-0', 'group-hover:opacity-100');
});
test('deleting a connection lives inside its manage dialog behind a confirmation alertdialog', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user);
  const dialog = await screen.findByRole('dialog');

  await user.click(
    within(dialog).getByRole('button', { name: 'com_ui_channels_delete_connection' }),
  );
  const confirm = await screen.findByRole('alertdialog', { name: 'com_ui_channels_delete_title' });
  expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();

  await user.click(within(confirm).getByRole('button', { name: 'com_ui_cancel' }));
  await waitFor(() =>
    expect(
      screen.queryByRole('alertdialog', { name: 'com_ui_channels_delete_title' }),
    ).not.toBeInTheDocument(),
  );
  expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();

  jest.mocked(dataService.listAgentChannels).mockResolvedValue([]);
  await user.click(
    within(dialog).getByRole('button', { name: 'com_ui_channels_delete_connection' }),
  );
  const again = await screen.findByRole('alertdialog', { name: 'com_ui_channels_delete_title' });
  await user.click(within(again).getByRole('button', { name: 'com_ui_delete' }));
  await waitFor(() =>
    expect(dataService.deleteAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1'),
  );
  await waitFor(() => expect(screen.queryAllByRole('listitem')).toHaveLength(0));
});
const threadGroup = { name: 'com_ui_channels_thread_context' };
const threadChoice = (choice: 'off' | 'own' | 'everyone') => ({
  name: `com_ui_channels_thread_context_${choice}`,
});
test('the add step is a clean choice: cards, one way out, no intro text and no corner close', async () => {
  const user = userEvent.setup();
  renderChannels();
  await openAdd(user);

  const dialog = await screen.findByRole('dialog', { name: 'com_ui_channels_add_slack' });
  expect(within(dialog).queryByRole('button', { name: 'Close' })).not.toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'com_ui_cancel' })).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channels_manual_help')).not.toBeInTheDocument();
  const mode = within(dialog).getByRole('radiogroup', { name: 'com_ui_channel_link_mode' });
  expect(within(mode).getAllByRole('radio')).toHaveLength(2);
  const thread = within(dialog).getByRole('radiogroup', threadGroup);
  expect(within(thread).getAllByRole('radio')).toHaveLength(3);
});
test('Add opens without creating; Escape returns focus and resets mode', async () => {
  const user = userEvent.setup();
  renderChannels();
  expect(screen.queryByText('com_ui_channels_shared_notice')).not.toBeInTheDocument();
  await openAdd(user);
  expect(screen.getByRole('radio', { name: 'com_ui_channel_link_per_user' })).toBeChecked();
  await user.click(screen.getByRole('radio', { name: 'com_ui_channel_link_shared' }));
  expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('button', { name: 'com_ui_channels_add' })).toHaveFocus();
  await openAdd(user);
  expect(screen.getByRole('radio', { name: 'com_ui_channel_link_per_user' })).toBeChecked();
});
test('starts with everyone and keeps a chosen thread setting when the mode changes', async () => {
  const user = userEvent.setup();
  renderChannels();
  await openAdd(user);
  const everyone = screen.getByRole('radio', threadChoice('everyone'));
  expect(everyone).toBeChecked();
  expect(everyone).toHaveAccessibleDescription('com_ui_channels_thread_context_everyone_help');
  await user.click(screen.getByRole('radio', threadChoice('off')));
  await user.click(screen.getByRole('radio', { name: 'com_ui_channel_link_shared' }));
  await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
  await waitFor(() =>
    expect(dataService.createAgentChannel).toHaveBeenCalledWith('agent-1', 'shared', 'off'),
  );
});
test('shows everyone for an existing connection and saves a change at once', async () => {
  const user = userEvent.setup();
  const active = { ...pending, status: 'active' as const };
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValueOnce([active])
    .mockResolvedValue([{ ...active, threadContext: 'own' }]);
  jest
    .mocked(dataService.setAgentChannelThreadContext)
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValue({ ...active, threadContext: 'own' });
  renderChannels();
  await user.click(await screen.findByRole('button', { name: 'com_ui_channels_manage' }));
  const everyone = await screen.findByRole('radio', threadChoice('everyone'));
  const own = screen.getByRole('radio', threadChoice('own'));
  expect(everyone).toBeChecked();
  await user.click(own);
  await failed();
  expect(screen.queryByText('private-error')).not.toBeInTheDocument();
  expect(everyone).toBeChecked();
  await user.click(own);
  await waitFor(() => expect(own).toBeChecked());
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      toast('success', 'com_ui_channels_thread_context_saved'),
    ),
  );
  expect(dataService.setAgentChannelThreadContext).toHaveBeenLastCalledWith(
    'agent-1',
    'channel-1',
    'own',
  );
});
test('sends a thread setting chosen during a save after it, and keeps the last one', async () => {
  const user = userEvent.setup();
  const active = { ...pending, status: 'active' as const };
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValueOnce([active])
    .mockResolvedValue([{ ...active, threadContext: 'off' }]);
  let finish = () => {};
  jest
    .mocked(dataService.setAgentChannelThreadContext)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ ...active, threadContext: 'own' });
        }),
    )
    .mockResolvedValue({ ...active, threadContext: 'off' });
  renderChannels();
  await user.click(await screen.findByRole('button', { name: 'com_ui_channels_manage' }));
  await user.click(await screen.findByRole('radio', threadChoice('own')));
  await user.click(screen.getByRole('radio', threadChoice('off')));
  expect(screen.getByRole('radio', threadChoice('off'))).toBeChecked();
  act(() => finish());
  await waitFor(() =>
    expect(dataService.setAgentChannelThreadContext).toHaveBeenLastCalledWith(
      'agent-1',
      'channel-1',
      'off',
    ),
  );
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      toast('success', 'com_ui_channels_thread_context_saved'),
    ),
  );
  expect(screen.getByRole('radio', threadChoice('off'))).toBeChecked();
});

test.each(['per_user', 'shared'] as const)(
  'Continue creates %s then activation keeps credentials write-only',
  async (mode) => {
    const user = userEvent.setup();
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([])
      .mockResolvedValue([pending]);
    const { client, submit } = renderChannels({ wrapInForm: true });
    await openAdd(user);
    if (mode === 'shared')
      await user.click(screen.getByRole('radio', { name: 'com_ui_channel_link_shared' }));
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await waitFor(() =>
      expect(dataService.createAgentChannel).toHaveBeenCalledWith('agent-1', mode, 'everyone'),
    );
    const toggle = await screen.findByRole('button', {
      name: 'com_ui_channels_manifest_fallback',
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('com_ui_channels_manifest')).toHaveValue(
      JSON.stringify(manifest, null, 2),
    );
    expect(screen.getByLabelText('com_ui_channels_manifest')).toHaveAttribute('readonly');
    await next(user);
    await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123{Enter}');
    expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveAttribute('type', 'password');
    await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
    await user.type(screen.getByLabelText(/com_ui_channels_signing_secret/), 'test-secret');
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValue([{ ...pending, status: 'active' }]);
    await next(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
    await waitFor(() =>
      expect(dataService.activateAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1', {
        slack: { appId: 'A123', botToken: 'test-token', signingSecret: 'test-secret' },
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(submit).not.toHaveBeenCalled();
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((x) => x.state.variables),
      ),
    ).not.toContain('test-token');
  },
);
test('pending setup is resumable and closing clears secrets', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await screen.findByText('com_ui_channels_pending');
  expect(screen.queryByLabelText('com_ui_channels_bot_token')).not.toBeInTheDocument();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await openConnection(user);
  await next(user);
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
  expect(screen.getByLabelText(/com_ui_channels_signing_secret/)).toHaveValue('');
  expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
});
test('setup is three steps: create the app, add credentials, review and activate', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user);
  const dialog = await screen.findByRole('dialog');

  const labels = ['com_ui_channels_step_create', 'com_ui_channels_step_credentials'];
  const current = () =>
    within(dialog).getByText(/com_ui_channels_step_/, { selector: '[aria-current]' });
  expect(current()).toHaveTextContent('com_ui_channels_step_create');
  labels.forEach((label) => expect(within(dialog).getByText(label)).toBeInTheDocument());
  expect(within(dialog).getByText('com_ui_channels_step_activate')).toBeInTheDocument();

  // 1: the app, with Slack's own create screen prefilled from the manifest
  expect(
    await within(dialog).findByRole('heading', { name: 'com_ui_channels_install_step' }),
  ).toBeInTheDocument();
  // What to do in Slack, in order, then the manifest as the fallback.
  const todo = within(dialog)
    .getAllByRole('listitem')
    .map((item) => item.textContent);
  expect(todo).toEqual(
    expect.arrayContaining([
      'com_ui_channels_create_step_workspace',
      'com_ui_channels_create_step_install',
    ]),
  );
  // The manifest is only the fallback, so it starts collapsed.
  expect(
    within(dialog).getByRole('button', { name: 'com_ui_channels_manifest_fallback' }),
  ).toHaveAttribute('aria-expanded', 'false');
  // The bar starts empty on the first step, then half, then full.
  const bar = within(dialog).getByRole('progressbar', { name: 'com_ui_channels_setup_progress' });
  expect(bar).toHaveAttribute('aria-valuenow', '0');
  expect(bar.firstElementChild).toHaveStyle({ transform: 'translateX(-100%)' });
  const fallbackToggle = within(dialog).getByRole('button', {
    name: 'com_ui_channels_manifest_fallback',
  });
  expect(fallbackToggle.querySelector('svg')).toHaveClass('motion-reduce:transition-none');
  const create = within(dialog).getByRole('link', { name: /com_ui_channels_create_in_slack/ });
  expect(create.getAttribute('href')).toContain(
    'https://api.slack.com/apps?new_app=1&manifest_json=',
  );
  expect(create).toHaveAttribute('rel', 'noopener noreferrer');
  expect(within(dialog).queryByRole('textbox', { name: 'com_ui_channels_manifest' })).toBeNull();
  await user.click(
    within(dialog).getByRole('button', { name: 'com_ui_channels_manifest_fallback' }),
  );
  expect(await within(dialog).findByLabelText('com_ui_channels_manifest')).toBeInTheDocument();
  expect(within(dialog).queryByLabelText('com_ui_channels_bot_token')).not.toBeInTheDocument();

  // The navigation lives in the dialog footer, bottom right, not inside the step.
  const proceed = within(dialog).getByRole('button', { name: 'com_ui_continue' });
  expect(proceed.parentElement).toHaveClass('justify-end');
  expect(within(dialog).queryByRole('button', { name: 'com_ui_back' })).not.toBeInTheDocument();

  // 2: credentials, which survive going back and forward
  await next(user);
  expect(bar).toHaveAttribute('aria-valuenow', '50');
  expect(bar.firstElementChild).toHaveStyle({ transform: 'translateX(-50%)' });
  expect(current()).toHaveTextContent('com_ui_channels_step_credentials');
  expect(within(dialog).getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
  // Each field previews the shape of its value before typing.
  expect(within(dialog).getByLabelText('com_ui_channels_app_id')).toHaveAttribute(
    'placeholder',
    'com_ui_channels_app_id_example',
  );
  expect(within(dialog).getByLabelText('com_ui_channels_bot_token')).toHaveAttribute(
    'placeholder',
    'com_ui_channels_bot_token_example',
  );
  await user.type(within(dialog).getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(within(dialog).getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await user.click(within(dialog).getByRole('button', { name: 'com_ui_back' }));
  expect(
    within(dialog).getByRole('button', { name: 'com_ui_channels_manifest_fallback' }),
  ).toBeInTheDocument();
  await next(user);
  expect(within(dialog).getByLabelText('com_ui_channels_app_id')).toHaveValue('A123');

  // 3: a review that never shows the token, then the one action that sends it
  await next(user);
  expect(bar).toHaveAttribute('aria-valuenow', '100');
  expect(current()).toHaveTextContent('com_ui_channels_step_activate');
  expect(
    within(dialog).getByRole('heading', { name: 'com_ui_channels_review_step' }),
  ).toBeInTheDocument();
  expect(within(dialog).getByText('A123')).toBeInTheDocument();
  expect(within(dialog).queryByText('test-token')).not.toBeInTheDocument();
  await user.click(within(dialog).getByRole('button', { name: 'com_ui_channels_activate' }));
  await waitFor(() =>
    expect(dataService.activateAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1', {
      slack: { appId: 'A123', botToken: 'test-token' },
    }),
  );
});
test('secrets use the masked secret field: hidden by default, revealable, never copyable', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user);
  await next(user);

  const token = screen.getByLabelText('com_ui_channels_bot_token');
  const secret = screen.getByLabelText(/com_ui_channels_signing_secret/);
  expect(token).toHaveAttribute('type', 'password');
  expect(secret).toHaveAttribute('type', 'password');
  expect(screen.getByLabelText('com_ui_channels_app_id')).not.toHaveAttribute('type', 'password');
  expect(screen.queryByRole('button', { name: 'Copy to clipboard' })).not.toBeInTheDocument();

  const reveal = screen.getAllByRole('button', { name: 'Show secret' });
  expect(reveal).toHaveLength(2);
  await user.click(reveal[0]);
  expect(token).toHaveAttribute('type', 'text');
  expect(secret).toHaveAttribute('type', 'password');
});
test('a failed activation returns to the credentials step with the error shown', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  jest.mocked(dataService.activateAgentChannel).mockRejectedValueOnce(new Error('private-error'));
  renderChannels();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await next(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));

  await failed();
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
  expect(screen.getByLabelText('com_ui_channels_app_id')).toHaveValue('A123');
});
test('the connection dialog shows the Slack mark with a status dot, and one way to close', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user);
  const dialog = await screen.findByRole('dialog');

  const details = within(dialog).getByRole('button', {
    name: 'com_ui_channels_connection_details',
  });
  expect(details.querySelector('svg')).toBeInTheDocument();
  expect(details.querySelector('img')).not.toBeInTheDocument();
  expect(details.querySelector('.bg-status-warning')).toBeInTheDocument();

  // Opening the dialog focuses the dialog itself, so the icon's card does not open on its own.
  expect(dialog).toHaveFocus();
  expect(details).not.toHaveFocus();

  // Hovering the mark reveals the status and IDs; they are not on the page itself.
  expect(within(dialog).queryByText('channel-1')).not.toBeInTheDocument();
  await user.hover(details);
  expect(await screen.findByText('channel-1')).toBeInTheDocument();
  expect(screen.getByText('com_ui_channels_status_label')).toBeInTheDocument();

  // A borderless list whose rows share one layout and one value style; the card is the only edge.
  const list = screen.getByText('channel-1').closest('dl')!;
  expect(list).toHaveClass('text-sm');
  expect(list).not.toHaveClass('border');
  expect(list.className).not.toContain('divide-');
  const rows = Array.from(list.children);
  expect(rows).toHaveLength(3);
  rows.forEach((row) => {
    expect(row).toHaveClass('flex', 'justify-between', 'py-1', 'leading-5');
    expect(row.querySelector('dd')).toHaveClass('text-text-primary', 'text-end');
  });

  // The corner close is the only dismissal: setup has Back and Continue, not a second Cancel.
  expect(within(dialog).queryByRole('button', { name: 'com_ui_cancel' })).not.toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();
  expect(within(dialog).queryByRole('separator')).not.toBeInTheDocument();
});
test('manifest is a read-only definition without editing or download controls', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user);
  await user.click(
    await screen.findByRole('button', { name: 'com_ui_channels_manifest_fallback' }),
  );
  const field = await screen.findByLabelText('com_ui_channels_manifest');
  expect(field).toHaveAttribute('readonly');
  await user.type(field, 'changed');
  expect(field).toHaveValue(JSON.stringify(manifest, null, 2));
  expect(
    screen.queryByRole('button', { name: 'com_ui_channels_manifest_reset' }),
  ).not.toBeInTheDocument();
  expect(dataService.activateAgentChannel).not.toHaveBeenCalled();
});

test('active credentials require disabling before replacement', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([{ ...pending, status: 'active' }]);
  renderChannels();
  await openConnection(user, 'active');
  expect(screen.queryByText('com_ui_channels_replace_notice')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_channels_setup' })).not.toBeInTheDocument();
  expect(screen.queryByLabelText('com_ui_channels_bot_token')).not.toBeInTheDocument();
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, status: 'disabled', revision: 'r1' }]);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_disable' }));
  expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
  const confirm = screen.getByRole('alertdialog', { name: 'com_ui_channels_disable_title' });
  await user.click(within(confirm).getByRole('button', { name: 'com_ui_channels_disable' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await openConnection(user, 'disabled');
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_setup' }));
  await next(user);
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
});
test.each([
  [undefined, 'com_ui_channels_app_unconfirmed'],
  [false, 'com_ui_channels_app_mismatch'],
])(
  'an active connection whose app Slack did not confirm (%s) needs attention and says why',
  async (appIdVerified, notice) => {
    const user = userEvent.setup();
    const slack = { teamId: 'T123', appId: 'A123', botUserId: 'B123' };
    jest.mocked(dataService.listAgentChannels).mockResolvedValue([
      { ...pending, status: 'active', slack: { ...slack, appIdVerified } },
      {
        ...pending,
        channelId: 'channel-2',
        createdBy: 'admin-2',
        status: 'active',
        slack: { ...slack, appIdVerified: true },
      },
    ]);
    renderChannels();
    const [open, confirmed] = await screen.findAllByRole('listitem');
    expect(within(open).getByText('com_ui_channel_links_attention')).not.toHaveClass('sr-only');
    expect(within(open).queryByText('com_ui_channels_active')).not.toBeInTheDocument();
    expect(within(confirmed).getByText('com_ui_channels_active')).toHaveClass('sr-only');
    await openConnection(user, 'active');
    expect(within(screen.getByRole('dialog')).getByText(notice)).toBeInTheDocument();
  },
);
test.each(['per_user', 'shared'] as const)(
  'Manage shows the %s connection indicator, metadata and expanded manifest',
  async (credentialMode) => {
    const user = userEvent.setup();
    jest.mocked(dataService.listAgentChannels).mockResolvedValue([
      {
        ...pending,
        status: 'active',
        credentialMode,
        slack: { teamId: 'T123', appId: 'A123', botUserId: 'B123' },
      },
    ]);
    renderChannels();
    await openConnection(user, 'active');
    const dialog = screen.getByRole('dialog');
    // The details live behind the icon beside the title until it is hovered or focused.
    expect(within(dialog).queryByText('channel-1')).not.toBeInTheDocument();
    await user.hover(
      within(dialog).getByRole('button', { name: 'com_ui_channels_connection_details' }),
    );
    const type = (await screen.findByText('com_ui_channels_connection_type')).closest('div')!;
    expect(
      within(type).getByText(
        credentialMode === 'shared' ? 'com_ui_channel_link_shared' : 'com_ui_channel_link_per_user',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('channel-1')).toHaveClass('font-mono', 'text-end');
    expect(screen.getByText('channel-1').closest('div')).toHaveClass('justify-between');
    expect(
      within(dialog).queryByText('com_ui_channels_manifest_description'),
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByText('com_ui_channels_gateway_required')).not.toBeInTheDocument();
    expect(screen.getByText('T123')).toHaveClass('font-mono');
    expect(screen.getByText('A123')).toBeInTheDocument();
    expect(await within(dialog).findByLabelText('com_ui_channels_manifest')).toHaveValue(
      JSON.stringify(manifest, null, 2),
    );
    expect(
      within(dialog).getByRole('button', { name: 'com_ui_channels_manifest' }),
    ).toHaveAttribute('aria-expanded', 'false');
    expect(dataService.getAgentChannelManifest).toHaveBeenCalledWith('agent-1', 'channel-1');
    expect(within(dialog).queryByLabelText('com_ui_channels_bot_token')).not.toBeInTheDocument();
    // Deleting happens from the list row's X, not from inside this dialog.
    expect(within(dialog).queryByRole('button', { name: 'com_ui_delete' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'com_ui_done' })).not.toBeInTheDocument();
    // The first Escape dismisses the details card, the second the dialog.
    await user.keyboard('{Escape}');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
  },
);
test('manifest failure in Manage can retry without hiding connection controls', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([{ ...pending, status: 'active' }]);
  jest
    .mocked(dataService.getAgentChannelManifest)
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValue(manifest);
  renderChannels();
  await openConnection(user, 'active');
  await screen.findByText('com_ui_channels_manifest_error');
  expect(screen.getByRole('button', { name: 'com_ui_channels_disable' })).toBeEnabled();
  expect(screen.queryByText('private-error')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(await screen.findByLabelText('com_ui_channels_manifest')).toHaveValue(
    JSON.stringify(manifest, null, 2),
  );
});
test('setup hides the identity control', async () => {
  const user = userEvent.setup();
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, status: 'disabled', revision: 'r1' }]);
  renderChannels();
  await openConnection(user, 'disabled');
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_setup' }));
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  const dialog = screen.getByRole('dialog');
  // Setup replaces the manage body, so the identity control is not there while it is open.
  expect(
    within(dialog).queryByRole('button', { name: 'com_ui_channel_link_change_mode' }),
  ).not.toBeInTheDocument();
});
test('the identity control opens cards for a disabled connection and saves the new mode', async () => {
  const user = userEvent.setup();
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, status: 'disabled', revision: 'r1' }]);
  renderChannels();
  await openConnection(user, 'disabled');
  await user.click(screen.getByRole('button', { name: 'com_ui_channel_link_change_mode' }));
  const group = screen.getByRole('radiogroup', { name: 'com_ui_channel_link_mode' });
  const save = screen.getByRole('button', { name: 'com_ui_save' });
  expect(save).toBeDisabled();
  await user.click(within(group).getByRole('radio', { name: 'com_ui_channel_link_shared' }));
  expect(dataService.changeAgentChannelMode).not.toHaveBeenCalled();
  await user.click(save);
  await waitFor(() =>
    expect(dataService.changeAgentChannelMode).toHaveBeenCalledWith(
      'agent-1',
      'channel-1',
      'shared',
      'r1',
    ),
  );
});
test('an active connection must be disabled before its identity can change', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([{ ...pending, status: 'active' }]);
  renderChannels();
  await openConnection(user, 'active');
  await user.click(screen.getByRole('button', { name: 'com_ui_channel_link_change_mode' }));
  const confirm = screen.getByRole('alertdialog', { name: 'com_ui_channels_mode_disable_title' });
  expect(within(confirm).getByText('com_ui_channels_mode_disable_first')).toBeInTheDocument();
  expect(
    within(confirm).getByRole('button', { name: 'com_ui_channels_mode_disable_confirm' }),
  ).toHaveClass('bg-surface-destructive');
  expect(
    screen.queryByRole('radiogroup', { name: 'com_ui_channel_link_mode' }),
  ).not.toBeInTheDocument();
  expect(dataService.changeAgentChannelMode).not.toHaveBeenCalled();
  expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
});
test('confirming the disable from the identity control lands directly on the cards', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([{ ...pending, status: 'active' }]);
  renderChannels();
  await openConnection(user, 'active');
  await user.click(screen.getByRole('button', { name: 'com_ui_channel_link_change_mode' }));
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, status: 'disabled', revision: 'r1' }]);
  const confirm = screen.getByRole('alertdialog', { name: 'com_ui_channels_mode_disable_title' });
  await user.click(
    within(confirm).getByRole('button', { name: 'com_ui_channels_mode_disable_confirm' }),
  );
  await waitFor(() => expect(dataService.disableAgentChannel).toHaveBeenCalled());
  const group = await screen.findByRole('radiogroup', { name: 'com_ui_channel_link_mode' });
  expect(within(group).getByRole('radio', { name: 'com_ui_channel_link_per_user' })).toBeChecked();
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
});
test.each([
  ['per_user', true],
  ['shared', false],
] as const)('an active %s connection explains how to use the bot in Slack', async (mode, link) => {
  const user = userEvent.setup();
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, status: 'active', credentialMode: mode }]);
  renderChannels();
  await openConnection(user, 'active');
  const dialog = screen.getByRole('dialog');
  expect(
    await within(dialog).findByRole('heading', { name: 'com_ui_channels_usage_title' }),
  ).toBeInTheDocument();
  expect(within(dialog).getByText('com_ui_channels_usage_channel')).toBeInTheDocument();
  expect(within(dialog).getByText('com_ui_channels_usage_dm')).toBeInTheDocument();
  expect(!!within(dialog).queryByText('com_ui_channels_usage_link')).toBe(link);
});
test.each([true, false])('the gateway note is shown to admins only (admin=%s)', async (isAdmin) => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([{ ...pending, status: 'active' }]);
  renderChannels({ isAdmin });
  await openConnection(user, 'active');
  const dialog = screen.getByRole('dialog');
  await within(dialog).findByRole('heading', { name: 'com_ui_channels_usage_title' });
  expect(
    !!within(dialog).queryByRole('button', { name: 'com_ui_channels_gateway_admin_note' }),
  ).toBe(isAdmin);
});
test('a pending connection has no identity control', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  renderChannels();
  await openConnection(user, 'pending_install');
  expect(
    screen.queryByRole('button', { name: 'com_ui_channel_link_change_mode' }),
  ).not.toBeInTheDocument();
});
test('list/manifest/activation errors can retry without exposing backend details; signing secret optional', async () => {
  const user = userEvent.setup();
  jest
    .mocked(dataService.listAgentChannels)
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValue([pending]);
  jest
    .mocked(dataService.getAgentChannelManifest)
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValue(manifest);
  jest
    .mocked(dataService.activateAgentChannel)
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValue({ ...pending, status: 'active' });
  renderChannels();
  await user.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
  await openConnection(user);
  await user.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
  await screen.findByRole('button', { name: 'com_ui_channels_manifest_fallback' });
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await next(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
  await failed();
  expect(screen.getByText('com_ui_channels_activation_retry')).toBeInTheDocument();
  expect(screen.getByText('com_ui_channels_signing_secret_optional')).toBeInTheDocument();
  expect(screen.queryByText('private-error')).not.toBeInTheDocument();
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await next(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
  await waitFor(() =>
    expect(dataService.activateAgentChannel).toHaveBeenLastCalledWith('agent-1', 'channel-1', {
      slack: { appId: 'A123', botToken: 'test-token' },
    }),
  );
});
test('creation failure stays retryable inside Add', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.createAgentChannel).mockRejectedValueOnce(new Error('private-error'));
  renderChannels();
  await openAdd(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
  await failed();
  expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeEnabled();
  expect(screen.queryByText('private-error')).not.toBeInTheDocument();
});
describe('asynchronous deletion refresh', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    cleanup();
    jest.useRealTimers();
  });
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  test('requires confirmation, disables draining row and stops polling after deletion', async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([pending])
      .mockResolvedValueOnce([{ ...pending, status: 'deleting' }])
      .mockResolvedValue([]);
    renderChannels();
    await openConnection(user);
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_delete_connection' }),
    );
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'com_ui_channels_delete_title' })).getByRole(
        'button',
        { name: 'com_ui_delete' },
      ),
    );
    await screen.findByText('com_ui_channels_deleting');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'com_ui_channels_manage' })).toBeDisabled(),
    );
    await advance(2000);
    await waitFor(() =>
      expect(screen.queryByText('com_ui_channels_deleting')).not.toBeInTheDocument(),
    );
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(3);
    await advance(10000);
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(3);
  });
  test.each(['active', 'pending_install', 'disabled', 'empty'] as const)(
    'does not poll idle %s list',
    async (status) => {
      jest
        .mocked(dataService.listAgentChannels)
        .mockResolvedValue(status === 'empty' ? [] : [{ ...pending, status }]);
      renderChannels();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'com_ui_channels_add' })).toBeEnabled(),
      );
      await advance(10000);
      expect(dataService.listAgentChannels).toHaveBeenCalledTimes(1);
    },
  );
  test('mixed list stops polling when deleting row disappears', async () => {
    const active: AgentChannel = { ...pending, channelId: 'channel-active', status: 'active' };
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([active, { ...pending, status: 'deleting' }])
      .mockResolvedValue([active]);
    renderChannels();
    await screen.findByText('com_ui_channels_deleting');
    await advance(2000);
    await waitFor(() =>
      expect(screen.queryByText('com_ui_channels_deleting')).not.toBeInTheDocument(),
    );
    expect(screen.getByText('com_ui_channels_active')).toBeInTheDocument();
    await advance(10000);
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(2);
  });
  test('refetch error stops polling until successful manual retry', async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([{ ...pending, status: 'deleting' }])
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce([{ ...pending, status: 'deleting' }])
      .mockResolvedValue([]);
    renderChannels();
    await screen.findByText('com_ui_channels_deleting');
    await advance(2000);
    await screen.findByText('com_ui_channels_list_error');
    expect(screen.getByRole('button', { name: 'com_ui_channels_manage' })).toBeDisabled();
    await advance(10000);
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() => expect(dataService.listAgentChannels).toHaveBeenCalledTimes(3));
    await advance(2000);
    await waitFor(() =>
      expect(screen.queryByText('com_ui_channels_deleting')).not.toBeInTheDocument(),
    );
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(4);
  });
  test('unmount stops polling', async () => {
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValue([{ ...pending, status: 'deleting' }]);
    const { unmount } = renderChannels();
    await screen.findByText('com_ui_channels_deleting');
    unmount();
    await advance(10000);
    expect(dataService.listAgentChannels).toHaveBeenCalledTimes(1);
  });
});

test('does not read or create channels before the owner is available', () => {
  renderChannels({ userId: '' });
  expect(dataService.listAgentChannels).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'com_ui_channels_add' })).toBeDisabled();
});

test.each(['pending_install', 'active', 'disabled'] as const)(
  'foreign %s connections are read-only without owner-only requests',
  async (status) => {
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValue([{ ...pending, status, createdBy: 'another-owner' }]);
    renderChannels();
    expect(await screen.findByRole('button', { name: 'com_ui_channels_read_only' })).toBeDisabled();
    expect(dataService.getAgentChannelManifest).not.toHaveBeenCalled();
    expect(dataService.activateAgentChannel).not.toHaveBeenCalled();
    expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
  },
);

test('requires the signing secret advertised by a webhook manifest before activation', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  jest.mocked(dataService.getAgentChannelManifest).mockResolvedValue({
    ...manifest,
    settings: { ...manifest.settings, socket_mode_enabled: false },
  });
  renderChannels();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  const proceed = screen.getByRole('button', { name: 'com_ui_continue' });
  expect(proceed).toBeDisabled();
  const signing = screen.getByLabelText(/com_ui_channels_signing_secret/);
  expect(signing).toBeRequired();
  expect(screen.getByText('com_ui_channels_signing_secret_required')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_channels_signing_secret_optional')).not.toBeInTheDocument();
  await user.type(signing, 'test-secret');
  expect(proceed).toBeEnabled();
  await user.click(proceed);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
  expect(dataService.activateAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1', {
    slack: { appId: 'A123', botToken: 'test-token', signingSecret: 'test-secret' },
  });
});

test('does not send credentials when the installation manifest is unavailable', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  jest.mocked(dataService.getAgentChannelManifest).mockRejectedValue(new Error('offline'));
  renderChannels();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
  await user.type(screen.getByLabelText(/com_ui_channels_signing_secret/), 'test-secret');
  expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
  expect(
    screen.queryByRole('button', { name: 'com_ui_channels_activate' }),
  ).not.toBeInTheDocument();
  expect(dataService.activateAgentChannel).not.toHaveBeenCalled();
});

test('a late operation for A cannot close B or discard B credentials', async () => {
  const user = userEvent.setup();
  const second = { ...pending, channelId: 'channel-2' };
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending, second]);
  let finish!: (channel: AgentChannel) => void;
  jest.mocked(dataService.activateAgentChannel).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  renderChannels();
  await user.click((await screen.findAllByRole('button', { name: 'com_ui_channels_setup' }))[0]);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'A-token');
  await next(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  await user.click(screen.getAllByRole('button', { name: 'com_ui_channels_setup' })[1]);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'B-token');
  await act(async () => {
    finish({ ...pending, status: 'active' });
  });
  await waitFor(() =>
    expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('B-token'),
  );
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(dataService.activateAgentChannel).toHaveBeenCalledTimes(1);
});

test('the actual activation adapter prevents credential-bearing failures reaching the mutation cache', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  jest
    .mocked(dataService.activateAgentChannel)
    .mockImplementation(
      jest.requireActual('librechat-data-provider').dataService.activateAgentChannel,
    );
  const unsafe = Object.assign(new Error('test-token'), {
    config: { data: JSON.stringify({ botToken: 'test-token', signingSecret: 'test-secret' }) },
    request: { authorization: 'test-token' },
  });
  const patch = jest.spyOn(request, 'patch').mockRejectedValueOnce(unsafe);
  const { client } = renderChannels();
  try {
    await openConnection(user);
    await next(user);
    await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
    await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
    await user.type(screen.getByLabelText(/com_ui_channels_signing_secret/), 'test-secret');
    await next(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
    await failed();
    await user.keyboard('{Escape}');
    const errors = client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.error);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual(new Error('Channel credential update failed'));
    expect(errors[0]).not.toBe(unsafe);
    const cache = JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    );
    expect(cache).not.toContain('test-token');
    expect(cache).not.toContain('test-secret');
  } finally {
    patch.mockRestore();
  }
});

test('switching owner isolates channel caches and discards the old credential form', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  const mounted = renderChannels();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'Owner-A-secret');
  jest
    .mocked(dataService.listAgentChannels)
    .mockResolvedValue([{ ...pending, channelId: 'channel-2', createdBy: 'admin-2' }]);
  mounted.rerender(
    <QueryClientProvider client={mounted.client}>
      <Channels agentId="agent-1" userId="admin-2" tenantId="tenant-b" />
    </QueryClientProvider>,
  );
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  await openConnection(user);
  await next(user);
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
  expect(dataService.getAgentChannelManifest).toHaveBeenLastCalledWith('agent-1', 'channel-2');
  expect(
    mounted.client.getQueryData([QueryKeys.agentChannels, 'admin-1', 'tenant-a', 'agent-1']),
  ).not.toEqual(
    mounted.client.getQueryData([QueryKeys.agentChannels, 'admin-2', 'tenant-b', 'agent-1']),
  );
});

test.each(['success', 'failure', 'pending-close'] as const)(
  'cached activation callbacks cannot reuse credentials after %s',
  async (outcome) => {
    const user = userEvent.setup();
    jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
    let settle!: (value: AgentChannel) => void;
    if (outcome === 'failure')
      jest
        .mocked(dataService.activateAgentChannel)
        .mockRejectedValueOnce(new Error('safe failure'));
    if (outcome === 'pending-close')
      jest.mocked(dataService.activateAgentChannel).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
    const { client } = renderChannels();
    await openConnection(user);
    await next(user);
    await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
    await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'one-use-token');
    await user.type(screen.getByLabelText(/com_ui_channels_signing_secret/), 'one-use-secret');
    await next(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
    await waitFor(() => expect(dataService.activateAgentChannel).toHaveBeenCalledTimes(1));
    const cached = client.getMutationCache().find<AgentChannel | void, Error, 'activate'>({
      mutationKey: [MutationKeys.agentChannels, 'admin-1', 'tenant-a', 'agent-1', 'channel-1'],
      exact: true,
    });
    expect(cached?.options.mutationFn).toEqual(expect.any(Function));
    if (outcome === 'failure') {
      await failed();
      expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
      expect(screen.getByLabelText(/com_ui_channels_signing_secret/)).toHaveValue('');
    } else if (outcome === 'pending-close') {
      await user.keyboard('{Escape}');
    } else {
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    await act(async () => {
      await expect(cached?.options.mutationFn?.('activate')).rejects.toThrow(/unavailable/);
    });
    expect(dataService.activateAgentChannel).toHaveBeenCalledTimes(1);
    expect(dataService.activateAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1', {
      slack: { appId: 'A123', botToken: 'one-use-token', signingSecret: 'one-use-secret' },
    });
    if (outcome === 'pending-close')
      await act(async () => settle({ ...pending, status: 'active' }));
  },
);

test('a completed closed operation cannot close a new dialog for the same channel', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  let finish!: (value: AgentChannel) => void;
  jest.mocked(dataService.activateAgentChannel).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  renderChannels();
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'old-operation-token');
  await next(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
  await waitFor(() => expect(dataService.activateAgentChannel).toHaveBeenCalledTimes(1));
  await user.keyboard('{Escape}');
  await openConnection(user);
  await next(user);
  await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'new-dialog-token');
  await act(async () => finish({ ...pending, status: 'active' }));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('new-dialog-token');
  expect(dataService.activateAgentChannel).toHaveBeenCalledTimes(1);
});

test('channel creation can be repeated after a storage failure', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.createAgentChannel).mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 503, data: { error: 'channel_operation_failed' } },
  });
  renderChannels();
  await openAdd(user);
  await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
  await failed();
  expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeEnabled();
});

test('the activation adapter keeps nothing of a failure and clears credentials', async () => {
  const user = userEvent.setup();
  jest.mocked(dataService.listAgentChannels).mockResolvedValue([pending]);
  jest
    .mocked(dataService.activateAgentChannel)
    .mockImplementation(
      jest.requireActual('librechat-data-provider').dataService.activateAgentChannel,
    );
  const patch = jest.spyOn(request, 'patch').mockRejectedValueOnce({
    isAxiosError: true,
    response: { status: 503, data: { error: 'channel_operation_failed', secret: 'test-secret' } },
    config: { data: 'test-token' },
    request: { authorization: 'test-token' },
  });
  const { client } = renderChannels();
  try {
    await openConnection(user);
    await next(user);
    await user.type(screen.getByLabelText('com_ui_channels_app_id'), 'A123');
    await user.type(screen.getByLabelText('com_ui_channels_bot_token'), 'test-token');
    await next(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_activate' }));
    await failed();
    expect(screen.getByLabelText('com_ui_channels_bot_token')).toHaveValue('');
    const mutations = client.getMutationCache().getAll();
    expect(mutations[0].state.error).toEqual(new Error('Channel credential update failed'));
    expect(JSON.stringify(mutations.map((mutation) => mutation.state))).not.toMatch(
      /test-token|test-secret/,
    );
  } finally {
    patch.mockRestore();
  }
});

describe('organization workspace connections', () => {
  const workspace: SlackWorkspace = {
    canManageBot: true,
    workspaceId: 'workspace-1',
    tenantId: 'tenant-a',
    appId: 'A123',
    teamId: 'T123',
    teamName: 'Engineering',
    botUserId: 'U123',
    status: 'active',
    revision: 'installation-1',
    scopes: [],
  };
  const configured: AgentChannel = { ...pending, workspaceId: workspace.workspaceId };
  let rows: AgentChannel[];
  beforeEach(() => {
    rows = [];
    jest.mocked(dataService.listAgentChannels).mockImplementation(async () => rows);
    jest.mocked(dataService.getSlackWorkspaces).mockResolvedValue({
      configured: true,
      canManage: true,
      workspaces: [workspace],
    });
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockReset()
      .mockResolvedValue({ configured: true, canManage: true, workspace });
    jest
      .mocked(dataService.createWorkspaceAgentChannel)
      .mockReset()
      .mockImplementation(async () => {
        rows = [configured];
        return configured;
      });
    jest
      .mocked(dataService.getAgentChannelWorkspaceRoutes)
      .mockReset()
      .mockResolvedValue({ routes: [] });
    jest
      .mocked(dataService.getAgentChannelWorkspaceTarget)
      .mockReset()
      .mockResolvedValue({ canReplace: true, occupied: false, assignedToThisChannel: false });
    jest
      .mocked(dataService.setAgentChannelWorkspaceRoute)
      .mockReset()
      .mockImplementation(async () => {
        const active: AgentChannel = {
          ...configured,
          status: 'active',
          revision: 'active-revision',
        };
        rows = [active];
        return active;
      });
    jest
      .mocked(dataService.removeAgentChannelWorkspaceRoute)
      .mockReset()
      .mockResolvedValue(undefined);
  });
  test('chooses a saved workspace and requires explicit confirmation before replacing another agent', async () => {
    const user = userEvent.setup();
    jest.mocked(dataService.getAgentChannelWorkspaceTarget).mockResolvedValue({
      canReplace: true,
      occupied: true,
      assignedToThisChannel: false,
      revision: 'observed-route',
    });
    const { submit } = renderChannels({ wrapInForm: true });
    await openAdd(user);
    await chooseBot(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    const activate = await screen.findByRole('button', {
      name: 'com_ui_channels_workspace_replace_assignment',
    });
    expect(
      screen.getByRole('link', { name: 'com_ui_channels_workspace_open_bot' }),
    ).toHaveAttribute('href', 'https://slack.com/app_redirect?app=A123&team=T123');
    expect(screen.queryByText('com_ui_channels_pending')).not.toBeInTheDocument();
    await waitFor(() => expect(activate).toBeEnabled());
    expect(screen.queryByText('com_ui_channels_workspace_routes')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_channels_workspace_delete_connection' }),
    ).not.toBeInTheDocument();
    await user.click(activate);
    expect(dataService.setAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
    const confirmation = screen.getByRole('alertdialog', {
      name: 'com_ui_channels_workspace_replace_default_title',
    });
    expect(screen.queryByLabelText('com_ui_channels_bot_token')).not.toBeInTheDocument();
    await user.click(
      within(confirmation).getByRole('button', {
        name: 'com_ui_channels_workspace_replace_assignment',
      }),
    );
    await screen.findByText('com_ui_channels_active');
    expect(dataService.createWorkspaceAgentChannel).toHaveBeenCalledWith(
      'agent-1',
      'workspace-1',
      'everyone',
    );
    expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith('agent-1', 'channel-1', {
      channelRevision: 'revision-1',
      externalChannelId: undefined,
      expectedRevision: 'observed-route',
    });
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
    expect(dataService.activateAgentChannel).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
  test('cancelling setup leaves a manageable draft with no empty assignment section', async () => {
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await chooseBot(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await screen.findByRole('button', { name: 'com_ui_channels_workspace_assign' });
    await user.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    await openConnection(user, 'active');
    await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' });
    expect(screen.queryByText('com_ui_channels_workspace_routes')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('group', { name: 'com_ui_channels_workspace_target' }),
    ).not.toBeInTheDocument();
    const remove = screen.getByRole('button', {
      name: 'com_ui_channels_workspace_delete_connection',
    });
    await user.click(remove);
    const confirmation = screen.getByRole('alertdialog', {
      name: 'com_ui_channels_workspace_delete_title',
    });
    await user.click(within(confirmation).getByRole('button', { name: /Cancel/i }));
    expect(remove).toHaveFocus();
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
    jest.mocked(dataService.deleteAgentChannel).mockImplementationOnce(async () => {
      rows = [];
    });
    await user.click(remove);
    await user.click(
      within(
        screen.getByRole('alertdialog', { name: 'com_ui_channels_workspace_delete_title' }),
      ).getByRole('button', { name: 'com_ui_channels_workspace_delete_connection' }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'com_ui_channels_manage' }),
      ).not.toBeInTheDocument(),
    );
    expect(dataService.deleteAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1');
  });

  test('requires fresh confirmation if an assignment changes while the replacement dialog is open', async () => {
    let revision = 'observed-route';
    jest.mocked(dataService.getAgentChannelWorkspaceTarget).mockImplementation(async () => ({
      canReplace: true,
      occupied: true,
      assignedToThisChannel: false,
      revision,
    }));
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openAdd(user);
    await chooseBot(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_replace_assignment' }),
    );
    revision = 'newer-route';
    await act(async () => {
      await client.invalidateQueries([QueryKeys.agentChannelWorkspaceTarget]);
    });
    const confirmation = screen.getByRole('alertdialog', {
      name: 'com_ui_channels_workspace_replace_default_title',
    });
    expect(
      await within(confirmation).findByText('com_ui_channels_workspace_replacement_changed'),
    ).toBeVisible();
    expect(
      within(confirmation).getByRole('button', {
        name: 'com_ui_channels_workspace_replace_assignment',
      }),
    ).toBeDisabled();
    expect(dataService.setAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole('button', { name: /Cancel/i }));
    await user.click(
      screen.getByRole('button', { name: 'com_ui_channels_workspace_replace_assignment' }),
    );
    await user.click(
      within(
        screen.getByRole('alertdialog', {
          name: 'com_ui_channels_workspace_replace_default_title',
        }),
      ).getByRole('button', { name: 'com_ui_channels_workspace_replace_assignment' }),
    );
    await waitFor(() =>
      expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
        'agent-1',
        'channel-1',
        expect.objectContaining({ expectedRevision: 'newer-route' }),
      ),
    );
  });

  test('ungranted bots are not offered for a new connection', async () => {
    jest.mocked(dataService.getSlackWorkspaces).mockResolvedValue({
      configured: true,
      canManage: false,
      workspaces: [{ ...workspace, canManageBot: false }],
    });
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await screen.findByText('com_ui_channels_workspace_connect_first');
    expect(screen.queryByRole('button', { name: 'Engineering' })).not.toBeInTheDocument();
    expect(dataService.createWorkspaceAgentChannel).not.toHaveBeenCalled();
  });

  test('a stale setup page cannot replace an assignment after bot management is revoked', async () => {
    jest
      .mocked(dataService.getSlackWorkspaces)
      .mockResolvedValue({ configured: true, canManage: false, workspaces: [workspace] });
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockResolvedValue({ configured: true, canManage: false, workspace });
    jest.mocked(dataService.getAgentChannelWorkspaceTarget).mockResolvedValue({
      occupied: true,
      assignedToThisChannel: false,
      canReplace: false,
      revision: 'other-route',
    });
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await chooseBot(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await screen.findByText('com_ui_channels_bot_access_required');
    expect(
      screen.getByRole('button', { name: 'com_ui_channels_workspace_replace_assignment' }),
    ).toBeDisabled();
    expect(
      screen.queryByRole('checkbox', { name: 'com_ui_channels_workspace_replace' }),
    ).not.toBeInTheDocument();
    expect(dataService.createWorkspaceAgentChannel).toHaveBeenCalledWith(
      'agent-1',
      'workspace-1',
      'everyone',
    );
    expect(dataService.setAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
  });

  test('refreshes a committed channel revision when an assignment response is lost', async () => {
    jest.mocked(dataService.setAgentChannelWorkspaceRoute).mockImplementationOnce(async () => {
      rows = [{ ...configured, status: 'active', revision: 'committed-revision' }];
      throw new Error('Response lost after commit');
    });
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await chooseBot(user);
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_assign' }),
    );
    await failed('com_ui_channels_workspace_route_error');
    await screen.findAllByText('com_ui_channels_active');
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_workspace_assign' }));
    await waitFor(() =>
      expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenLastCalledWith(
        'agent-1',
        'channel-1',
        expect.objectContaining({ channelRevision: 'committed-revision' }),
      ),
    );
  });

  test('waits for the current channel target instead of submitting a previous lookup while typing', async () => {
    rows = [{ ...configured, status: 'active' }];
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    );
    const defaultOption = await screen.findByRole('radio', {
      name: 'com_ui_channels_workspace_default',
    });
    expect(defaultOption).toHaveAttribute('aria-checked', 'true');
    defaultOption.focus();
    await user.keyboard('{ArrowRight}');
    expect(
      screen.getByRole('radio', { name: 'com_ui_channels_workspace_specific' }),
    ).toHaveAttribute('aria-checked', 'true');
    await user.type(screen.getByLabelText('com_ui_channels_workspace_channel_id'), 'C999');
    const assign = screen.getByRole('button', { name: 'com_ui_channels_workspace_assign' });
    expect(assign).toBeDisabled();
    await waitFor(() => expect(assign).toBeEnabled());
    await user.click(assign);
    expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
      'agent-1',
      'channel-1',
      expect.objectContaining({ externalChannelId: 'C999' }),
    );
  });
  test('lets members manage their own routes without installation administration', async () => {
    rows = [{ ...configured, status: 'active' }];
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockResolvedValue({ configured: true, canManage: false, workspace });
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    );
    await screen.findByRole('button', { name: 'com_ui_channels_workspace_assign' });
    expect(dataService.getAgentChannelWorkspaceRoutes).toHaveBeenCalled();
    expect(dataService.getAgentChannelWorkspaceTarget).toHaveBeenCalled();
    expect(screen.queryByText('com_ui_slack_workspaces_admin')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_cancel' })).toBeEnabled();
  });
  test('a background reload keeps the routing form and the typed channel', async () => {
    rows = [{ ...configured, status: 'active' }];
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    );
    await user.click(
      await screen.findByRole('radio', { name: 'com_ui_channels_workspace_specific' }),
    );
    const field = screen.getByLabelText('com_ui_channels_workspace_channel_id');
    await user.type(field, 'C999');
    const assign = screen.getByRole('button', { name: 'com_ui_channels_workspace_assign' });
    await waitFor(() => expect(assign).toBeEnabled());

    let fail!: (error: Error) => void;
    jest
      .mocked(dataService.listAgentChannels)
      .mockImplementationOnce(
        () => new Promise<AgentChannel[]>((_resolve, reject) => (fail = reject)),
      );
    /* The query library tells the screen about a reload on a later tick. */
    const rendered = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    void client.refetchQueries();
    await rendered();
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue('C999');
    expect(field).toHaveFocus();
    expect(field).toBeEnabled();
    expect(assign).toBeInTheDocument();
    expect(assign).toBeEnabled();

    fail(new Error('private-error'));
    await rendered();
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue('C999');
    expect(field).toHaveFocus();
    expect(assign).toBeEnabled();
  });
  test('an action clicked during a reload waits for it and refuses a changed connection', async () => {
    rows = [{ ...configured, status: 'active' }];
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openConnection(user, 'active');
    const disable = await screen.findByRole('button', { name: 'com_ui_channels_disable' });
    let finish!: (rows: AgentChannel[]) => void;
    jest
      .mocked(dataService.listAgentChannels)
      .mockImplementationOnce(() => new Promise<AgentChannel[]>((resolve) => (finish = resolve)));
    void client.refetchQueries([QueryKeys.agentChannels]);
    /* The query library tells the screen about a reload on a later tick. */
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
    await user.click(disable);
    expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
    await act(async () => finish([{ ...configured, status: 'active', revision: 'changed' }]));
    await failed('com_ui_channels_workspace_route_error');
    expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
  });
  test('shows assignment status instead of a disabled action for the selected destination', async () => {
    rows = [{ ...configured, status: 'active' }];
    jest
      .mocked(dataService.getAgentChannelWorkspaceTarget)
      .mockImplementation(async (_agent, _channel, destination) => ({
        canReplace: true,
        occupied: destination === undefined,
        assignedToThisChannel: destination === undefined,
        revision: destination === undefined ? 'owned-route' : undefined,
      }));
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    );
    await screen.findByText('com_ui_channels_workspace_assigned');
    expect(
      screen.queryByRole('button', { name: 'com_ui_channels_workspace_assign' }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'com_ui_channels_workspace_specific' }));
    await user.type(screen.getByLabelText('com_ui_channels_workspace_channel_id'), 'C999');
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'com_ui_channels_workspace_assign' }),
      ).toBeEnabled(),
    );
    expect(screen.queryByText('com_ui_channels_workspace_assigned')).not.toBeInTheDocument();
    expect(dataService.setAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
  });

  test.each([undefined, 'C123'])(
    'offers additional assignments only without a default (destination=%s)',
    async (externalChannelId) => {
      rows = [{ ...configured, status: 'active' }];
      jest.mocked(dataService.getAgentChannelWorkspaceRoutes).mockResolvedValue({
        routes: [{ externalChannelId, revision: 'route-1' }],
      });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'active');
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_remove_route' });
      const add = screen.queryByRole('button', {
        name: 'com_ui_channels_workspace_add_assignment',
      });
      if (externalChannelId) expect(add).toBeEnabled();
      else expect(add).not.toBeInTheDocument();
    },
  );

  test.each([undefined, 'C123'])(
    'reactivates a disabled connection using its retained assignment (destination=%s)',
    async (externalChannelId) => {
      rows = [{ ...configured, status: 'active' }];
      const retained = { externalChannelId, revision: 'retained-route' };
      jest
        .mocked(dataService.getAgentChannelWorkspaceRoutes)
        .mockResolvedValue({ routes: [retained] });
      jest.mocked(dataService.getAgentChannelWorkspaceTarget).mockResolvedValue({
        canReplace: true,
        occupied: true,
        assignedToThisChannel: true,
        revision: retained.revision,
      });
      jest.mocked(dataService.disableAgentChannel).mockImplementation(async () => {
        rows = [{ ...configured, status: 'disabled', revision: 'disabled-revision' }];
        return rows[0];
      });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'active');
      await user.click(await screen.findByRole('button', { name: 'com_ui_channels_disable' }));
      await openConnection(user, 'disabled');
      await user.click(await screen.findByRole('button', { name: 'com_ui_channels_activate' }));
      if (externalChannelId) {
        expect(screen.getByLabelText('com_ui_channels_workspace_channel_id')).toHaveValue(
          externalChannelId,
        );
      }
      const assign = await screen.findByRole('button', {
        name: 'com_ui_channels_workspace_assign',
      });
      await waitFor(() => expect(assign).toBeEnabled());
      await user.click(assign);
      await screen.findByText('com_ui_channels_active');
      expect(dataService.setAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
        'agent-1',
        'channel-1',
        {
          channelRevision: 'disabled-revision',
          externalChannelId,
          expectedRevision: retained.revision,
        },
      );
      expect(dataService.removeAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
    },
  );

  test('removes a selected route only after confirmation and keeps the connection active', async () => {
    rows = [{ ...configured, status: 'active' }];
    let routes = [{ externalChannelId: 'C123', revision: 'route-1' }];
    jest
      .mocked(dataService.getAgentChannelWorkspaceRoutes)
      .mockImplementation(async () => ({ routes }));
    jest.mocked(dataService.removeAgentChannelWorkspaceRoute).mockImplementation(async () => {
      routes = [];
    });
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_remove_route' }),
    );
    expect(dataService.removeAgentChannelWorkspaceRoute).not.toHaveBeenCalled();
    await user.click(
      within(
        screen.getByRole('alertdialog', { name: 'com_ui_channels_remove_assignment_title' }),
      ).getByRole('button', { name: 'com_ui_channels_workspace_remove_assignment' }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: 'com_ui_channels_workspace_remove_route' }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText('com_ui_channels_workspace_routes')).not.toBeInTheDocument();
    expect(dataService.removeAgentChannelWorkspaceRoute).toHaveBeenCalledWith(
      'agent-1',
      'channel-1',
      { externalChannelId: 'C123', expectedRevision: 'route-1' },
    );
    expect(rows[0].status).toBe('active');
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
    expect(dataService.disableAgentChannel).not.toHaveBeenCalled();
  });
  test.each([404, 410])(
    'shows an unavailable connection for HTTP %s without fetching assignments',
    async (status) => {
      const notice =
        status === 404
          ? 'com_ui_channels_workspace_not_visible'
          : 'com_ui_channels_workspace_unavailable';
      rows = [{ ...configured, status: 'disabled' }];
      jest.mocked(dataService.getSlackWorkspace).mockRejectedValue({
        isAxiosError: true,
        response: { status, data: { private: 'not-for-display' } },
      });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'disabled');
      const dialog = screen.getByRole('dialog');
      await within(dialog).findByText(notice);
      expect(dialog).toHaveFocus();
      expect(within(dialog).queryByRole('tooltip')).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: 'com_ui_retry' }),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
      ).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: 'com_ui_channels_disable' }),
      ).not.toBeInTheDocument();
      expect(dataService.getAgentChannelWorkspaceRoutes).not.toHaveBeenCalled();
      expect(dataService.getAgentChannelWorkspaceTarget).not.toHaveBeenCalled();
      expect(screen.queryByText('not-for-display')).not.toBeInTheDocument();
      expect(
        within(dialog).queryByRole('button', { name: 'com_ui_close' }),
      ).not.toBeInTheDocument();
      await user.click(within(dialog).getByRole('button', { name: 'Close' }));
      expect(screen.getByRole('button', { name: 'com_ui_channels_manage' })).toHaveFocus();
    },
  );

  test.each(['disconnected', 'unconfigured'] as const)(
    'treats a successfully loaded %s installation as unavailable',
    async (state) => {
      rows = [{ ...configured, status: 'disabled' }];
      jest.mocked(dataService.getSlackWorkspace).mockResolvedValue({
        configured: state !== 'unconfigured',
        canManage: true,
        workspace: { ...workspace, status: state === 'disconnected' ? 'disconnected' : 'active' },
      });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'disabled');
      await screen.findByText('com_ui_channels_workspace_unavailable');
      expect(screen.getByRole('dialog')).toHaveTextContent('Engineering');
      expect(
        screen.queryByRole('link', { name: 'com_ui_channels_workspace_open_bot' }),
      ).not.toBeInTheDocument();
      expect(dataService.getAgentChannelWorkspaceRoutes).not.toHaveBeenCalled();
      expect(dataService.getAgentChannelWorkspaceTarget).not.toHaveBeenCalled();
    },
  );

  test.each([401, 403])(
    'distinguishes denied access (%s) from a missing connection',
    async (status) => {
      rows = [{ ...configured, status: 'active' }];
      jest
        .mocked(dataService.getSlackWorkspace)
        .mockRejectedValue({ isAxiosError: true, response: { status } });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'active');
      await screen.findByText('com_ui_channels_workspace_access_denied');
      expect(screen.queryByText('com_ui_channels_workspace_unavailable')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'com_ui_channels_workspace_delete_connection' }),
      ).toBeEnabled();
      expect(dataService.getAgentChannelWorkspaceRoutes).not.toHaveBeenCalled();
      expect(dataService.getAgentChannelWorkspaceTarget).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, 503])(
    'retries a temporary workspace read failure (%s) and restores assignment management',
    async (status) => {
      rows = [{ ...configured, status: 'disabled' }];
      jest
        .mocked(dataService.getSlackWorkspace)
        .mockRejectedValueOnce({ isAxiosError: true, response: status ? { status } : undefined });
      const user = userEvent.setup();
      renderChannels();
      await openConnection(user, 'disabled');
      await screen.findByText('com_ui_channels_workspace_load_error');
      expect(screen.queryByText('com_ui_channels_workspace_unavailable')).not.toBeInTheDocument();
      expect(dataService.getAgentChannelWorkspaceRoutes).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
      await user.click(
        await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
      );
      const assign = await screen.findByRole('button', {
        name: 'com_ui_channels_workspace_assign',
      });
      await waitFor(() => expect(assign).toBeEnabled());
      expect(dataService.getAgentChannelWorkspaceTarget).toHaveBeenCalled();
    },
  );

  test('a failed refresh cannot leave cached assignment controls active', async () => {
    rows = [{ ...configured, status: 'active' }];
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openConnection(user, 'active');
    await user.click(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    );
    await screen.findByRole('button', { name: 'com_ui_channels_workspace_assign' });
    const routeReads = jest.mocked(dataService.getAgentChannelWorkspaceRoutes).mock.calls.length;
    const targetReads = jest.mocked(dataService.getAgentChannelWorkspaceTarget).mock.calls.length;
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockRejectedValue({ isAxiosError: true, response: { status: 404 } });
    await act(async () => {
      await client.invalidateQueries([QueryKeys.slackWorkspaces]);
    });
    await screen.findByText('com_ui_channels_workspace_not_visible');
    expect(screen.getByRole('dialog')).toHaveTextContent('Engineering');
    expect(
      screen.queryByRole('group', { name: 'com_ui_channels_workspace_target' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_channels_workspace_assign' }),
    ).not.toBeInTheDocument();
    /* Someone who lost management of the bot can still stop their own connection. */
    expect(screen.getByRole('button', { name: 'com_ui_channels_disable' })).toBeEnabled();
    expect(dataService.getAgentChannelWorkspaceRoutes).toHaveBeenCalledTimes(routeReads);
    expect(dataService.getAgentChannelWorkspaceTarget).toHaveBeenCalledTimes(targetReads);
    expect(
      screen.getByRole('button', { name: 'com_ui_channels_workspace_delete_connection' }),
    ).toBeEnabled();
  });

  test('can confirm, retry and cancel deletion even when the installation is unavailable', async () => {
    rows = [{ ...configured, status: 'disabled' }];
    jest
      .mocked(dataService.getSlackWorkspace)
      .mockRejectedValue({ isAxiosError: true, response: { status: 404 } });
    jest
      .mocked(dataService.deleteAgentChannel)
      .mockRejectedValueOnce(new Error('private-error'))
      .mockImplementationOnce(async () => {
        rows = [];
      });
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'disabled');
    await screen.findByText('com_ui_channels_workspace_not_visible');
    const remove = screen.getByRole('button', {
      name: 'com_ui_channels_workspace_delete_connection',
    });
    await user.click(remove);
    let confirmation = screen.getByRole('alertdialog', {
      name: 'com_ui_channels_workspace_delete_title',
    });
    expect(dataService.deleteAgentChannel).not.toHaveBeenCalled();
    await user.click(within(confirmation).getByRole('button', { name: /Cancel/i }));
    expect(remove).toHaveFocus();
    await user.click(remove);
    confirmation = screen.getByRole('alertdialog', {
      name: 'com_ui_channels_workspace_delete_title',
    });
    await user.click(
      within(confirmation).getByRole('button', {
        name: 'com_ui_channels_workspace_delete_connection',
      }),
    );
    await failed('com_ui_channels_workspace_route_error');
    expect(confirmation).toBeVisible();
    expect(screen.queryByText('private-error')).not.toBeInTheDocument();
    await user.click(
      within(confirmation).getByRole('button', {
        name: 'com_ui_channels_workspace_delete_connection',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(dataService.deleteAgentChannel).toHaveBeenCalledTimes(2);
  });

  test('revoked bot management hides Add while retaining stop and remove for the owner', async () => {
    rows = [{ ...configured, status: 'active' }];
    jest.mocked(dataService.getSlackWorkspace).mockResolvedValue({
      configured: true,
      canManage: false,
      workspace: { ...workspace, canManageBot: false },
    });
    jest
      .mocked(dataService.getAgentChannelWorkspaceRoutes)
      .mockResolvedValue({ routes: [{ externalChannelId: 'C123', revision: 'route-1' }] });
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'active');
    await screen.findByText('com_ui_channels_bot_access_required');
    expect(
      screen.queryByRole('button', { name: 'com_ui_channels_workspace_add_assignment' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_channels_disable' })).toBeEnabled();
    expect(
      screen.getByRole('button', { name: 'com_ui_channels_workspace_delete_connection' }),
    ).toBeEnabled();
    expect(
      await screen.findByRole('button', { name: 'com_ui_channels_workspace_remove_route' }),
    ).toBeEnabled();
    expect(dataService.getAgentChannelWorkspaceTarget).not.toHaveBeenCalled();
  });
  test('waits for installation metadata before loading assignments', async () => {
    rows = [{ ...configured, status: 'disabled' }];
    let finish!: (value: Awaited<ReturnType<typeof dataService.getSlackWorkspace>>) => void;
    jest.mocked(dataService.getSlackWorkspace).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const user = userEvent.setup();
    renderChannels();
    await openConnection(user, 'disabled');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('status')).toHaveTextContent('com_ui_channels_loading');
    expect(
      within(dialog).queryByText('com_ui_channels_workspace_unavailable'),
    ).not.toBeInTheDocument();
    expect(dataService.getAgentChannelWorkspaceRoutes).not.toHaveBeenCalled();
    expect(dataService.getAgentChannelWorkspaceTarget).not.toHaveBeenCalled();
    await act(async () => finish({ configured: true, canManage: true, workspace }));
    await screen.findByRole('button', { name: 'com_ui_channels_workspace_add_assignment' });
    expect(dataService.getAgentChannelWorkspaceRoutes).toHaveBeenCalled();
  });
  test('shared setup offers a searchable bot picker without manual source controls or automatic selection', async () => {
    const bots = Array.from({ length: 20 }, (_, index) => ({
      ...workspace,
      workspaceId: `workspace-${index}`,
      appId: `A${index}XYZ`,
      appName: 'Same bot',
      teamName: `Team ${index}`,
    }));
    jest
      .mocked(dataService.getSlackWorkspaces)
      .mockResolvedValue({ configured: true, canManage: true, workspaces: bots });
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveFocus();
    expect(
      screen.queryByRole('button', { name: 'com_ui_channels_manual_app' }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('radio', { name: 'com_ui_channel_link_shared' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_channels_workspace_identity')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
    const picker = await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' });
    expect(
      screen.getByText('com_ui_channels_slack_bot', { selector: 'label:not(.sr-only)' }),
    ).toHaveAttribute('for', picker.id);
    await user.click(picker);
    await user.type(screen.getByPlaceholderText('com_ui_channels_slack_bot_search'), 'A19XYZ');
    const option = await screen.findByRole('option', { name: /Same bot.*Team 19.*A19XYZ/ });
    expect(within(option).getByText('Same bot')).toBeInTheDocument();
    expect(within(option).getByText(/Team 19/)).toHaveClass('text-text-secondary');
    await user.click(option);
    expect(picker).toHaveTextContent('Same bot');
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await waitFor(() =>
      expect(dataService.createWorkspaceAgentChannel).toHaveBeenCalledWith(
        'agent-1',
        'workspace-19',
        'everyone',
      ),
    );
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  });

  test('fallback bot labels keep app IDs searchable and closing Add resets selection', async () => {
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await chooseBot(user);
    expect(screen.getByRole('combobox', { name: 'com_ui_channels_slack_bot' })).toHaveTextContent(
      'com_ui_channels_slack_app_fallback',
    );
    await user.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    await openAdd(user);
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
  });

  test('a selected bot disappearing on refresh cannot create a connection', async () => {
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openAdd(user);
    await chooseBot(user);
    jest
      .mocked(dataService.getSlackWorkspaces)
      .mockResolvedValue({ configured: true, canManage: true, workspaces: [] });
    await act(async () => {
      await client.invalidateQueries([QueryKeys.slackWorkspaces]);
    });
    await screen.findByText('com_ui_channels_workspace_connect_first');
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
    expect(dataService.createWorkspaceAgentChannel).not.toHaveBeenCalled();
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  });

  test('workspace loading never falls back to manual credentials', async () => {
    let finish!: (value: Awaited<ReturnType<typeof dataService.getSlackWorkspaces>>) => void;
    jest.mocked(dataService.getSlackWorkspaces).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_channels_loading');
    expect(
      screen.queryByRole('radio', { name: 'com_ui_channel_link_shared' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
    await act(async () => finish({ configured: true, canManage: true, workspaces: [workspace] }));
    await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' });
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  });

  test('workspace read failure blocks creation instead of falling back to manual', async () => {
    const user = userEvent.setup();
    jest.mocked(dataService.getSlackWorkspaces).mockRejectedValue(new Error('private-error'));
    renderChannels();
    await openAdd(user);
    await screen.findByText('com_ui_channels_workspace_load_error');
    expect(
      screen.queryByRole('radio', { name: 'com_ui_channel_link_shared' }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
    expect(screen.queryByText('private-error')).not.toBeInTheDocument();
    jest
      .mocked(dataService.getSlackWorkspaces)
      .mockResolvedValue({ configured: true, canManage: true, workspaces: [workspace] });
    await user.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' });
    expect(
      screen.queryByRole('radio', { name: 'com_ui_channel_link_shared' }),
    ).not.toBeInTheDocument();
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  });
  test('keeps the chosen bot after a failed reload and creates nothing on an unread list', async () => {
    const user = userEvent.setup();
    const { client } = renderChannels();
    await openAdd(user);
    await chooseBot(user);
    jest.mocked(dataService.getSlackWorkspaces).mockRejectedValue(new Error('private-error'));
    await act(async () => {
      await client.invalidateQueries([QueryKeys.slackWorkspaces]);
    });
    expect(screen.getByRole('combobox', { name: 'com_ui_channels_slack_bot' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'com_ui_continue' }));
    await failed();
    expect(screen.queryByText('private-error')).not.toBeInTheDocument();
    expect(dataService.createWorkspaceAgentChannel).not.toHaveBeenCalled();
    expect(dataService.createAgentChannel).not.toHaveBeenCalled();
  });
  test('opening the picker loads the remaining bots while creation waits', async () => {
    let finish!: (value: Awaited<ReturnType<typeof dataService.getSlackWorkspaces>>) => void;
    jest.mocked(dataService.getSlackWorkspaces).mockImplementation(async (cursor) => {
      if (cursor)
        return new Promise((resolve) => {
          finish = resolve;
        });
      return { configured: true, canManage: true, workspaces: [workspace], next: 'page-2' };
    });
    const user = userEvent.setup();
    renderChannels();
    await openAdd(user);
    await chooseBot(user);
    const picker = screen.getByRole('combobox', { name: 'com_ui_channels_slack_bot' });
    await user.click(picker);
    await waitFor(() =>
      expect(jest.mocked(dataService.getSlackWorkspaces)).toHaveBeenCalledWith('page-2'),
    );
    await user.keyboard('{Escape}');
    expect(picker).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeDisabled();
    await act(async () => finish({ configured: true, canManage: true, workspaces: [] }));
    await waitFor(() => expect(picker).toBeEnabled());
    expect(picker).toHaveTextContent('com_ui_channels_slack_app_fallback');
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeEnabled();
  });
  test('retries a failed next page after closing the bot picker and stops at a repeated cursor', async () => {
    const user = userEvent.setup();
    let failed = false;
    const second = { ...workspace, workspaceId: 'other', teamName: 'Design' };
    jest.mocked(dataService.getSlackWorkspaces).mockImplementation(async (cursor) => {
      if (!cursor && failed) throw new Error('Already loaded');
      if (cursor && !failed) {
        failed = true;
        throw new Error('unavailable');
      }
      return {
        configured: true,
        canManage: true,
        workspaces: [cursor ? second : workspace],
        next: 'more',
      };
    });
    renderChannels({ page: true });
    await openAdd(user);
    const picker = await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' });
    const dialog = screen.getByRole('dialog');
    await user.click(picker);
    await within(dialog).findByText('com_ui_channels_workspace_load_error');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
    await user.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument(),
    );
    await openAdd(user);
    await user.click(await screen.findByRole('combobox', { name: 'com_ui_channels_slack_bot' }));
    await user.click(await screen.findByRole('option', { name: /Design/ }));
    expect(screen.getByRole('button', { name: 'com_ui_continue' })).toBeEnabled();
  });
  test('the agent page waits for a usable app and recovers when a later page fails', async () => {
    const user = userEvent.setup();
    const setup = { oauthCallbackUrl: '/callback' };
    const bot = workspace;
    jest
      .mocked(dataService.getSlackWorkspaces)
      .mockResolvedValueOnce({
        configured: true,
        canManage: true,
        workspaces: [{ ...bot, canManageBot: false }],
        next: 'more',
      })
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue({ configured: true, canManage: true, workspaces: [bot] });
    jest
      .mocked(dataService.getDiscordApplications)
      .mockResolvedValueOnce({ applications: [], setup, next: 'more' })
      .mockResolvedValue({ applications: [], setup });
    renderChannels({ discord: true, page: true });
    const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
    expect(screen.queryByText('com_ui_channels_empty')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_discord_manage_channels')).not.toBeInTheDocument();
    expect(screen.queryByText('com_ui_channels_manage_slack')).not.toBeInTheDocument();
    await user.click(retry);
    await screen.findByRole('button', { name: 'com_ui_channels_manage_slack' });
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_add' }));
    const library = await screen.findByRole('dialog');
    expect(within(library).getByRole('button', { name: /com_ui_discord_name/ })).toBeVisible();
    await user.click(within(library).getByRole('button', { name: /com_ui_channels_slack/ }));
    await screen.findByRole('radiogroup', { name: 'com_ui_channels_thread_context' });
  });
  test('a delegated manager can reach settings for a disabled Slack app without Discord access', async () => {
    jest.mocked(dataService.getSlackWorkspaces).mockResolvedValue({
      configured: true,
      canManage: false,
      workspaces: [{ ...workspace, canManageBot: true, status: 'disconnected' }],
    });
    renderChannels({ discord: true, page: true });
    const add = await screen.findByRole('button', { name: 'com_ui_channels_add' });
    await waitFor(() => expect(add).toBeEnabled());
    await userEvent.click(add);
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_channels_slack/ }));
    expect(
      await screen.findByRole('button', { name: 'com_ui_channels_open_slack_settings' }),
    ).toBeVisible();
    expect(dataService.getDiscordApplications).not.toHaveBeenCalled();
  });
  test('offers Discord setup even when Slack fails to load and no app exists yet', async () => {
    jest.mocked(dataService.getSlackWorkspaces).mockRejectedValue(new Error('Unavailable'));
    jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
      applications: [],
      setup: { oauthCallbackUrl: '/callback' },
    });
    renderChannels({ discord: true, page: true });
    await screen.findByText('com_ui_channels_workspace_load_error');
    const add = screen.getByRole('button', { name: 'com_ui_channels_add' });
    await waitFor(() => expect(add).toBeEnabled());
    await userEvent.click(add);
    expect(await screen.findByRole('button', { name: /com_ui_discord_name/ })).toBeVisible();
  });
  test('hides Discord from the channel library when management access is denied', async () => {
    const forbidden = Object.assign(new axios.AxiosError('Forbidden'), {
      response: { status: 403 },
    });
    jest.mocked(dataService.getDiscordApplications).mockRejectedValueOnce(forbidden);
    const user = userEvent.setup();
    renderChannels({ discord: true });
    const add = await screen.findByRole('button', { name: 'com_ui_channels_add' });
    await waitFor(() => expect(add).toBeEnabled());
    await waitFor(() => expect(dataService.getDiscordApplications).toHaveBeenCalledTimes(1));
    await user.click(add);
    const library = await screen.findByRole('dialog', { name: 'com_ui_channels_title' });
    expect(within(library).getByRole('button', { name: /com_ui_channels_slack/ })).toBeVisible();
    expect(
      within(library).queryByRole('button', { name: /com_ui_discord_name/ }),
    ).not.toBeInTheDocument();
  });
  test.each([
    [
      'no app is set up',
      () =>
        jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
          applications: [],
          setup: { oauthCallbackUrl: '/callback' },
        }),
    ],
    [
      'the app list cannot be read',
      () =>
        jest
          .mocked(dataService.getDiscordApplications)
          .mockRejectedValue(new Error('private-error')),
    ],
  ])('offers Discord under Add, with no manage button, when %s', async (_case, answer) => {
    answer();
    const user = userEvent.setup();
    renderChannels({ discord: true });
    const add = await screen.findByRole('button', { name: 'com_ui_channels_add' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const library = await screen.findByRole('dialog', { name: 'com_ui_channels_title' });
    expect(
      await within(library).findByRole(
        'button',
        { name: /com_ui_discord_name/ },
        { timeout: 3000 },
      ),
    ).toBeVisible();
    expect(screen.queryByText('com_ui_discord_manage_channels')).not.toBeInTheDocument();
  });
  test('offers to manage Discord channels only once a list with an app arrives', async () => {
    let finish!: (value: Awaited<ReturnType<typeof dataService.getDiscordApplications>>) => void;
    jest.mocked(dataService.getDiscordApplications).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderChannels({ discord: true });
    await waitFor(() => expect(dataService.getDiscordApplications).toHaveBeenCalled());
    expect(screen.queryByText('com_ui_discord_manage_channels')).not.toBeInTheDocument();
    await act(async () =>
      finish({
        applications: [
          {
            applicationId: '100000000000000001',
            revision: 'revision-1',
            botUserId: '100000000000000002',
            publicKey: 'public-key',
            name: 'Support bot',
          },
        ],
        setup: { oauthCallbackUrl: '/callback' },
      }),
    );
    expect(
      await screen.findByRole('button', { name: 'com_ui_discord_manage_channels' }),
    ).toBeVisible();
  });
  test('unmounts Radix channel dialogs before handing off from Discord setup recovery to Settings', async () => {
    jest.mocked(dataService.getDiscordApplications).mockResolvedValueOnce({
      applications: [],
      setup: { oauthCallbackUrl: '/callback' },
    });
    jest.mocked(dataService.getDiscordGuilds).mockResolvedValue({ guilds: [] });
    jest.mocked(dataService.getDiscordAgentBindings).mockResolvedValue({ bindings: [] });
    const store = createStore();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const user = userEvent.setup();
    render(
      <Provider store={store}>
        <QueryClientProvider client={client}>
          <Channels agentId="agent-1" userId="admin-1" tenantId="tenant-a" discord />
        </QueryClientProvider>
      </Provider>,
    );
    const add = await screen.findByRole('button', { name: 'com_ui_channels_add' });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    const library = await screen.findByRole('dialog', { name: 'com_ui_channels_title' });
    await user.click(await within(library).findByRole('button', { name: /com_ui_discord_name/ }));
    const recovery = await screen.findByRole('button', { name: 'com_ui_discord_take_me_there' });
    await user.click(recovery);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    document.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(false);
    await waitFor(() => expect(store.get(settingsOpenAtom)).toBe(true));
  });
  test('shows workspace and bot names on shared Slack connection rows', async () => {
    jest.mocked(dataService.getSlackWorkspaces).mockResolvedValue({
      configured: true,
      canManage: true,
      workspaces: [
        { ...workspace, workspaceId: 'workspace-1', appName: 'Support Bot', teamName: 'Acme' },
        { ...workspace, workspaceId: 'workspace-2', appName: undefined, teamName: 'Design' },
      ],
    });
    rows = [
      { ...configured, channelId: 'channel-1', workspaceId: 'workspace-1', status: 'active' },
      { ...configured, channelId: 'channel-2', workspaceId: 'workspace-2', status: 'active' },
    ];
    renderChannels();
    const items = await screen.findAllByRole('listitem');
    expect(within(items[0]).getByText('Support Bot')).toBeInTheDocument();
    expect(within(items[0]).getByText('Acme')).toBeInTheDocument();
    expect(within(items[1]).getByText('Design')).toBeInTheDocument();
    expect(within(items[0]).queryByText('com_ui_channels_slack')).not.toBeInTheDocument();
  });
  test('allows deleting a cached owned connection after a channels refetch fails', async () => {
    const user = userEvent.setup();
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([{ ...pending, status: 'active' }])
      .mockRejectedValueOnce(new Error('private-error'));
    const { client } = renderChannels();
    await screen.findByRole('button', { name: 'com_ui_channels_manage' });
    await act(async () => {
      await client.refetchQueries([QueryKeys.agentChannels, 'admin-1', 'tenant-a', 'agent-1']);
    });
    await screen.findByText('com_ui_channels_list_error');
    await openConnection(user, 'active');
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_delete_connection' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'com_ui_delete' }));
    await waitFor(() =>
      expect(dataService.deleteAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1'),
    );
  });
  test('allows deleting a manual connection while the channels query is refetching', async () => {
    const user = userEvent.setup();
    jest
      .mocked(dataService.listAgentChannels)
      .mockResolvedValueOnce([{ ...pending, status: 'active' }]);
    let resolveRefetch!: (value: AgentChannel[]) => void;
    jest.mocked(dataService.listAgentChannels).mockImplementationOnce(
      () =>
        new Promise<AgentChannel[]>((resolve) => {
          resolveRefetch = resolve;
        }),
    );
    const { client } = renderChannels();
    await openConnection(user, 'active');
    void client.refetchQueries([QueryKeys.agentChannels, 'admin-1', 'tenant-a', 'agent-1']);
    await user.click(screen.getByRole('button', { name: 'com_ui_channels_delete_connection' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'com_ui_delete' }));
    await waitFor(() =>
      expect(dataService.deleteAgentChannel).toHaveBeenCalledWith('agent-1', 'channel-1'),
    );
    resolveRefetch([]);
  });
  test('empty Slack workspace state hands off to Settings via Open Slack settings', async () => {
    jest.mocked(dataService.getSlackWorkspaces).mockResolvedValue({
      configured: true,
      canManage: true,
      workspaces: [],
    });
    const store = createStore();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const user = userEvent.setup();
    render(
      <Provider store={store}>
        <QueryClientProvider client={client}>
          <Channels agentId="agent-1" userId="admin-1" tenantId="tenant-a" />
        </QueryClientProvider>
      </Provider>,
    );
    await openAdd(user);
    const handoff = await screen.findByRole('button', {
      name: 'com_ui_channels_open_slack_settings',
    });
    await user.click(handoff);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(store.get(settingsOpenAtom)).toBe(true));
  });
});
