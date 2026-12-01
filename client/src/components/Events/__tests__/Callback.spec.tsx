import React, { StrictMode } from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AdminConnection, EventSetupAccess } from 'librechat-data-provider';
import type { Pending } from '../pending';
import { remember, take } from '../pending';
import Callback from '../Callback';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    bindAgentEventConnection: jest.fn(),
    startAgentEventInstall: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const STATE = 'aaa.bbb.ccc';
const MANAGE: EventSetupAccess = { read: true, manage: true };
const READ: EventSetupAccess = { read: true, manage: false };

const bound = (overrides: Partial<AdminConnection> = {}): AdminConnection => ({
  id: 'conn_1',
  provider: 'github',
  installation: '4400',
  account: { id: 'acct-1', name: 'acme' },
  status: 'active',
  createdBy: 'user-1',
  ...overrides,
});

const refused = (code: string | undefined, status: number) =>
  Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: { status, data: { code, error: 'server text that must not be shown' } },
  });

/** A callback as the page takes it off the address, so the tab's copy exists as it would. */
function arrive(query = `?code=abc123&installation_id=4400&state=${STATE}`): Pending {
  window.history.replaceState(null, '', `/events/connect/github${query}`);
  const pending = take('github');
  if (pending == null) {
    throw new Error('the query was not a callback');
  }
  return pending;
}

const kept = () => window.sessionStorage.getItem('events_connect_pending');

function renderCallback(
  pending: Pending,
  access: EventSetupAccess = MANAGE,
  go = jest.fn(),
  strict = false,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const tree = (
    <QueryClientProvider client={client}>
      <Callback pending={pending} access={access} go={go} />
    </QueryClientProvider>
  );
  render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { go };
}

beforeEach(() => {
  jest.clearAllMocks();
  window.sessionStorage.clear();
});

