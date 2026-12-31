import { MemoryRouter } from 'react-router-dom';
import { AxiosError, AxiosHeaders } from 'axios';
import userEvent from '@testing-library/user-event';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { announceInstall } from './settled';
import Settings from './Settings';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getDiscordGuilds: jest.fn(),
      disconnectDiscordGuild: jest.fn(),
      getDiscordCommands: jest.fn(),
      registerDiscordCommands: jest.fn(),
      getDiscordApplications: jest.fn(),
      configureDiscordApplication: jest.fn(),
      connectDiscordGuild: jest.fn(),
      cancelDiscordConnect: jest.fn(),
      removeDiscordApplication: jest.fn(),
    },
  };
});
const mockToast = jest.fn();
jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: mockToast }),
}));
const failureToast = (message: string) => expect.objectContaining({ message, status: 'error' });
jest.mock('~/data-provider', () => ({ useGetStartupConfig: () => ({ data: {} }) }));
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'manager', tenantId: 'tenant' } }),
}));
const copiedTexts: string[] = [];
let mockDiscordEnabled = true;
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? [key, ...Object.values(values)].join(' ') : key,
  useGetAgentsConfig: () => ({
    agentsConfig: {
      channels: { enabled: mockDiscordEnabled, discord: { enabled: mockDiscordEnabled } },
    },
  }),
  useCopyToClipboard:
    ({ text }: { text?: string }) =>
    (setCopied: (copied: boolean) => void) => {
      copiedTexts.push(text ?? '');
      setCopied(true);
    },
}));
const app = {
  applicationId: '123',
  name: 'Support',
  botUserId: '55',
  publicKey: 'key',
  revision: 'old',
};
async function page(open = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Settings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  if (open)
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_discord_manage_apps' }),
    );
  return client;
}
const openApp = async (name = 'Support') =>
  userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_manage_named ' + name }),
  );
const rotate = async () => {
  await openApp();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_manage_credentials' }),
  );
};
beforeEach(() => {
  mockToast.mockClear();
  copiedTexts.length = 0;
  mockDiscordEnabled = true;
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [app],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  jest.spyOn(dataService, 'getDiscordGuilds').mockResolvedValue({ guilds: [] });
});
afterEach(() => jest.restoreAllMocks());

it('opens each dialog on top of the one that opened it and returns focus as each closes', async () => {
  await page(false);
  const manage = await screen.findByRole('button', { name: 'com_ui_discord_manage_apps' });
  await userEvent.click(manage);
  const list = screen.getByRole('dialog', { name: 'com_ui_discord_name' });
  const row = await within(list).findByRole('button', {
    name: 'com_ui_discord_manage_named Support',
  });
  await userEvent.click(row);
  const bot = await screen.findByRole('dialog', { name: 'Support' });
  expect(list).toBeInTheDocument();
  await userEvent.click(
    within(bot).getByRole('button', { name: 'com_ui_discord_manage_credentials' }),
  );
  const front = await screen.findByRole('dialog', {
    name: 'com_ui_discord_named_credentials Support',
  });
  // The dialogs underneath stay open.
  expect(bot).toHaveAttribute('data-state', 'open');
  expect(list).toHaveAttribute('data-state', 'open');
  expect(front).toBeInTheDocument();
  // Escape closes only the dialog in front, and focus returns to the control that opened it.
  await userEvent.keyboard('{Escape}');
  await waitFor(() =>
    expect(
      within(bot).getByRole('button', { name: 'com_ui_discord_manage_credentials' }),
    ).toHaveFocus(),
  );
  await userEvent.click(within(bot).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(row).toHaveFocus());
  await userEvent.click(within(list).getByRole('button', { name: 'com_ui_discord_add_app' }));
  await screen.findByRole('dialog', { name: 'com_ui_discord_add_app' });
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_cancel' }));
  await waitFor(() =>
    expect(within(list).getByRole('button', { name: 'com_ui_discord_add_app' })).toHaveFocus(),
  );
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(manage).toHaveFocus());
});

