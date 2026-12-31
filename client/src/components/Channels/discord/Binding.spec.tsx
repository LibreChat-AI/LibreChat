import { AxiosError } from 'axios';
import userEvent from '@testing-library/user-event';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import en from '~/locales/en/translation.json';
import Binding from './Binding';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getDiscordGuilds: jest.fn(),
      getDiscordBinding: jest.fn(),
      assignDiscordBinding: jest.fn(),
      removeDiscordBinding: jest.fn(),
      getDiscordAgentBindings: jest.fn(),
    },
  };
});
const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
const failureToast = (message: string) => expect.objectContaining({ message, status: 'error' });
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string>) =>
    values ? `${key}:${Object.values(values).join('/')}` : key,
  useDebounce: jest.requireActual('~/hooks/Input/useDebounce').default,
}));

const guild = {
  installationId: '842da913-f922-481c-b836-05d602562ccd',
  applicationId: '123',
  guildId: '456',
  revision: '12578f36-c33e-47dd-a63c-d4d10f155c94',
  name: 'Engineering',
  state: 'active' as const,
};

function renderBinding(openSettings = jest.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  render(
    <QueryClientProvider client={client}>
      <Binding agentId="agent-1" principal="principal" portal={null} openSettings={openSettings} />
    </QueryClientProvider>,
  );
  return { client, openSettings };
}

beforeEach(() => {
  mockToast.mockClear();
  jest.spyOn(dataService, 'getDiscordGuilds').mockResolvedValue({ guilds: [guild] });
  jest.spyOn(dataService, 'getDiscordAgentBindings').mockResolvedValue({ bindings: [] });
  jest.spyOn(dataService, 'getDiscordBinding').mockResolvedValue({
    assignedToThisAgent: false,
    occupied: false,
    inspection: {
      canAssign: true,
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
    },
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('shows loading, empty bindings, and server recovery action when no active server exists', async () => {
  let resolveGuilds!: (value: { guilds: [] }) => void;
  jest.spyOn(dataService, 'getDiscordGuilds').mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveGuilds = resolve;
      }),
  );
  const { openSettings } = renderBinding();
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_loading');
  resolveGuilds({ guilds: [] });
  expect(await screen.findByText('com_ui_discord_existing_empty')).toBeInTheDocument();
  await userEvent
    .setup()
    .click(await screen.findByRole('button', { name: 'com_ui_discord_take_me_there' }));
  expect(openSettings).toHaveBeenCalledTimes(1);
});

it('surfaces lookup errors and retries both bindings and guild lookups', async () => {
  jest
    .spyOn(dataService, 'getDiscordAgentBindings')
    .mockRejectedValueOnce(new Error('down'))
    .mockResolvedValue({ bindings: [] });
  jest
    .spyOn(dataService, 'getDiscordGuilds')
    .mockRejectedValueOnce(new Error('down'))
    .mockResolvedValue({ guilds: [guild] });
  renderBinding();
  const retries = await screen.findAllByRole('button', { name: 'com_ui_retry' });
  expect(retries).toHaveLength(2);
  const user = userEvent.setup();
  await user.click(retries[0]);
  await user.click(retries[1]);
  expect(await screen.findByText('com_ui_discord_existing_empty')).toBeInTheDocument();
});

it('debounces destination inspection, disables assignment on edits, and assigns the settled channel', async () => {
  jest.useFakeTimers();
  const assign = jest
    .spyOn(dataService, 'assignDiscordBinding')
    .mockResolvedValue({ revision: 'rev-1' });
  renderBinding();
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  await user.click(await screen.findByRole('combobox', { name: 'com_ui_discord_server' }));
  await user.click(await screen.findByRole('option', { name: 'Engineering (123)' }));
  const input = screen.getByLabelText('com_ui_discord_channel_link');
  await user.type(input, 'https://discord.com/channels/999/789');
  expect(screen.getByText('com_ui_discord_invalid_channel')).toBeInTheDocument();
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  expect(dataService.getDiscordBinding).not.toHaveBeenCalled();
  const action = screen.getByRole('button', { name: 'com_ui_discord_assign' });
  expect(action).toBeDisabled();

  await user.clear(input);
  await user.type(input, 'https://discord.com/channels/456/789');
  await act(async () => {
    jest.advanceTimersByTime(249);
  });
  expect(dataService.getDiscordBinding).not.toHaveBeenCalled();
  expect(action).toBeDisabled();

  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  await waitFor(() =>
    expect(dataService.getDiscordBinding).toHaveBeenCalledWith(
      'agent-1',
      { installationId: guild.installationId, externalChannelId: '789' },
      true,
    ),
  );
  await waitFor(() => expect(action).toBeEnabled());

  // Changing a previously inspected destination disables assignment immediately while debouncing.
  await user.type(input, '0');
  expect(action).toBeDisabled();
  await act(async () => {
    jest.advanceTimersByTime(249);
  });
  expect(dataService.getDiscordBinding).toHaveBeenCalledTimes(1);
  expect(action).toBeDisabled();

  await act(async () => {
    jest.advanceTimersByTime(1);
  });
  await waitFor(() =>
    expect(dataService.getDiscordBinding).toHaveBeenCalledWith(
      'agent-1',
      { installationId: guild.installationId, externalChannelId: '7890' },
      true,
    ),
  );
  await waitFor(() => expect(action).toBeEnabled());
  await user.click(action);
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith('agent-1', {
      installationId: guild.installationId,
      externalChannelId: '7890',
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
      expectedRevision: undefined,
    }),
  );
});