describe('Callback', () => {
  it('posts the callback and says which account is connected, with the way back', async () => {
    remember('/c/new?agent_id=agent_1');
    service.bindAgentEventConnection.mockResolvedValue(bound());
    renderCallback(arrive());

    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_connect_binding');
    expect(await screen.findByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      installation: '4400',
      state: STATE,
      code: 'abc123',
    });
    expect(screen.getByRole('link', { name: 'com_ui_events_connect_back' })).toHaveAttribute(
      'href',
      '/c/new?agent_id=agent_1',
    );
    // Spent: nothing of it stays in the tab.
    expect(kept()).toBeNull();
  });

  it('posts the one-time code once, even when its effect runs twice', async () => {
    service.bindAgentEventConnection.mockResolvedValue(bound());
    renderCallback(arrive(), MANAGE, jest.fn(), true);

    expect(await screen.findByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(1);
  });

  it('does not post again, and still says what happened, when its view mounts a second time', async () => {
    service.bindAgentEventConnection.mockResolvedValue(bound());
    const pending = arrive();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const tree = (
      <QueryClientProvider client={client}>
        <Callback pending={pending} access={MANAGE} go={jest.fn()} />
      </QueryClientProvider>
    );
    const first = render(tree);
    expect(await screen.findByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    first.unmount();

    render(tree);

    expect(screen.getByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    await waitFor(() => expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(1));
  });

  it('does not post a refused callback again when its view mounts a second time', async () => {
    service.bindAgentEventConnection.mockRejectedValue(refused('CONNECTION_CODE_INVALID', 400));
    const pending = arrive();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const tree = (
      <QueryClientProvider client={client}>
        <Callback pending={pending} access={MANAGE} go={jest.fn()} />
      </QueryClientProvider>
    );
    const first = render(tree);
    expect(
      await screen.findByText('com_ui_events_connect_error_code:com_ui_events_provider_github'),
    ).toBeInTheDocument();
    first.unmount();

    render(tree);

    expect(
      screen.getByText('com_ui_events_connect_error_code:com_ui_events_provider_github'),
    ).toBeInTheDocument();
    // Long enough for a refetch on mount to have gone out.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(1);
  });

  it('says so when the account is connected but held at the provider', async () => {
    service.bindAgentEventConnection.mockResolvedValue(bound({ status: 'suspended' }));
    renderCallback(arrive());

    expect(
      await screen.findByText(
        'com_ui_events_connect_done_suspended:acme,com_ui_events_provider_github',
      ),
    ).toBeInTheDocument();
  });

  it.each([
    ['CONNECTION_STATE_INVALID', 403, 'com_ui_events_connect_error_state'],
    [
      'CONNECTION_CODE_INVALID',
      400,
      'com_ui_events_connect_error_code:com_ui_events_provider_github',
    ],
    [
      'CONNECTION_NOT_ACCESSIBLE',
      403,
      'com_ui_events_connect_error_inaccessible:com_ui_events_provider_github',
    ],
    ['CONNECTION_INSTALLATION_NOT_FOUND', 404, 'com_ui_events_connect_error_installation'],
    ['CONNECTION_TAKEN', 409, 'com_ui_events_connect_error_taken'],
    ['CONNECTION_NOT_CONFIGURED', 409, 'com_ui_events_connect_error_unconfigured'],
    [
      'CONNECTION_APP_REFUSED',
      502,
      'com_ui_events_connect_error_refused:com_ui_events_provider_github',
    ],
    ['CONNECTION_AUDIT_UNAVAILABLE', 500, 'com_ui_events_connect_error_audit'],
    ['CONNECTION_INVALID', 400, 'com_ui_events_connect_error_invalid'],
    ['FORBIDDEN', 403, 'com_ui_events_connect_error_forbidden'],
  ])(
    'says %s in words, offers a new start and no resend of a callback that cannot pass',
    async (code, status, copy) => {
      service.bindAgentEventConnection.mockRejectedValue(refused(code, status));
      renderCallback(arrive());

      expect(await screen.findByText(copy)).toBeInTheDocument();
      expect(screen.queryByText(/server text/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
      expect(screen.getByRole('button', { name: 'com_ui_events_connect_again' })).toBeEnabled();
      expect(kept()).toBeNull();
    },
  );

  it('keeps the callback and offers to send it again while the provider cannot be reached', async () => {
    service.bindAgentEventConnection
      .mockRejectedValueOnce(refused('CONNECTION_GITHUB_UNAVAILABLE', 503))
      .mockResolvedValueOnce(bound());
    renderCallback(arrive());

    expect(
      await screen.findByText(
        'com_ui_events_connect_error_unavailable:com_ui_events_provider_github',
      ),
    ).toBeInTheDocument();
    expect(kept()).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledTimes(2);
    expect(kept()).toBeNull();
  });

  it('offers a resend when the server gave no answer or failed without a code', async () => {
    service.bindAgentEventConnection.mockRejectedValue(new Error('Network Error'));
    renderCallback(arrive());

    expect(await screen.findByText('com_ui_events_error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeEnabled();
    expect(kept()).not.toBeNull();
  });

  it('starts again from a new install link in this tab', async () => {
    service.bindAgentEventConnection.mockRejectedValue(refused('CONNECTION_STATE_INVALID', 403));
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://github.com/apps/example/installations/new?state=s2',
      authorize: 'https://github.com/login/oauth/authorize?client_id=c&state=s2',
    });
    const { go } = renderCallback(arrive());

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_connect_again' }),
    );

    await waitFor(() =>
      expect(go).toHaveBeenCalledWith('https://github.com/apps/example/installations/new?state=s2'),
    );
  });

  it('says a cancelled authorization connected nothing, and posts nothing', async () => {
    renderCallback(arrive(`?error=access_denied&state=${STATE}`));

    expect(
      screen.getByText('com_ui_events_connect_cancelled:com_ui_events_provider_github'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_events_connect_again' })).toBeEnabled();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    await waitFor(() => expect(kept()).toBeNull());
  });

  it('posts nothing for someone who cannot manage events, and drops the callback', async () => {
    renderCallback(arrive(), READ);

    expect(screen.getByText('com_ui_events_connect_error_forbidden')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_events_connect_again' })).toBeNull();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
    await waitFor(() => expect(kept()).toBeNull());
  });

  it('asks which installation when the provider named none, and posts the one typed', async () => {
    service.bindAgentEventConnection.mockResolvedValue(bound({ installation: '5500' }));
    renderCallback(arrive(`?code=abc123&state=${STATE}`));

    const field = screen.getByLabelText('com_ui_events_connect_installation');
    const submit = screen.getByRole('button', { name: 'com_ui_events_connect_submit' });
    expect(submit).toBeDisabled();
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();

    await userEvent.type(field, 'abc');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(submit).toBeDisabled();

    await userEvent.clear(field);
    await userEvent.type(field, '5500');
    await userEvent.click(submit);

    expect(await screen.findByText('com_ui_events_connect_done:acme')).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      installation: '5500',
      state: STATE,
      code: 'abc123',
    });
  });
});

describe('Callback from Linear', () => {
  function fromLinear(query = `?code=lin_code_1&state=${STATE}`): Pending {
    window.history.replaceState(null, '', `/events/connect/linear${query}`);
    const pending = take('linear');
    if (pending == null) {
      throw new Error('the query was not a callback');
    }
    return pending;
  }

  it('posts the code for Linear without asking for an installation, and names the workspace', async () => {
    service.bindAgentEventConnection.mockResolvedValue(
      bound({ provider: 'linear', account: { id: 'ws-1', name: 'Example workspace' } }),
    );
    renderCallback(fromLinear());

    expect(
      await screen.findByText('com_ui_events_connect_done:Example workspace'),
    ).toBeInTheDocument();
    expect(service.bindAgentEventConnection).toHaveBeenCalledWith({
      provider: 'linear',
      state: STATE,
      code: 'lin_code_1',
    });
    expect(screen.queryByLabelText('com_ui_events_connect_installation')).toBeNull();
    expect(kept()).toBeNull();
  });

  it('names Linear when it was cancelled there, and starts again at Linear', async () => {
    service.startAgentEventInstall.mockResolvedValue({
      url: 'https://linear.app/oauth/authorize?state=s2',
      authorize: 'https://linear.app/oauth/authorize?state=s2',
    });
    const { go } = renderCallback(fromLinear(`?error=access_denied&state=${STATE}`));

    expect(
      screen.getByText('com_ui_events_connect_cancelled:com_ui_events_provider_linear'),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_connect_again' }));

    await waitFor(() =>
      expect(go).toHaveBeenCalledWith('https://linear.app/oauth/authorize?state=s2'),
    );
    expect(service.startAgentEventInstall).toHaveBeenCalledWith({ provider: 'linear' });
    expect(service.bindAgentEventConnection).not.toHaveBeenCalled();
  });

  it('names Linear when Linear does not take the code', async () => {
    service.bindAgentEventConnection.mockRejectedValue(refused('CONNECTION_CODE_INVALID', 400));
    renderCallback(fromLinear());

    expect(
      await screen.findByText('com_ui_events_connect_error_code:com_ui_events_provider_linear'),
    ).toBeInTheDocument();
  });
});