it.each([true, false])(
  'shows recovery only for the rejected app when setup is %s',
  async (enabled) => {
    mockDiscordEnabled = enabled;
    jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
      applications: [
        { ...app, healthStatus: 'token_invalid' },
        { ...app, applicationId: '456', name: 'Other' },
      ],
      setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
    });
    await page(false);
    expect(await screen.findByText(/^com_ui_discord_inventory_invalid /)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_manage_apps' }));
    const region = await screen.findByRole('listitem', { name: app.name });
    const other = screen.getByRole('listitem', { name: 'Other' });
    expect(
      within(other).queryByRole('img', { name: 'com_ui_discord_app_token_rejected' }),
    ).not.toBeInTheDocument();
    expect(
      within(region).getByRole('img', { name: 'com_ui_discord_app_token_rejected' }),
    ).toHaveAttribute('tabindex', '0');
    await openApp();
    if (enabled) {
      expect(screen.getByText('com_ui_discord_token_invalid')).toBeVisible();
      await userEvent.click(
        screen.getByRole('button', { name: 'com_ui_discord_manage_credentials' }),
      );
      expect(screen.getByLabelText('com_ui_discord_bot_token')).toHaveFocus();
    } else {
      expect(screen.getByText('com_ui_discord_token_invalid_disabled')).toBeVisible();
      expect(
        screen.queryByRole('button', { name: 'com_ui_discord_manage_credentials' }),
      ).not.toBeInTheDocument();
    }
  },
);

it("shows each app's Discord avatar when it has one and its initials otherwise", async () => {
  const icon = 'ab'.repeat(16);
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [
      { ...app, icon },
      { ...app, applicationId: '456', name: 'Other bot' },
    ],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  await page();
  const support = await screen.findByRole('listitem', { name: app.name });
  expect(support.querySelector('img')).toHaveAttribute(
    'src',
    `https://cdn.discordapp.com/app-icons/${app.applicationId}/${icon}.webp?size=64`,
  );
  const other = screen.getByRole('listitem', { name: 'Other bot' });
  expect(other.querySelector('img')).toBeNull();
  expect(within(other).getByText('OB')).toBeInTheDocument();
});

it('fences rotation and keeps credentials out of mutation and query records', async () => {
  const save = jest
    .spyOn(dataService, 'configureDiscordApplication')
    .mockResolvedValue({ ...app, revision: 'next' });
  const client = await page();
  const user = userEvent.setup();
  await rotate();
  await user.type(screen.getByLabelText('com_ui_discord_bot_token'), 'fixture-password');
  await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() =>
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        applicationId: '123',
        botToken: 'fixture-password',
        expectedRevision: 'old',
      }),
    ),
  );
  expect(
    JSON.stringify(
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state),
    ),
  ).not.toContain('fixture-password');
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state),
    ),
  ).not.toContain('fixture-password');
});
it.each(['unchanged', 'rotated', 'removed'] as const)(
  'keeps the draft through an inventory failure, then settles on a %s application',
  async (change) => {
    const client = await page();
    await rotate();
    await userEvent.type(screen.getByLabelText('com_ui_discord_bot_token'), 'draft-value');
    jest.mocked(dataService.getDiscordApplications).mockRejectedValueOnce(new Error('unavailable'));
    await client.invalidateQueries();
    expect(await screen.findByRole('button', { name: 'com_ui_retry' })).toBeVisible();
    expect(screen.getByLabelText('com_ui_discord_bot_token')).toHaveValue('draft-value');
    jest.mocked(dataService.getDiscordApplications).mockResolvedValueOnce({
      applications:
        change === 'removed'
          ? []
          : [{ ...app, revision: change === 'rotated' ? 'newer' : app.revision }],
      setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    if (change === 'unchanged') {
      expect(await screen.findByLabelText('com_ui_discord_bot_token')).toHaveValue('draft-value');
    } else {
      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_review_current')),
      );
      await waitFor(() =>
        expect(screen.queryByLabelText('com_ui_discord_bot_token')).not.toBeInTheDocument(),
      );
    }
    expect(dataService.configureDiscordApplication).not.toHaveBeenCalled();
  },
);

it('closes the visible inventory error with Escape after an edit lookup fails', async () => {
  const client = await page();
  await rotate();
  jest.mocked(dataService.getDiscordApplications).mockRejectedValueOnce(new Error('unavailable'));
  await client.invalidateQueries({ queryKey: [QueryKeys.discordApplications] });
  await screen.findByRole('button', { name: 'com_ui_retry' });
  // The error shows in the dialog in front, so Escape closes that one, not a hidden one behind it.
  await userEvent.keyboard('{Escape}');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'com_ui_discord_manage_credentials' })).toHaveFocus(),
  );
});

