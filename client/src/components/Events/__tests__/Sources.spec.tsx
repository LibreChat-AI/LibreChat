import React from 'react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { CONNECTION_NAME_MAX_LENGTH, dataService } from 'librechat-data-provider';
import type { EventSetupAccess, EventSource, EventSources } from 'librechat-data-provider';
import Sources from '../Sources';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('copy-to-clipboard', () => jest.fn(() => true));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSources: jest.fn(),
    getAgentEventConnectionUsage: jest.fn(),
    createAgentEventSource: jest.fn(),
    rotateAgentEventSource: jest.fn(),
    retireAgentEventSource: jest.fn(),
    removeAgentEventSource: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
/** The share dialog stands in as its trigger, saying what it was opened for. */
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({
    children,
    resourceDbId,
    canSharePublic,
  }: {
    children: React.ReactNode;
    resourceDbId: string;
    canSharePublic?: boolean;
  }) => (
    <div
      data-testid="share-dialog"
      data-resource={resourceDbId}
      data-public={String(canSharePublic === true)}
    >
      {children}
    </div>
  ),
}));

const MANAGE: EventSetupAccess = { read: true, manage: true };
const READ: EventSetupAccess = { read: true, manage: false };
const NONE: EventSetupAccess = { read: false, manage: false };
const SECRET = 'whsec_c2VjcmV0LXNob3duLW9uY2Utb25seS0xMjM0NTY=';
const NEXT = 'whsec_bmV4dC1zZWNyZXQtc2hvd24tb25jZS0xMjM0NTY=';

const source = (overrides: Partial<EventSource> = {}): EventSource => ({
  id: 'conn_00000000-0000-4000-8000-000000000001',
  name: 'Billing alerts',
  status: 'active',
  url: 'https://chat.example.com/api/agents/events/in/webhook/conn_00000000-0000-4000-8000-000000000001',
  rotating: false,
  createdBy: 'user-1',
  ...overrides,
});

const listed = (sources: EventSource[] = [source()], extra: Partial<EventSources> = {}) =>
  service.getAgentEventSources.mockResolvedValue({
    sources,
    configured: true,
    limit: 50,
    ...extra,
  });

const refused = (code: string, status = 409) =>
  Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: { status, data: { code, error: 'server text that must not be shown' } },
  });

function renderSources(access: EventSetupAccess = MANAGE) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  render(
    <QueryClientProvider client={client}>
      <Sources access={access} />
    </QueryClientProvider>,
  );
  return { client };
}

/** Whether any mutation the cache still holds carries `text` in its answer. */
const cached = (client: QueryClient, text: string) =>
  client
    .getMutationCache()
    .getAll()
    .some((mutation) => JSON.stringify(mutation.state.data ?? null).includes(text));

const options = async (name: string) =>
  userEvent.click(
    await screen.findByRole('button', { name: `com_ui_events_source_options: ${name}` }),
  );

beforeEach(() => {
  jest.clearAllMocks();
  listed();
  service.getAgentEventConnectionUsage.mockResolvedValue({ subscriptions: 2, watches: 0 });
});

