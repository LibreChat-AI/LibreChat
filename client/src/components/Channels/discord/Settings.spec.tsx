import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Settings from './Settings';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getDiscordGuilds: jest.fn(),
      getDiscordCommands: jest.fn(),
      registerDiscordCommands: jest.fn(),
      getDiscordApplications: jest.fn(),
      configureDiscordApplication: jest.fn(),
    },
  };
});
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: 'manager', tenantId: 'tenant' } }),
}));
const copiedTexts: string[] = [];
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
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
function page() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Settings />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}
beforeEach(() => {
  copiedTexts.length = 0;
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [app],
    setup: { oauthCallbackUrl: 'https://chat.test/oauth' },
  });
  jest.spyOn(dataService, 'getDiscordGuilds').mockResolvedValue({ guilds: [] });
});
afterEach(() => jest.restoreAllMocks());

it('fences rotation and keeps credentials out of mutation and query records', async () => {
  const save = jest
    .spyOn(dataService, 'configureDiscordApplication')
    .mockResolvedValue({ ...app, revision: 'next' });
  const client = page();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_discord_rotate' }));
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
it('shows a retry on lookup failure without exposing the configuration form', async () => {
  jest.spyOn(dataService, 'getDiscordApplications').mockRejectedValueOnce(new Error('unavailable'));
  page();
  const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
  expect(screen.queryByRole('button', { name: 'com_ui_discord_add_app' })).toBeNull();
  await userEvent.setup().click(retry);
  expect(await screen.findByRole('heading', { name: 'Support' })).toBeInTheDocument();
});

it('refreshes a stale configuration and requires an explicit retry at the new revision', async () => {
  const save = jest
    .spyOn(dataService, 'configureDiscordApplication')
    .mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409 },
    })
    .mockResolvedValue(app);
  jest
    .spyOn(dataService, 'getDiscordApplications')
    .mockResolvedValueOnce({ applications: [app], setup: { oauthCallbackUrl: '/callback' } })
    .mockResolvedValue({
      applications: [{ ...app, revision: 'current' }],
      setup: { oauthCallbackUrl: '/callback' },
    });
  page();
  const user = userEvent.setup();
  for (const token of ['first', 'second']) {
    await user.click(await screen.findByRole('button', { name: 'com_ui_discord_rotate' }));
    await user.type(screen.getByLabelText('com_ui_discord_bot_token'), token);
    await user.click(screen.getByRole('button', { name: 'com_ui_save' }));
    if (token === 'first') await screen.findByText('com_ui_discord_review_current');
  }
  await waitFor(() =>
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ expectedRevision: 'current', botToken: 'second' }),
    ),
  );
});

it('refreshes the application revision before retrying registration', async () => {
  jest.spyOn(dataService, 'getDiscordCommands').mockResolvedValue({ state: 'missing' });
  const write = jest
    .spyOn(dataService, 'registerDiscordCommands')
    .mockRejectedValueOnce({ isAxiosError: true, response: { status: 409 } })
    .mockResolvedValue({ state: 'registered' });
  jest
    .spyOn(dataService, 'getDiscordApplications')
    .mockResolvedValueOnce({ applications: [app], setup: { oauthCallbackUrl: '/callback' } })
    .mockResolvedValue({
      applications: [{ ...app, revision: 'current' }],
      setup: { oauthCallbackUrl: '/callback' },
    });
  page();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'com_ui_discord_commands' }));
  await user.click(await screen.findByRole('button', { name: 'com_ui_discord_register' }));
  await waitFor(() =>
    expect(dataService.getDiscordCommands).toHaveBeenCalledWith(app.applicationId, 'current'),
  );
  await user.click(screen.getByRole('button', { name: 'com_ui_discord_register' }));
  expect(write).toHaveBeenLastCalledWith(app.applicationId, 'current');
});

it('displays and copies the OAuth redirect URL with setup instructions before installation', async () => {
  jest.spyOn(dataService, 'getDiscordApplications').mockResolvedValue({
    applications: [],
    setup: { oauthCallbackUrl: 'https://chat.test/api/channels/discord/oauth/callback' },
  });
  page();
  const field = await screen.findByLabelText('com_ui_discord_oauth_callback');
  expect(field).toHaveValue('https://chat.test/api/channels/discord/oauth/callback');
  expect(field).toHaveAttribute('readonly');
  expect(field).toHaveAccessibleDescription('com_ui_discord_oauth_callback_help');
  await userEvent
    .setup()
    .click(screen.getByRole('button', { name: 'com_ui_discord_copy_callback' }));
  expect(copiedTexts).toEqual(['https://chat.test/api/channels/discord/oauth/callback']);
});