it('shows a retry on lookup failure without exposing the configuration form', async () => {
  jest
    .spyOn(dataService, 'getDiscordApplications')
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockRejectedValueOnce(new Error('unavailable'));
  await page();
  const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
  expect(screen.queryByRole('button', { name: 'com_ui_discord_add_app' })).toBeNull();
  await userEvent.setup().click(retry);
  expect(await screen.findByRole('listitem', { name: 'Support' })).toBeInTheDocument();
});

it('refreshes a stale configuration and requires an explicit retry at the new revision', async () => {
  const save = jest
    .spyOn(dataService, 'configureDiscordApplication')
    .mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { ok: false, error: { code: 'changed' } } },
    })
    .mockResolvedValue(app);
  jest
    .spyOn(dataService, 'getDiscordApplications')
    .mockResolvedValueOnce({ applications: [app], setup: { oauthCallbackUrl: '/callback' } })
    .mockResolvedValue({
      applications: [{ ...app, revision: 'current' }],
      setup: { oauthCallbackUrl: '/callback' },
    });
  await page();
  const user = userEvent.setup();
  for (const token of ['first', 'second']) {
    await rotate();
    await user.type(screen.getByLabelText('com_ui_discord_bot_token'), token);
    await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
    if (token === 'first')
      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_review_current')),
      );
  }
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedRevision: 'current', botToken: 'second' }),
    ),
  );
});

it('keeps the form with Code Grant guidance instead of treating a setup failure as a conflict', async () => {
  jest.spyOn(dataService, 'configureDiscordApplication').mockRejectedValue({
    isAxiosError: true,
    response: { status: 409, data: { ok: false, error: { code: 'unsupported_installation' } } },
  });
  await page();
  const user = userEvent.setup();
  await rotate();
  await user.type(screen.getByLabelText('com_ui_discord_bot_token'), 'token');
  await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_code_grant_required')),
  );
  expect(screen.getByLabelText('com_ui_discord_bot_token')).toHaveValue('token');
  expect(mockToast).not.toHaveBeenCalledWith(failureToast('com_ui_discord_review_current'));
});

it('refreshes the application revision before retrying registration', async () => {
  jest.spyOn(dataService, 'getDiscordCommands').mockResolvedValue({ state: 'missing' });
  let reject!: () => void;
  const write = jest
    .spyOn(dataService, 'registerDiscordCommands')
    .mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = () => fail({ isAxiosError: true, response: { status: 409 } });
        }),
    )
    .mockResolvedValue({ state: 'registered' });
  jest
    .spyOn(dataService, 'getDiscordApplications')
    .mockResolvedValueOnce({ applications: [app], setup: { oauthCallbackUrl: '/callback' } })
    .mockResolvedValue({
      applications: [{ ...app, revision: 'current' }],
      setup: { oauthCallbackUrl: '/callback' },
    });
  await page();
  const user = userEvent.setup();
  await openApp();
  await user.click(await screen.findByRole('button', { name: 'com_ui_discord_restore_commands' }));
  await user.keyboard('{Escape}');
  expect(screen.getByRole('dialog')).toBeVisible();
  expect(screen.getByRole('button', { name: 'com_ui_discord_manage_credentials' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'com_ui_discord_connect_server' })).toBeDisabled();
  reject();
  await waitFor(() =>
    expect(dataService.getDiscordCommands).toHaveBeenCalledWith(app.applicationId, 'current'),
  );
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_register_error')),
  );
  await user.click(await screen.findByRole('button', { name: 'com_ui_discord_restore_commands' }));
  await waitFor(() => expect(write).toHaveBeenLastCalledWith(app.applicationId, 'current'));
});

it('displays and copies the OAuth redirect URL with setup instructions before installation', async () => {
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/api/channels/discord/oauth/callback' },
  });
  await page();
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_discord_add_app' }));
  const field = await screen.findByLabelText('com_ui_discord_oauth_callback');
  expect(field).toHaveValue('https://chat.test/api/channels/discord/oauth/callback');
  expect(field).toHaveAttribute('readonly');
  expect(field).toHaveAccessibleDescription('com_ui_discord_oauth_callback_help');
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'com_ui_discord_copy_callback' }));
  expect(copiedTexts).toEqual(['https://chat.test/api/channels/discord/oauth/callback']);
});