describe('Sources', () => {
  it('names its owner and lets whoever may share it open the share dialog', async () => {
    listed([
      source({ access: { resourceId: 'r9', owner: { id: 'u1', name: 'Dana' }, permissions: 15 } }),
    ]);
    renderSources(READ);
    const row = await screen.findByTestId('event-source');
    expect(row).toHaveTextContent('com_ui_events_connection_owner:Dana');
    const share = within(row).getByTestId('share-dialog');
    expect(share).toHaveAttribute('data-resource', 'r9');
    expect(share).toHaveAttribute('data-public', 'false');
  });

  it('offers no sharing to someone who may only use a source', async () => {
    listed([source({ access: { resourceId: 'r9', permissions: 1 } })]);
    renderSources(READ);
    await screen.findByTestId('event-source');
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });

  it('reads nothing and shows nothing to someone with no events grant', () => {
    renderSources(NONE);
    expect(screen.queryByText('com_ui_events_sources')).not.toBeInTheDocument();
    expect(service.getAgentEventSources).not.toHaveBeenCalled();
  });

  it('says that it is loading', () => {
    service.getAgentEventSources.mockReturnValue(new Promise(() => {}));
    renderSources();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_sources_loading');
  });

  it('shows a failed read with a retry that reads again', async () => {
    service.getAgentEventSources.mockRejectedValueOnce(new Error('down'));
    renderSources();
    expect(await screen.findByText('com_ui_events_sources_error')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('Billing alerts')).toBeInTheDocument();
    expect(service.getAgentEventSources).toHaveBeenCalledTimes(2);
  });

  it('says when there is no source yet', async () => {
    listed([]);
    renderSources();
    expect(await screen.findByText('com_ui_events_sources_empty')).toBeInTheDocument();
  });

  it('lists each source with its address, and no way to change one for a reader', async () => {
    renderSources(READ);
    const row = await screen.findByTestId('event-source');
    expect(within(row).getByText('Billing alerts')).toBeInTheDocument();
    expect(within(row).getByText(source().url)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /com_ui_events_source_options/ }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'com_ui_events_source_add' }),
    ).not.toBeInTheDocument();
  });

  it('adds a source and shows its secret once, then drops it from the page and the cache', async () => {
    service.createAgentEventSource.mockResolvedValue({ source: source(), secret: SECRET });
    const { client } = renderSources();
    const field = await screen.findByLabelText('com_ui_events_source_name');
    await userEvent.type(field, '  Billing alerts ');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_source_add' }));

    await waitFor(() =>
      expect(service.createAgentEventSource).toHaveBeenCalledWith({ name: 'Billing alerts' }),
    );
    const reveal = await screen.findByRole('region', {
      name: 'com_ui_events_source_secret_title:Billing alerts',
    });
    expect(within(reveal).getByText(SECRET)).toBeInTheDocument();
    expect(within(reveal).getByText(source().url)).toBeInTheDocument();
    expect(within(reveal).getByText('com_ui_events_source_secret_once')).toBeInTheDocument();
    expect(field).toHaveValue('');

    await userEvent.click(
      within(reveal).getByRole('button', { name: 'com_ui_events_source_secret_done' }),
    );
    expect(screen.queryByText(SECRET)).not.toBeInTheDocument();
    // A dismissed answer is dropped from the cache on the next tick, not kept for minutes.
    await waitFor(() => expect(cached(client, SECRET)).toBe(false), { timeout: 200 });
  });

  it('copies the secret and says it did', async () => {
    const copy = jest.requireMock('copy-to-clipboard') as jest.Mock;
    service.createAgentEventSource.mockResolvedValue({ source: source(), secret: SECRET });
    renderSources();
    await userEvent.type(await screen.findByLabelText('com_ui_events_source_name'), 'Billing');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_source_add' }));
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_copy: com_ui_events_source_secret' }),
    );
    expect(copy).toHaveBeenCalledWith(SECRET, { format: 'text/plain' });
    expect(screen.getByText('com_ui_copied')).toBeInTheDocument();
  });

  it("shows the server's code for a refused add as words, never its text", async () => {
    service.createAgentEventSource.mockRejectedValue(refused('CONNECTION_SOURCE_LIMIT'));
    renderSources();
    await userEvent.type(await screen.findByLabelText('com_ui_events_source_name'), 'One more');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_source_add' }));
    expect(await screen.findByText('com_ui_events_connect_error_limit')).toBeInTheDocument();
    expect(screen.queryByText(/server text/)).not.toBeInTheDocument();
  });

  it('offers no add once the workspace holds as many sources as it may', async () => {
    listed([source()], { limit: 1 });
    renderSources();
    expect(await screen.findByText('com_ui_events_sources_full:1')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_events_source_name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'com_ui_events_source_add' })).toBeDisabled();
  });

  it('offers an add while the workspace has room', async () => {
    listed([source()], { limit: 2 });
    renderSources();
    const field = await screen.findByLabelText('com_ui_events_source_name');
    expect(field).toBeEnabled();
    await userEvent.type(field, 'Second');
    expect(screen.getByRole('button', { name: 'com_ui_events_source_add' })).toBeEnabled();
  });

  it('offers no add while events are off', async () => {
    listed([], { configured: false, limit: undefined });
    renderSources();
    expect(await screen.findByText('com_ui_events_sources_unconfigured')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_events_source_add' })).toBeDisabled();
  });

  it('asks before adding a new secret, then shows that one once', async () => {
    service.rotateAgentEventSource.mockResolvedValue({
      source: source({ rotating: true }),
      secret: NEXT,
    });
    const { client } = renderSources();
    await options('Billing alerts');
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_source_rotate' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText('com_ui_events_source_rotate_confirm:Billing alerts'),
    ).toBeInTheDocument();
    expect(service.rotateAgentEventSource).not.toHaveBeenCalled();
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_source_rotate' }),
    );
    await waitFor(() => expect(service.rotateAgentEventSource).toHaveBeenCalledWith(source().id));
    expect(await screen.findByText(NEXT)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_source_secret_done' }));
    expect(screen.queryByText(NEXT)).not.toBeInTheDocument();
    await waitFor(() => expect(cached(client, NEXT)).toBe(false), { timeout: 200 });
  });

  it('adds nothing while a new secret is on its way, so that secret is still shown once', async () => {
    let finish: (value: { source: EventSource; secret: string }) => void = () => {};
    service.rotateAgentEventSource.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderSources();
    await options('Billing alerts');
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_source_rotate' }),
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_source_rotate' }),
    );
    await userEvent.type(screen.getByLabelText('com_ui_events_source_name'), 'Second');
    expect(screen.getByRole('button', { name: 'com_ui_events_source_add' })).toBeDisabled();

    finish({ source: source({ rotating: true }), secret: NEXT });
    expect(await screen.findByText(NEXT)).toBeInTheDocument();
    expect(service.createAgentEventSource).not.toHaveBeenCalled();
  });

  it('holds a name to the length the server accepts', async () => {
    renderSources();
    const field = await screen.findByLabelText('com_ui_events_source_name');
    expect(field).toHaveAttribute('maxLength', String(CONNECTION_NAME_MAX_LENGTH));
  });

  it('offers to retire the old secret only while a source holds two, and asks first', async () => {
    listed([source({ rotating: true })]);
    service.retireAgentEventSource.mockResolvedValue(source());
    renderSources();
    await options('Billing alerts');
    expect(
      screen.queryByRole('menuitem', { name: 'com_ui_events_source_rotate' }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_source_retire' }),
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_source_retire' }),
    );
    await waitFor(() => expect(service.retireAgentEventSource).toHaveBeenCalledWith(source().id));
  });

  it('asks before removing a source, saying what stops with it', async () => {
    service.removeAgentEventSource.mockResolvedValue({ id: source().id, removed: true });
    renderSources();
    await options('Billing alerts');
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_remove' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      await within(dialog).findByText('com_ui_events_connection_usage:2,0'),
    ).toBeInTheDocument();
    expect(service.removeAgentEventSource).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_remove' }));
    await waitFor(() => expect(service.removeAgentEventSource).toHaveBeenCalledWith(source().id));
  });
});