it('lists managed bindings and requires confirmation before removing an existing binding', async () => {
  jest.useFakeTimers();
  jest.spyOn(dataService, 'getDiscordAgentBindings').mockResolvedValue({
    bindings: [
      {
        installationId: guild.installationId,
        applicationId: guild.applicationId,
        externalChannelId: '789',
        guildId: guild.guildId,
        serverName: guild.name,
        channelName: 'support',
        revision: 'bound-rev',
      },
    ],
  });
  jest.spyOn(dataService, 'getDiscordBinding').mockResolvedValue({
    assignedToThisAgent: true,
    occupied: true,
    revision: 'bound-rev',
    inspection: {
      canAssign: false,
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
    },
  });
  const remove = jest
    .spyOn(dataService, 'removeDiscordBinding')
    .mockResolvedValue({ revision: 'removed-rev' });
  renderBinding();
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  await user.click(
    await screen.findByRole('button', {
      name: 'com_ui_discord_destination_names:Engineering/support',
    }),
  );
  await act(async () => {
    jest.advanceTimersByTime(250);
  });
  const removeButton = await screen.findByRole('button', { name: 'com_ui_discord_unbind' });
  await waitFor(() => expect(removeButton).toBeEnabled());
  await user.click(removeButton);
  expect(remove).not.toHaveBeenCalled();
  const confirm = screen.getByRole('alertdialog', { name: 'com_ui_discord_unbind_title' });
  expect(confirm).toHaveAccessibleDescription(
    /com_ui_discord_destination_names:Engineering\/support/,
  );
  await user.click(within(confirm).getByRole('button', { name: 'com_ui_discord_unbind' }));
  await waitFor(() =>
    expect(remove).toHaveBeenCalledWith('agent-1', {
      installationId: guild.installationId,
      externalChannelId: '789',
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
      expectedRevision: 'bound-rev',
    }),
  );
});

it('shows the refreshed inspection after a rejected assignment and keeps the draft and says nothing on a guild refetch error', async () => {
  const { client } = renderBinding();
  const user = userEvent.setup();
  const input = await screen.findByLabelText('com_ui_discord_channel_link');
  await user.type(input, '789');
  const action = screen.getByRole('button', { name: 'com_ui_discord_assign' });
  await waitFor(() => expect(action).toBeEnabled());
  jest.spyOn(dataService, 'assignDiscordBinding').mockRejectedValueOnce(new Error('changed'));
  jest.spyOn(dataService, 'getDiscordBinding').mockResolvedValue({
    assignedToThisAgent: false,
    occupied: true,
    revision: 'new-revision',
    inspection: {
      canAssign: true,
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
    },
  });
  await user.click(action);
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_changed')),
  );
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_discord_occupied');

  expect(screen.getByRole('button', { name: 'com_ui_discord_replace_assignment' })).toBeEnabled();
  jest.spyOn(dataService, 'getDiscordGuilds').mockRejectedValueOnce(new Error('unavailable'));
  await act(async () => {
    await client.invalidateQueries([QueryKeys.discordGuilds]);
  });
  expect(screen.queryByText('com_ui_discord_guild_error')).not.toBeInTheDocument();
  expect(input).toHaveValue('789');
  expect(screen.getByRole('status')).toHaveTextContent('com_ui_discord_occupied');
  expect(screen.getByRole('button', { name: 'com_ui_discord_replace_assignment' })).toBeEnabled();
});