it('drops setup actions from the open bot view when Discord is disabled', async () => {
  jest.spyOn(dataService, 'getDiscordCommands').mockResolvedValue({ state: 'registered' });
  const client = await page();
  await openApp();
  expect(await screen.findByRole('button', { name: 'com_ui_refresh' })).toBeVisible();
  mockDiscordEnabled = false;
  // A changed inventory re-renders the dialog with the new config.
  jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
    applications: [{ ...app, revision: 'new' }],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  await client.invalidateQueries({ queryKey: [QueryKeys.discordApplications] });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'com_ui_refresh' })).toBeNull());
  expect(
    screen.queryByRole('button', { name: 'com_ui_discord_manage_credentials' }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: 'Support' })).toBeVisible();
});

it('keeps stored servers and disconnect accessible while gating setup actions when Discord is disabled', async () => {
  mockDiscordEnabled = false;
  jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
    applications: [{ ...app, applicationId: '456', name: 'Other' }, app],
    setup: { oauthCallbackUrl: '/callback' },
  });
  const disconnect = jest.spyOn(dataService, 'disconnectDiscordGuild').mockResolvedValue({
    installationId: 'inst-1',
    applicationId: '123',
    guildId: '456',
    name: 'Engineering',
    revision: 'rev-2',
    state: 'disconnected',
  });
  const guilds = jest.spyOn(dataService, 'getDiscordGuilds').mockResolvedValueOnce({
    guilds: [
      {
        installationId: 'inst-1',
        applicationId: '123',
        guildId: '456',
        name: 'Engineering',
        revision: 'rev-1',
        state: 'active',
      },
      {
        installationId: 'inst-2',
        applicationId: '123',
        guildId: '789',
        name: 'Archive',
        revision: 'rev-2',
        state: 'disconnected',
      },
    ],
  });
  let finish!: () => void;
  guilds.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ guilds: [] });
      }),
  );
  await page();
  const user = userEvent.setup();
  expect(screen.queryByRole('button', { name: 'com_ui_discord_add_app' })).not.toBeInTheDocument();
  await openApp();
  expect(await screen.findByText('Engineering')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'com_ui_discord_connect_server' }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: 'com_ui_slack_reconnect_named' }),
  ).not.toBeInTheDocument();
  expect(screen.queryByLabelText('com_ui_discord_oauth_callback')).not.toBeInTheDocument();
  await user.click(
    screen.getByRole('button', { name: 'com_ui_discord_disconnect_named Engineering' }),
  );
  expect(
    screen.getByRole('alertdialog', { name: 'com_ui_discord_disconnect_title' }),
  ).toHaveAccessibleDescription(/Engineering.*com_ui_discord_disconnect_explain/);
  await user.click(screen.getByRole('button', { name: 'com_ui_discord_disconnect_server' }));
  await waitFor(() => expect(disconnect).toHaveBeenCalledWith('inst-1', 'rev-1'));
  await waitFor(() => expect(finish).toBeDefined());
  expect(
    screen.getByRole('alertdialog', { name: 'com_ui_discord_disconnect_title' }),
  ).toBeVisible();
  finish();
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: 'Support', level: 2 })).toHaveFocus(),
  );
});

it('rechecks the selected server after a failed refresh before allowing disconnect', async () => {
  const guild = {
    installationId: 'inst',
    applicationId: '123',
    guildId: '456',
    name: 'Engineering',
    revision: 'r1',
    state: 'active' as const,
  };
  const lookup = jest.mocked(dataService.getDiscordGuilds).mockResolvedValue({ guilds: [guild] });
  const client = await page();
  await openApp();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_disconnect_named Engineering' }),
  );
  jest.mocked(dataService.getDiscordApplications).mockRejectedValueOnce(new Error('unavailable'));
  await client.invalidateQueries({ queryKey: [QueryKeys.discordApplications] });
  const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
  await userEvent.click(retry);
  await waitFor(() => expect(screen.getByRole('button', { name: 'com_ui_cancel' })).toHaveFocus());
  lookup.mockRejectedValueOnce(new Error('unavailable'));
  await client.invalidateQueries();
  const confirm = screen.getByRole('alertdialog', {
    name: 'com_ui_discord_disconnect_title',
  });
  const action = within(confirm).getByRole('button', { name: 'com_ui_discord_disconnect_server' });
  /* The dialog keeps what it showed, and the server refuses a revision that has moved. */
  await within(confirm).findByRole('button', { name: 'com_ui_retry' });
  expect(action).toBeEnabled();
  lookup.mockResolvedValueOnce({ guilds: [{ ...guild, revision: 'r2', state: 'disconnected' }] });
  await userEvent.click(within(confirm).getByRole('button', { name: 'com_ui_retry' }));
  expect(await within(confirm).findByText('com_ui_discord_review_current')).toBeVisible();
  expect(action).toBeDisabled();
  expect(dataService.disconnectDiscordGuild).not.toHaveBeenCalled();
});

