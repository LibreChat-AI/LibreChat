import { createRef } from 'react';
import { Provider } from 'jotai';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { AdminConnections, TIntegrationList } from 'librechat-data-provider';
import { OAUTH_SETTLED_CHANNEL } from '~/data-provider/PullRequest/signIn';
import { leave } from '~/components/Events/pending';
import Detail from '../Detail';

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSetupConnections: jest.fn(),
    markAgentEventConnection: jest.fn(),
    startAgentEventInstall: jest.fn(),
    getIntegrations: jest.fn(),
    connectIntegration: jest.fn(),
    createAgentEventTokenConnection: jest.fn(),
  },
}));
jest.mock('~/components/Events/pending', () => ({
  ...jest.requireActual('~/components/Events/pending'),
  leave: jest.fn(() => true),
}));
jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

const list = {
  tokens: true,
  connections: [
    {
      id: 'c1',
      provider: 'github',
      kind: 'github_token',
      account: { id: '1', name: 'octocat' },
      status: 'suspended',
      operatorSuspended: true,
    },
  ],
} as unknown as AdminConnections;

const none: TIntegrationList = { providers: [], accounts: [] };
const offered: TIntegrationList = {
  providers: [
    { provider: 'github', host: 'github.com', client: 'oauth_app', features: ['pulls', 'events'] },
  ],
  accounts: [],
};

beforeEach(() => {
  jest.mocked(dataService.getIntegrations).mockResolvedValue(none);
});

describe('Detail', () => {
  it('signs in to GitHub in a popup, lists the account once it lands, and backs events with it', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      tokens: true,
      connections: [],
    } as unknown as AdminConnections);
    jest.mocked(dataService.getIntegrations).mockResolvedValue(offered);
    jest.mocked(dataService.connectIntegration).mockResolvedValue({
      url: 'https://github.test/login/oauth/authorize',
      flowId: 'flow-1',
      expiresInSeconds: 600,
    });
    jest.mocked(dataService.createAgentEventTokenConnection).mockResolvedValue({} as never);
    const popup = { closed: false, close: jest.fn(), opener: {}, location: { href: '' } };
    jest.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider>
          <Detail
            open
            provider="github"
            access={{ read: true, manage: true, use: true }}
            pull={false}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByLabelText('com_ui_integrations_private'));
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_integrations_add_account' }));
    await waitFor(() =>
      expect(popup.location.href).toBe('https://github.test/login/oauth/authorize'),
    );
    expect(dataService.connectIntegration).toHaveBeenCalledWith('github', {
      features: ['pulls', 'events'],
      privateRepos: true,
    });
    expect(popup.opener).toBeNull();

    jest.mocked(dataService.getIntegrations).mockResolvedValue({
      ...offered,
      accounts: [
        {
          id: 'acct-1',
          flowId: 'flow-1',
          provider: 'github',
          account: { id: '1', login: 'octocat' },
          features: { pulls: true, events: true, tools: false },
          defaults: { pulls: true, events: false, tools: false },
          status: 'active',
        },
      ],
    } as unknown as TIntegrationList);
    // The sign-in page, in the popup, announces how the flow settled.
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: OAUTH_SETTLED_CHANNEL,
        newValue: JSON.stringify({ outcome: 'succeeded', flowId: 'flow-1', announcement: 'a1' }),
      }),
    );
    expect(await screen.findByText('@octocat')).toBeInTheDocument();
    expect(screen.getByText('com_ui_integrations_default_pulls')).toBeInTheDocument();
    await waitFor(() =>
      expect(dataService.createAgentEventTokenConnection).toHaveBeenCalledWith({
        integration: 'acct-1',
      }),
    );
  });

  it('lets a manager resume a token account from its own dialog and still paste a token when sign-in is offered', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue(list);
    jest.mocked(dataService.getIntegrations).mockResolvedValue(offered);
    jest.mocked(dataService.markAgentEventConnection).mockResolvedValue({} as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider>
          <Detail
            open
            provider="github"
            access={{ read: true, manage: true, use: true }}
            pull={false}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'octocat' }));
    fireEvent.click(await screen.findByRole('button', { name: 'com_ui_events_connection_resume' }));
    await waitFor(() =>
      expect(dataService.markAgentEventConnection).toHaveBeenCalledWith('c1', { status: 'active' }),
    );
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    fireEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_way_github_token_instead' }),
    );
    expect(await screen.findByLabelText('com_ui_events_token_field')).toBeInTheDocument();
  });

  it('offers the authorize flow for a GitHub app that is already installed', async () => {
    jest.mocked(dataService.getAgentEventSetupConnections).mockResolvedValue({
      connections: [],
      providers: [{ provider: 'github', configured: true }],
    } as unknown as AdminConnections);
    jest.mocked(dataService.startAgentEventInstall).mockResolvedValue({
      url: 'https://github.test/install',
      authorize: 'https://github.test/authorize',
    } as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Provider>
          <Detail
            open
            provider="github"
            access={{ read: true, manage: true, use: true }}
            pull={false}
            onOpenChange={() => {}}
            triggerRef={createRef()}
          />
        </Provider>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'com_ui_integrations_already_installed' }),
    );
    await waitFor(() =>
      expect(leave).toHaveBeenCalledWith('https://github.test/authorize', expect.any(Function)),
    );
  });
});