it('says why a write was refused instead of reporting a change', async () => {
  renderBinding();
  const user = userEvent.setup();
  await user.type(await screen.findByLabelText('com_ui_discord_channel_link'), '789');
  const action = screen.getByRole('button', { name: 'com_ui_discord_assign' });
  await waitFor(() => expect(action).toBeEnabled());
  const refused = Object.assign(new AxiosError('refused'), {
    response: { status: 403, data: { error: { code: 'outgoing_share_required' } } },
  });
  jest.spyOn(dataService, 'assignDiscordBinding').mockRejectedValueOnce(refused);
  await user.click(action);
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_share_required')),
  );
  expect(mockToast).not.toHaveBeenCalledWith(failureToast('com_ui_discord_changed'));
});

it('keeps loaded bindings on later-page error, hints refresh on failed retry, and omits Retry on 403', async () => {
  const firstRow = {
    installationId: guild.installationId,
    applicationId: guild.applicationId,
    guildId: guild.guildId,
    serverName: 'Engineering',
    externalChannelId: '100',
    channelName: 'general',
    revision: 'r1',
  };
  const secondRow = {
    installationId: guild.installationId,
    applicationId: guild.applicationId,
    guildId: guild.guildId,
    serverName: 'Engineering',
    externalChannelId: '200',
    channelName: 'alerts',
    revision: 'r2',
  };
  jest
    .spyOn(dataService, 'getDiscordAgentBindings')
    .mockResolvedValueOnce({ bindings: [firstRow], next: 'page-2' })
    .mockRejectedValueOnce(new Error('page 2 failed'))
    .mockRejectedValueOnce(new Error('page 2 failed again'))
    .mockResolvedValueOnce({ bindings: [secondRow] });
  const user = userEvent.setup();
  renderBinding();

  expect(
    await screen.findByText('com_ui_discord_destination_names:Engineering/general'),
  ).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'com_ui_load_more' }));

  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('com_ui_discord_bindings_error');
  expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);
  expect(
    screen.getByText('com_ui_discord_destination_names:Engineering/general'),
  ).toBeInTheDocument();

  const retry = screen.getByRole('button', { name: 'com_ui_retry' });
  await user.click(retry);
  await waitFor(() =>
    expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint),
  );
  await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

  await user.click(retry);
  expect(
    await screen.findByText('com_ui_discord_destination_names:Engineering/alerts'),
  ).toBeInTheDocument();
  expect(
    screen.getByText('com_ui_discord_destination_names:Engineering/general'),
  ).toBeInTheDocument();

  jest
    .spyOn(dataService, 'getDiscordAgentBindings')
    .mockRejectedValueOnce(
      Object.assign(new AxiosError('forbidden'), { response: { status: 403 } }),
    );
  renderBinding();
  const alerts = await screen.findAllByRole('alert');
  const forbidden = alerts[alerts.length - 1];
  expect(forbidden).toHaveTextContent('com_ui_discord_bindings_error');
  expect(within(forbidden).queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
});

it('clears a channel inspection error immediately when the channel input changes', async () => {
  jest
    .spyOn(dataService, 'getDiscordBinding')
    .mockRejectedValueOnce(new Error('inspect failed'))
    .mockReturnValueOnce(new Promise(() => {}));
  renderBinding();
  const user = userEvent.setup();
  const input = await screen.findByLabelText('com_ui_discord_channel_link');
  await user.type(input, '789');

  expect(await screen.findByText('com_ui_discord_inspect_failed')).toBeInTheDocument();

  await user.clear(input);
  await user.type(input, '790');
  await waitFor(() =>
    expect(screen.queryByText('com_ui_discord_inspect_failed')).not.toBeInTheDocument(),
  );
});

it.each([
  [403, 'forbidden', 'com_ui_discord_install_forbidden', false],
  [404, 'not_configured', 'com_ui_discord_install_disabled', false],
  [409, 'provider_refused', 'com_ui_discord_access_needed', true],
  [503, 'unavailable', 'com_ui_discord_inspect_failed', true],
] as const)(
  'explains %s (%s) on channel inspection and toggles Retry appropriately',
  async (status, code, expectedKey, hasRetry) => {
    jest.spyOn(dataService, 'getDiscordBinding').mockRejectedValueOnce(
      Object.assign(new AxiosError(code), {
        response: { status, data: { ok: false, error: { code } } },
      }),
    );
    renderBinding();
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('com_ui_discord_channel_link'), '789');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(expectedKey);
    const retry = within(alert).queryByRole('button', { name: 'com_ui_retry' });
    if (hasRetry) expect(retry).toBeInTheDocument();
    else expect(retry).toBeNull();
  },
);