it('offers no disconnect once a reload says access to the servers is gone', async () => {
  const lookup = jest.mocked(dataService.getDiscordGuilds).mockResolvedValue({
    guilds: [
      {
        installationId: 'inst',
        applicationId: '123',
        guildId: '456',
        name: 'Engineering',
        revision: 'r1',
        state: 'active',
      },
    ],
  });
  const client = await page();
  await openApp();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_disconnect_named Engineering' }),
  );
  const confirm = screen.getByRole('alertdialog', { name: 'com_ui_discord_disconnect_title' });
  const action = within(confirm).getByRole('button', { name: 'com_ui_discord_disconnect_server' });
  expect(action).toBeEnabled();
  lookup.mockRejectedValueOnce(refused(403));
  await client.invalidateQueries({ queryKey: [QueryKeys.discordGuilds] });
  await waitFor(() => expect(action).toBeDisabled());
});

const refused = (status: number) =>
  new AxiosError('refused', undefined, undefined, undefined, {
    status,
    data: {},
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

it('keeps cleanup reachable while disabled when the stored apps cannot be read', async () => {
  mockDiscordEnabled = false;
  const lookup = jest.spyOn(dataService, 'getDiscordApplications').mockRejectedValue(refused(500));
  await page(false);
  expect(await screen.findByText('com_ui_discord_inventory_error')).toBeVisible();
  expect(lookup).toHaveBeenCalledTimes(2);

  let answer: (value: Awaited<ReturnType<typeof dataService.getDiscordApplications>>) => void;
  lookup.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_manage_apps' }));
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
  // The dialog stays while the retry runs, then shows what is stored.
  expect(screen.getByRole('dialog', { name: 'com_ui_discord_name' })).toBeVisible();
  act(() =>
    answer({ applications: [app], setup: { oauthCallbackUrl: 'https://chat.test/oauth' } }),
  );
  expect(await screen.findByRole('listitem', { name: 'Support' })).toBeInTheDocument();
});

it.each([
  ['is refused', 403, 1],
  ['finds nothing stored', undefined, 1],
  ['finds nothing stored on a second try', 500, 2],
])('shows nothing while disabled when the lookup %s', async (_name, status, calls) => {
  mockDiscordEnabled = false;
  const lookup = jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  if (status != null) lookup.mockRejectedValueOnce(refused(status));
  const client = await page(false);
  await waitFor(() => expect(lookup).toHaveBeenCalledTimes(calls));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(screen.queryByText('com_ui_discord_name')).not.toBeInTheDocument();
  expect(screen.queryByRole('button')).not.toBeInTheDocument();
});

it('keeps Discord cleanup reachable when disabled and the first applications page is empty', async () => {
  mockDiscordEnabled = false;
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [],
    next: 'cursor',
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  await page();
  expect(await screen.findByRole('button', { name: 'com_ui_load_more' })).toBeInTheDocument();
});

it("names a bot's missing step on its dot and connects servers from its view", async () => {
  jest.spyOn(dataService, 'getDiscordCommands').mockResolvedValue({ state: 'registered' });
  const lookup = jest.mocked(dataService.getDiscordGuilds).mockResolvedValue({ guilds: [] });
  const client = await page();
  const row = await screen.findByRole('listitem', { name: app.name });
  expect(
    await within(row).findByRole('img', { name: 'com_ui_discord_app_no_servers' }),
  ).toBeVisible();
  lookup.mockResolvedValue({
    guilds: [
      {
        installationId: 'inst',
        applicationId: '123',
        guildId: '456',
        name: 'Engineering',
        revision: 'r1',
        state: 'active',
      },
    ],
  });
  await client.invalidateQueries({ queryKey: [QueryKeys.discordGuilds] });
  // The dot is the row's only status: its name, read on focus and shown in its tooltip.
  expect(await within(row).findByRole('img', { name: 'com_ui_discord_app_ready' })).toBeVisible();
  await openApp();
  const url = 'https://discord.com/oauth2/authorize?client_id=123';
  jest
    .mocked(dataService.connectDiscordGuild)
    .mockResolvedValue({ url, flowId: 'flow', expiresInSeconds: 60 });
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_connect_server' }));
  const dialog = await screen.findByRole('dialog', { name: 'com_ui_discord_connect_server' });
  expect(
    await within(dialog).findByRole('link', { name: 'com_ui_discord_open_in_discord' }),
  ).toHaveAttribute('href', url);
  expect(dataService.connectDiscordGuild).toHaveBeenCalledWith({ applicationId: '123' });
  jest.mocked(dataService.cancelDiscordConnect).mockResolvedValue(undefined);
  await userEvent.keyboard('{Escape}');
  expect(screen.queryByRole('dialog', { name: 'com_ui_discord_connect_server' })).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Support' })).toBeVisible();
  // A link never opened is cancelled on close; one opened in Discord is left to finish there.
  expect(dataService.cancelDiscordConnect).toHaveBeenCalledWith('flow');
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_connect_server' }));
  const again = await screen.findByRole('dialog', { name: 'com_ui_discord_connect_server' });
  const link = await within(again).findByRole('link', { name: 'com_ui_discord_open_in_discord' });
  link.addEventListener('click', (event) => event.preventDefault());
  await userEvent.click(link);
  await userEvent.keyboard('{Escape}');
  expect(dataService.cancelDiscordConnect).toHaveBeenCalledTimes(1);
  // A request still on its way when the dialog closes is cancelled once it answers.
  let answer: (value: { url: string; flowId: string; expiresInSeconds: number }) => void = () =>
    undefined;
  jest.mocked(dataService.connectDiscordGuild).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_connect_server' }));
  await screen.findByRole('dialog', { name: 'com_ui_discord_connect_server' });
  await userEvent.keyboard('{Escape}');
  await act(async () => answer({ url, flowId: 'late', expiresInSeconds: 60 }));
  await waitFor(() => expect(dataService.cancelDiscordConnect).toHaveBeenCalledWith('late'));
  // So is one still on its way when the page goes away with the dialog open.
  jest.mocked(dataService.connectDiscordGuild).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_connect_server' }));
  await screen.findByRole('dialog', { name: 'com_ui_discord_connect_server' });
  cleanup();
  await act(async () => answer({ url, flowId: 'gone', expiresInSeconds: 60 }));
  await waitFor(() => expect(dataService.cancelDiscordConnect).toHaveBeenCalledWith('gone'));
});

it('closes the connect dialog with a toast once the Discord tab it opened has answered', async () => {
  const { BroadcastChannel } = jest.requireActual('node:worker_threads');
  Object.assign(window, { BroadcastChannel });
  jest.mocked(dataService.connectDiscordGuild).mockResolvedValue({
    url: 'https://discord.com/oauth2/authorize?client_id=123',
    flowId: 'flow',
    expiresInSeconds: 60,
  });
  await page();
  await openApp();
  const connect = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_discord_connect_server' }));
    const link = await screen.findByRole('link', { name: 'com_ui_discord_open_in_discord' });
    link.addEventListener('click', (event) => event.preventDefault());
    await userEvent.click(link);
  };
  const gone = () =>
    waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'com_ui_discord_connect_server' })).toBeNull(),
    );

  await connect();
  announceInstall({
    applicationId: '123',
    flowId: 'flow',
    failure: 'com_ui_discord_install_incomplete',
  });
  await gone();
  expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_install_incomplete'));

  await connect();
  /* Another tab connecting the same bot, or an old result page without a flow ID, ends its
     own flow, not this one. */
  announceInstall({ applicationId: '123', failure: 'com_ui_discord_install_disabled' });
  announceInstall({
    applicationId: '123',
    flowId: 'another',
    failure: 'com_ui_discord_install_disabled',
  });
  announceInstall({ applicationId: '123', flowId: 'flow' });
  await gone();
  expect(mockToast).toHaveBeenCalledWith(
    expect.objectContaining({ message: 'com_ui_discord_server_connected', status: 'success' }),
  );
  expect(mockToast).not.toHaveBeenCalledWith(failureToast('com_ui_discord_install_disabled'));

  /* Closing the dialog after opening Discord leaves the flow to finish there. */
  await connect();
  await userEvent.keyboard('{Escape}');
  await gone();
  mockToast.mockClear();
  const reads = jest.mocked(dataService.getDiscordGuilds).mock.calls.length;
  announceInstall({ applicationId: '123', flowId: 'flow' });
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'com_ui_discord_server_connected' }),
    ),
  );
  await waitFor(() =>
    expect(jest.mocked(dataService.getDiscordGuilds).mock.calls.length).toBeGreaterThan(reads),
  );
  Reflect.deleteProperty(window, 'BroadcastChannel');
});

