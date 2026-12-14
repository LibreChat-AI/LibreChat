import React from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Tokens, { Hooks } from '../Tokens';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    createAgentEventTokenConnection: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const TOKEN = 'github_pat_typed_once';

function renderTokens() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <QueryClientProvider client={client}>
      <Tokens />
    </QueryClientProvider>,
  );
  return { client };
}

/** Whether any mutation the cache still holds carries `text` in what it sent. */
const held = (client: QueryClient, text: string) =>
  client
    .getMutationCache()
    .getAll()
    .some((mutation) => JSON.stringify(mutation.state.variables ?? null).includes(text));

beforeEach(() => jest.clearAllMocks());

describe('adding a GitHub token connection', () => {
  it('sends the token once, clears it, and says which account it connected', async () => {
    service.createAgentEventTokenConnection.mockResolvedValue({
      id: 'conn_00000000-0000-4000-8000-000000000001',
      provider: 'github',
      kind: 'github_token',
      installation: 'conn_00000000-0000-4000-8000-000000000001',
      account: { id: '42', name: 'octocat' },
      status: 'active',
      createdBy: 'user-1',
      hooks: [],
    });
    const { client } = renderTokens();
    const field = screen.getByLabelText('com_ui_events_token_field');
    expect(field).toHaveAttribute('type', 'password');
    expect(screen.getByRole('button', { name: 'com_ui_events_token_add' })).toBeDisabled();
    await userEvent.type(field, TOKEN);
    await userEvent.type(screen.getByLabelText('com_ui_events_token_name'), 'Mine');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_token_add' }));
    await screen.findByText('com_ui_events_token_added:octocat');
    expect(service.createAgentEventTokenConnection).toHaveBeenCalledWith({
      token: TOKEN,
      name: 'Mine',
    });
    expect(field).toHaveValue('');
    await waitFor(() => expect(held(client, TOKEN)).toBe(false));
  });

  it('shows a refusal by its code alone, never the server text', async () => {
    service.createAgentEventTokenConnection.mockRejectedValue(
      Object.assign(new Error('refused'), {
        isAxiosError: true,
        response: {
          status: 400,
          data: { code: 'CONNECTION_TOKEN_INVALID', error: 'server text that must not be shown' },
        },
      }),
    );
    renderTokens();
    await userEvent.type(screen.getByLabelText('com_ui_events_token_field'), TOKEN);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_token_add' }));
    await screen.findByText('com_ui_events_connect_error_token');
    expect(screen.queryByText(/server text/)).toBeNull();
  });
});

describe("a token connection's webhooks", () => {
  it('says where each is and how it stands, and what to do when there is none', () => {
    const { rerender } = render(
      <Hooks
        hooks={[
          { target: 'octo/widgets', events: ['check_suite'], status: 'active' },
          { target: 'acme', events: ['check_suite'], status: 'pending' },
          { target: 'octo/locked', events: ['check_suite'], status: 'failed', error: 'forbidden' },
        ]}
      />,
    );
    expect(screen.getByText('com_ui_events_hook_active:octo/widgets')).toBeInTheDocument();
    expect(screen.getByText('com_ui_events_hook_pending:acme')).toBeInTheDocument();
    expect(
      screen.getByText('com_ui_events_hook_failed:octo/locked,com_ui_events_hook_error_forbidden'),
    ).toBeInTheDocument();
    rerender(<Hooks hooks={[]} />);
    expect(screen.getByText('com_ui_events_hooks_none')).toBeInTheDocument();
  });

  it('says what the token needs where GitHub named it', () => {
    render(
      <Hooks
        hooks={[
          {
            target: 'octo/widgets',
            events: ['check_suite'],
            status: 'failed',
            error: 'forbidden',
            need: 'repository_hooks',
          },
        ]}
      />,
    );
    expect(
      screen.getByText(
        'com_ui_events_hook_failed_need:octo/widgets,com_ui_events_need_repository_hooks',
      ),
    ).toBeInTheDocument();
  });
});
