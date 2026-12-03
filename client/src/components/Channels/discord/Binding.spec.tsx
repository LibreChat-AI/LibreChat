import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string | number, string>) =>
    values ? `${key}:${Object.values(values).join('/')}` : key,
  useDebounce: (value: string) => value,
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

afterEach(() => jest.restoreAllMocks());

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

it('rejects a mismatched guild link without inspecting and inspects + assigns a matching channel', async () => {
  const assign = jest
    .spyOn(dataService, 'assignDiscordBinding')
    .mockResolvedValue({ revision: 'rev-1' });
  renderBinding();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('combobox', { name: 'com_ui_discord_server' }));
  await user.click(await screen.findByRole('option', { name: 'Engineering (123)' }));
  const input = screen.getByLabelText('com_ui_discord_channel_link');
  await user.type(input, 'https://discord.com/channels/999/789');
  expect(screen.getByText('com_ui_discord_invalid_channel')).toBeInTheDocument();
  expect(dataService.getDiscordBinding).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'com_ui_discord_assign' })).toBeDisabled();

  await user.clear(input);
  await user.type(input, 'https://discord.com/channels/456/789');
  await waitFor(() =>
    expect(dataService.getDiscordBinding).toHaveBeenCalledWith(
      'agent-1',
      { installationId: guild.installationId, externalChannelId: '789' },
      true,
    ),
  );
  const action = screen.getByRole('button', { name: 'com_ui_discord_assign' });
  await waitFor(() => expect(action).toBeEnabled());
  await user.click(action);
  await waitFor(() =>
    expect(assign).toHaveBeenCalledWith('agent-1', {
      installationId: guild.installationId,
      externalChannelId: '789',
      applicationRevision: 'app-rev',
      installationRevision: guild.revision,
      expectedRevision: undefined,
    }),
  );
});

it('lists managed bindings and requires confirmation before removing an existing binding', async () => {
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
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', {
      name: 'com_ui_discord_destination_names:Engineering/support',
    }),
  );
  const removeButton = await screen.findByRole('button', { name: 'com_ui_discord_unbind' });
  await waitFor(() => expect(removeButton).toBeEnabled());
  await user.click(removeButton);
  expect(remove).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'com_ui_confirm' }));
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