it('removes an app from its own view only after its confirmation', async () => {
  jest.mocked(dataService.removeDiscordApplication).mockResolvedValue({ applicationId: '123' });
  await page();
  await openApp();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_remove_named Support' }),
  );
  expect(dataService.removeDiscordApplication).not.toHaveBeenCalled();
  const confirm = await screen.findByRole('alertdialog', {
    name: 'com_ui_discord_remove_title',
  });
  jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  await userEvent.click(within(confirm).getByRole('button', { name: 'com_ui_discord_remove_app' }));
  expect(dataService.removeDiscordApplication).toHaveBeenCalledWith('123', 'old');
  expect(await screen.findByText('com_ui_discord_empty')).toBeVisible();
  expect(screen.queryByRole('dialog', { name: 'Support' })).toBeNull();
  expect(screen.queryByText('com_ui_discord_review_current')).toBeNull();
});

it('disconnects a server only after its confirmation and says when it failed', async () => {
  const guild = {
    installationId: 'inst',
    applicationId: '123',
    guildId: '456',
    name: 'Engineering',
    revision: 'r1',
    state: 'active' as const,
  };
  jest.mocked(dataService.getDiscordGuilds).mockResolvedValue({
    guilds: [guild, { ...guild, installationId: 'inst2', guildId: '789', name: 'Design' }],
  });
  jest.spyOn(dataService, 'disconnectDiscordGuild').mockRejectedValue(new Error('offline'));
  await page();
  await openApp();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_discord_disconnect_named Engineering' }),
  );
  expect(dataService.disconnectDiscordGuild).not.toHaveBeenCalled();
  const engineering = screen.getByRole('alertdialog', {
    name: 'com_ui_discord_disconnect_title',
  });
  await userEvent.click(
    within(engineering).getByRole('button', { name: 'com_ui_discord_disconnect_server' }),
  );
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(failureToast('com_ui_discord_disconnect_error')),
  );
  // The confirmation stays with its button ready for another try.
  expect(
    within(engineering).getByRole('button', { name: 'com_ui_discord_disconnect_server' }),
  ).toBeEnabled();
});

