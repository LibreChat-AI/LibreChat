/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { BrowserRouter } from 'react-router-dom';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import DiscordResult from '../DiscordResult';

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: {} }),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useAuthContext: () => ({
    isAuthenticated: true,
    isAuthReady: true,
    user: { id: 'owner', tenantId: 'tenant' },
  }),
}));
jest.mock('~/hooks/AuthContext', () => ({
  AuthContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getDiscordGuilds: jest.fn() },
}));

const APPLICATION_ID = '123456789012345678';
const INSTALLATION_ID = '550e8400-e29b-41d4-a716-446655440000';

function open(query: string) {
  window.history.replaceState(null, '', '/channels/discord/result?' + query);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  const view = render(
    <BrowserRouter>
      <QueryClientProvider client={client}>
        <DiscordResult />
      </QueryClientProvider>
    </BrowserRouter>,
  );
  return { client, ...view };
}

beforeEach(() => {
  jest.clearAllMocks();
});

it('hides the stale verified status after a failed revalidation and recovers on retry', async () => {
  const guild = {
    applicationId: APPLICATION_ID,
    installationId: INSTALLATION_ID,
    revision: '12578f36-c33e-47dd-a63c-d4d10f155c94',
    name: 'Engineering',
    guildId: '456',
    state: 'active' as const,
  };
  jest
    .mocked(dataService.getDiscordGuilds)
    .mockResolvedValueOnce({ guilds: [guild] })
    .mockRejectedValueOnce(new Error('network unavailable'))
    .mockResolvedValueOnce({ guilds: [guild] });

  const { client } = open(
    `result=connected&applicationId=${APPLICATION_ID}&installationId=${INSTALLATION_ID}`,
  );

  expect(
    await screen.findByText('com_ui_discord_install_verified:Engineering'),
  ).toBeInTheDocument();

  await act(async () => {
    await client.refetchQueries();
  });

  expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_discord_guild_error');
  expect(screen.queryByText(/com_ui_discord_install_verified/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

  await waitFor(() => {
    expect(screen.getByText('com_ui_discord_install_verified:Engineering')).toBeInTheDocument();
  });
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('sends a cancelled install to Manage settings and links no removed install page', () => {
  open(
    `applicationId=${APPLICATION_ID}&installationId=${INSTALLATION_ID}&error=discord_authorization_failed`,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_install_incomplete');
  expect(screen.getByRole('link', { name: 'com_ui_discord_manage_settings' })).toHaveAttribute(
    'href',
    '/settings/connections',
  );
  expect(screen.queryByRole('link', { name: 'com_ui_retry' })).not.toBeInTheDocument();
});

it('passes on only a flow ID the server could have made, and renders without a channel', async () => {
  const posted: { flowId?: string }[] = [];
  let refuse = false;
  class Channel {
    constructor() {
      if (refuse) throw new Error('refused by browser policy');
    }

    postMessage(message: { flowId?: string }) {
      posted.push(message);
    }

    close() {}
  }
  const previous = window.BroadcastChannel;
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: Channel });
  const query = `applicationId=${APPLICATION_ID}&error=discord_access_denied&flowId=`;
  const flowId = 'a'.repeat(64);

  open(query + flowId).unmount();
  open(query + 'another-flow').unmount();
  expect(posted.map((message) => message.flowId)).toStrictEqual([flowId, undefined]);

  refuse = true;
  open(query + flowId);
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_discord_install_denied');
  Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: previous });
});
