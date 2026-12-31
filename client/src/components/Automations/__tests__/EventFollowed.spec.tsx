import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ListedWatch, Subscription } from 'librechat-data-provider';
import en from '~/locales/en/translation.json';
import EventFollowed from '../EventFollowed';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('~/components/Workspace/Page/GuardedLink', () => ({
  __esModule: true,
  default: jest.requireActual('react-router-dom').Link,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptionWatches: jest.fn(),
    deleteAgentEventWatch: jest.fn(),
    getConversationById: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const watch = (overrides: Partial<ListedWatch> = {}): ListedWatch => ({
  id: 'watch_1',
  user: 'user-1',
  conversationId: 'convo-1',
  agentId: 'agent-1',
  subscription: 'sub_1',
  connection: 'conn_1',
  item: 'github:pr:101#7',
  label: 'acme/widgets#7',
  url: 'https://github.com/acme/widgets/pull/7',
  madeBy: 'agent',
  createdAt: '2026-11-25T12:00:00.000Z',
  expiresAt: '2026-12-09T12:00:00.000Z',
  ...overrides,
});

function open(id = 'sub_1') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <EventFollowed subscription={{ id } as Subscription} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    ...view,
    switchTo: (nextId: string) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <EventFollowed subscription={{ id: nextId } as Subscription} />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
  };
}
const axiosError = (status: number) =>
  Object.assign(new Error('request failed'), { isAxiosError: true, response: { status } });

beforeEach(() => {
  jest.clearAllMocks();
  service.getConversationById.mockReturnValue(new Promise(() => {}));
});

describe('EventFollowed', () => {
  test('tells two follows of one item apart by chat, and shows what each was told', async () => {
    service.getAgentEventSubscriptionWatches.mockResolvedValue({
      watches: [
        watch({ instructions: 'Fix what the review asks for.' }),
        watch({ id: 'watch_2', conversationId: 'convo-2' }),
        watch({ id: 'watch_3', conversationId: 'gone' }),
        watch({ id: 'watch_4', conversationId: 'slow' }),
      ],
    });
    service.getConversationById.mockImplementation(async (id) => {
      if (id === 'slow') return new Promise(() => {});
      if (id === 'gone') throw axiosError(404);
      return { conversationId: id, title: id === 'convo-1' ? 'Release notes' : '' } as never;
    });
    open();
    const rows = await screen.findAllByRole('listitem');
    await waitFor(() => expect(rows[2]).toHaveTextContent('com_ui_events_followed_chat_deleted'));
    expect(rows[0]).toHaveTextContent('com_ui_events_followed_chat:Release notes');
    expect(rows[0]).toHaveTextContent(
      'com_ui_events_followed_instructions:Fix what the review asks for.',
    );
    expect(rows[1]).toHaveTextContent('com_ui_events_followed_chat:com_ui_untitled');
    expect(rows[1]).not.toHaveTextContent('com_ui_events_followed_instructions');
    expect(within(rows[2]).queryByRole('link', { name: /followed_open/ })).toBeNull();
    expect(rows[3]).toHaveTextContent('com_ui_events_followed_chat_loading');
  });

  test('does not call a chat deleted while the event that starts it is still queued', async () => {
    service.getAgentEventSubscriptionWatches.mockResolvedValue({
      watches: [watch({ origin: 'delivery-1', madeBy: undefined })],
    });
    service.getConversationById.mockRejectedValue(axiosError(404));
    open();
    const row = await screen.findByRole('listitem');
    await waitFor(() => expect(row).toHaveTextContent('com_ui_events_followed_chat_unstarted'));
    expect(within(row).queryByRole('link', { name: /followed_open/ })).toBeNull();
  });

  test('shows each item with its chat, its end, and why it is paused', async () => {
    service.getAgentEventSubscriptionWatches.mockResolvedValue({
      watches: [
        watch({ events: ['github.pull_request.closed'] }),
        watch({ id: 'watch_2', conversationId: 'convo-2', label: 'acme/widgets#8' }),
        watch({ id: 'watch_3', label: 'acme/widgets#9', paused: 'access_lost' }),
      ],
    });
    open();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_followed_loading');
    const rows = await screen.findAllByRole('listitem');
    expect(service.getAgentEventSubscriptionWatches).toHaveBeenCalledWith('sub_1');
    expect(within(rows[0]).getByRole('link', { name: 'acme/widgets#7' })).toHaveAttribute(
      'href',
      'https://github.com/acme/widgets/pull/7',
    );
    expect(rows[0]).toHaveTextContent('com_ui_events_type_closed');
    expect(rows[1]).toHaveTextContent(/com_ui_events_followed_until:.*2026/);
    expect(
      within(rows[1]).getByRole('link', { name: 'com_ui_events_followed_open:acme/widgets#8' }),
    ).toHaveAttribute('href', '/c/convo-2');
    expect(rows[2]).toHaveTextContent('com_ui_events_watch_paused_access');
  });

  test('removes one, reads the list again and keeps the focus in the section', async () => {
    service.getAgentEventSubscriptionWatches
      .mockResolvedValueOnce({ watches: [watch()] })
      .mockResolvedValue({ watches: [] });
    service.deleteAgentEventWatch.mockResolvedValue(undefined);
    open();
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_watch_stop:acme/widgets#7' }),
    );
    expect(service.deleteAgentEventWatch).toHaveBeenCalledWith('watch_1');
    expect(await screen.findByText('com_ui_events_followed_none')).toBeInTheDocument();
    expect(screen.getByTestId('event-followed')).toHaveFocus();
  });

  test('says when one could not be removed, but not when it had ended already', async () => {
    service.getAgentEventSubscriptionWatches.mockResolvedValue({ watches: [watch()] });
    service.deleteAgentEventWatch.mockRejectedValueOnce(axiosError(404));
    open();
    const stop = await screen.findByRole('button', { name: /com_ui_events_watch_stop/ });
    await userEvent.click(stop);
    await waitFor(() => expect(stop).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    service.deleteAgentEventWatch.mockRejectedValueOnce(axiosError(500));
    await userEvent.click(stop);
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_watch_stop_error');
  });

  test('offers another try when the list cannot be loaded', async () => {
    service.getAgentEventSubscriptionWatches
      .mockRejectedValueOnce(axiosError(500))
      .mockRejectedValueOnce(axiosError(500))
      .mockResolvedValue({ watches: [watch()] });
    open();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_events_followed_error');
    expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

    const retry = screen.getByRole('button', { name: 'com_ui_retry' });
    await userEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint),
    );
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

    await userEvent.click(retry);
    expect(await screen.findByRole('listitem')).toHaveTextContent('acme/widgets#7');
  });

  test('omits Retry on 403/404 and clears an active error when the subscription changes', async () => {
    for (const status of [403, 404]) {
      service.getAgentEventSubscriptionWatches.mockRejectedValueOnce(axiosError(status));
      const view = open(`sub_${status}`);
      expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_followed_error');
      expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
      view.unmount();
    }

    service.getAgentEventSubscriptionWatches
      .mockRejectedValueOnce(axiosError(500))
      .mockReturnValueOnce(new Promise(() => {}));
    const { switchTo } = open('sub_1');
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_followed_error');

    switchTo('sub_2');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_followed_loading');
  });
});