it.each([
  ['the server lookup fails', 'com_ui_discord_guild_error'],
  ['only servers of a removed app remain', 'Engineering'],
])('keeps adding the first app reachable when %s', async (_, shown) => {
  jest.mocked(dataService.getDiscordApplications).mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  const lookup = jest.mocked(dataService.getDiscordGuilds);
  if (shown === 'Engineering')
    lookup.mockResolvedValue({
      guilds: [
        {
          installationId: 'inst',
          applicationId: 'gone',
          guildId: '456',
          name: 'Engineering',
          revision: 'r1',
          state: 'active',
        },
      ],
    });
  else lookup.mockRejectedValue(new Error('unavailable'));
  await page();
  expect(await screen.findByText(shown)).toBeVisible();
  expect(screen.getByRole('button', { name: 'com_ui_discord_add_app' })).toBeEnabled();
});

it("loads a bot's later servers from its own view", async () => {
  const guild = {
    installationId: 'inst',
    applicationId: '123',
    guildId: '456',
    name: 'Engineering',
    revision: 'r1',
    state: 'active' as const,
  };
  jest
    .mocked(dataService.getDiscordGuilds)
    .mockResolvedValueOnce({ guilds: [guild], next: 'cursor' })
    .mockResolvedValueOnce({ guilds: [{ ...guild, installationId: 'inst2', name: 'Design' }] });
  await page();
  await openApp();
  await userEvent.click(await screen.findByRole('button', { name: 'com_ui_load_more' }));
  expect(await screen.findByRole('listitem', { name: 'Design' })).toBeVisible();
});

it('keeps Refresh disabled for a second after a fast answer and ignores clicks meanwhile', async () => {
  const check = jest
    .spyOn(dataService, 'getDiscordCommands')
    .mockResolvedValue({ state: 'registered' });
  await page();
  await openApp();
  const refresh = await screen.findByRole('button', { name: 'com_ui_refresh' });
  await waitFor(() => expect(refresh).toBeEnabled());
  const before = check.mock.calls.length;
  jest.useFakeTimers();
  try {
    fireEvent.click(refresh);
    await act(async () => {
      await Promise.resolve();
    });
    expect(check).toHaveBeenCalledTimes(before + 1);
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(refresh);
    await act(async () => {
      jest.advanceTimersByTime(900);
    });
    expect(refresh).toBeDisabled();
    fireEvent.click(refresh);
    await act(async () => {
      jest.advanceTimersByTime(100);
    });
    expect(refresh).toBeEnabled();
    expect(check).toHaveBeenCalledTimes(before + 1);
  } finally {
    jest.useRealTimers();
  }
});

it('keeps the slash commands error on screen while a Retry is pending', async () => {
  let answer: (value: { state: 'registered' }) => void = () => undefined;
  const check = jest
    .spyOn(dataService, 'getDiscordCommands')
    .mockRejectedValue(new Error('unavailable'));
  await page();
  await openApp();
  const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
  expect(screen.getByText('com_ui_discord_commands_error')).toBeVisible();
  await waitFor(() => expect(retry).toBeEnabled());
  const before = check.mock.calls.length;
  check.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await userEvent.click(retry);
  await waitFor(() => expect(check).toHaveBeenCalledTimes(before + 1));
  expect(screen.getByText('com_ui_discord_commands_error')).toBeVisible();
  expect(retry).toHaveAttribute('aria-busy', 'true');
  await act(async () => answer({ state: 'registered' }));
  await waitFor(() =>
    expect(screen.queryByText('com_ui_discord_commands_error')).not.toBeInTheDocument(),
  );
});

it.each([
  [403, 'forbidden', 'com_ui_discord_install_forbidden', false],
  [404, 'not_configured', 'com_ui_discord_install_disabled', false],
  [409, 'provider_refused', 'com_ui_discord_token_invalid', true],
  [503, 'unavailable', 'com_ui_discord_commands_error', true],
] as const)(
  'explains %s (%s) on slash commands check and toggles Retry appropriately',
  async (status, code, expectedKey, hasRetry) => {
    jest.spyOn(dataService, 'getDiscordCommands').mockRejectedValue(
      Object.assign(new AxiosError(code), {
        response: { status, data: { ok: false, error: { code } } },
      }),
    );
    await page();
    await openApp();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(expectedKey);
    const retry = within(alert).queryByRole('button', { name: 'com_ui_retry' });
    if (hasRetry) expect(retry).toBeInTheDocument();
    else expect(retry).toBeNull();
  },
);

it('shows saved credentials as set without sending them until one is replaced', async () => {
  const save = jest.spyOn(dataService, 'configureDiscordApplication').mockResolvedValue(app);
  await page();
  const user = userEvent.setup();
  await rotate();
  const token = screen.getByLabelText('com_ui_discord_bot_token');
  expect(token).toHaveValue('');
  expect(token).toHaveAccessibleDescription('com_ui_discord_credential_saved');
  const [reveal] = screen.getAllByRole('button', { name: 'Show secret' });
  expect(reveal).toBeDisabled();
  expect(screen.getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
  await user.type(token, 'new-token');
  expect(token).toHaveValue('new-token');
  expect(token).not.toHaveAccessibleDescription('com_ui_discord_credential_saved');
  expect(reveal).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  expect(save.mock.calls[0][0]).toEqual(
    expect.objectContaining({ botToken: 'new-token', clientSecret: undefined }),
  );
});
