import React from 'react';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { DeadLetter, DeadLetterPage, EventSetupAccess } from 'librechat-data-provider';
import en from '~/locales/en/translation.json';
import Letters from '../Letters';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventDeadLetters: jest.fn(),
    requeueAgentEventDeadLetter: jest.fn(),
    dismissAgentEventDeadLetter: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const MANAGE: EventSetupAccess = { read: true, manage: true };
const READ: EventSetupAccess = { read: true, manage: false };
const NONE: EventSetupAccess = { read: false, manage: false };

const letter = (overrides: Partial<DeadLetter> = {}): DeadLetter => ({
  id: '507f1f77bcf86cd799439011',
  key: 'github_abc',
  userId: 'user-1',
  source: 'subscription',
  event: 'github.pull_request_review.submitted',
  agentId: 'agent_1',
  attempts: 4,
  requeues: 0,
  code: 'RUN_FAILED',
  requeueable: true,
  dismissable: true,
  createdAt: '2026-11-30T08:00:00.000Z',
  diedAt: '2026-11-30T09:00:00.000Z',
  ...overrides,
});

const page = (letters: DeadLetter[], total = letters.length, offset = 0): DeadLetterPage => ({
  letters,
  total,
  limit: 10,
  offset,
});

const refused = (code: string, status = 409) =>
  Object.assign(new Error('refused'), {
    isAxiosError: true,
    response: { status, data: { code, error: 'server text that must not be shown' } },
  });

function renderLetters(access: EventSetupAccess = MANAGE, hour12 = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Letters access={access} hour12={hour12} />
    </QueryClientProvider>,
  );
  return { ...view, client };
}

const openMenu = async () =>
  userEvent.click(await screen.findByRole('button', { name: /^com_ui_events_dead_options: / }));

beforeEach(() => {
  jest.clearAllMocks();
  service.getAgentEventDeadLetters.mockResolvedValue(page([letter()]));
});

describe('Letters', () => {
  it('reads nothing and shows nothing to someone with no events grant', () => {
    const { container } = renderLetters(NONE);
    expect(container).toBeEmptyDOMElement();
    expect(service.getAgentEventDeadLetters).not.toHaveBeenCalled();
  });

  it('shows that it is loading', () => {
    service.getAgentEventDeadLetters.mockReturnValue(new Promise(() => undefined));
    renderLetters();
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_dead_loading');
  });

  it('shows a failed read with a retry that reads again', async () => {
    service.getAgentEventDeadLetters.mockRejectedValueOnce(new Error('down'));
    renderLetters();

    expect(await screen.findByText('com_ui_events_dead_error')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByTestId('event-dead-letter')).toBeInTheDocument();
  });

  it('says when nothing has failed for good', async () => {
    service.getAgentEventDeadLetters.mockResolvedValue(page([]));
    renderLetters();
    expect(await screen.findByText('com_ui_events_dead_empty')).toBeInTheDocument();
  });

  it('shows what failed, the reason code, the attempts and when, and asks for one page', async () => {
    renderLetters();

    const row = await screen.findByTestId('event-dead-letter');
    expect(row).toHaveTextContent('RUN_FAILED');
    expect(row).toHaveTextContent('com_ui_events_dead_attempts:4');
    expect(row).toHaveTextContent('agent_1');
    expect(
      within(row).getByText(/ago|now|second|minute|hour|day|week|month|year|Nov/i),
    ).toBeInTheDocument();
    expect(row.querySelector('time')).toHaveAttribute('datetime', '2026-11-30T09:00:00.000Z');
    expect(service.getAgentEventDeadLetters).toHaveBeenCalledWith({ limit: 10, offset: 0 });
  });

  it('names an event it has no words for by its type, and one with none as unknown', async () => {
    service.getAgentEventDeadLetters.mockResolvedValue(
      page([
        letter({ id: 'a'.repeat(24), event: 'linear.issue.created' }),
        letter({ id: 'b'.repeat(24), event: undefined, source: undefined }),
      ]),
    );
    renderLetters();

    const rows = await screen.findAllByTestId('event-dead-letter');
    expect(rows[0]).toHaveTextContent('linear.issue.created');
    expect(rows[1]).toHaveTextContent('com_ui_events_dead_unknown');
  });

  it('gives someone who may only read the list, and no way to act on it', async () => {
    renderLetters(READ);
    await screen.findByTestId('event-dead-letter');
    expect(screen.queryByRole('button', { name: /com_ui_events_dead_options/ })).toBeNull();
  });

  it('asks before running a delivery again, then says it was queued and reads the list again', async () => {
    service.requeueAgentEventDeadLetter.mockResolvedValue({
      id: '507f1f77bcf86cd799439011',
      requeued: true,
    });
    renderLetters();

    await openMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_dead_requeue' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('com_ui_events_dead_requeue_confirm')).toBeInTheDocument();
    expect(service.requeueAgentEventDeadLetter).not.toHaveBeenCalled();

    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_dead_requeue' }),
    );

    await waitFor(() =>
      expect(service.requeueAgentEventDeadLetter).toHaveBeenCalledWith('507f1f77bcf86cd799439011'),
    );
    expect(await screen.findByText('com_ui_events_dead_requeued')).toBeInTheDocument();
    await waitFor(() => expect(service.getAgentEventDeadLetters).toHaveBeenCalledTimes(2));
  });

  it('asks before dismissing, and dismisses nothing when the question is cancelled', async () => {
    service.dismissAgentEventDeadLetter.mockResolvedValue({
      id: '507f1f77bcf86cd799439011',
      dismissed: true,
    });
    renderLetters();

    await openMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_dead_dismiss' }),
    );
    let dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('com_ui_events_dead_dismiss_confirm')).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(service.dismissAgentEventDeadLetter).not.toHaveBeenCalled();

    // The menu the question was asked from is still open, as the app's dialog items leave it.
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_dead_dismiss' }),
    );
    dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_dead_dismiss' }),
    );

    await waitFor(() =>
      expect(service.dismissAgentEventDeadLetter).toHaveBeenCalledWith('507f1f77bcf86cd799439011'),
    );
    expect(await screen.findByText('com_ui_events_dead_dismissed')).toBeInTheDocument();
  });

  it('offers only what the server says a delivery allows', async () => {
    service.getAgentEventDeadLetters.mockResolvedValue(
      page([letter({ requeueable: false, dismissable: true })]),
    );
    renderLetters();

    await openMenu();
    expect(
      await screen.findByRole('menuitem', { name: 'com_ui_events_dead_dismiss' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: 'com_ui_events_dead_requeue' })).toBeNull();
  });

  it('offers no menu for a delivery nothing can be done with', async () => {
    service.getAgentEventDeadLetters.mockResolvedValue(
      page([letter({ requeueable: false, dismissable: false })]),
    );
    renderLetters();
    await screen.findByTestId('event-dead-letter');
    expect(screen.queryByRole('button', { name: /com_ui_events_dead_options/ })).toBeNull();
  });

  it.each([
    ['DEAD_LETTER_NOT_REQUEUEABLE', 'com_ui_events_dead_error_requeue'],
    ['DEAD_LETTER_NOT_FOUND', 'com_ui_events_dead_error_missing'],
    ['DEAD_LETTER_UNAVAILABLE', 'com_ui_events_dead_error_unavailable'],
    ['DEAD_LETTER_AUDIT_UNAVAILABLE', 'com_ui_events_dead_error_audit'],
    ['FORBIDDEN', 'com_ui_events_connect_error_forbidden'],
  ])('says %s in words, never the server text', async (code, copy) => {
    service.requeueAgentEventDeadLetter.mockRejectedValue(refused(code));
    renderLetters();

    await openMenu();
    await userEvent.click(
      await screen.findByRole('menuitem', { name: 'com_ui_events_dead_requeue' }),
    );
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_dead_requeue' }),
    );

    expect(await screen.findByText(copy)).toBeInTheDocument();
    expect(screen.queryByText(/server text/)).toBeNull();
    expect(screen.queryByText('com_ui_events_dead_requeued')).toBeNull();
  });

  it('pages through more than one page, and says which rows are shown', async () => {
    const first = Array.from({ length: 10 }, (_, index) =>
      letter({ id: String(index).padStart(24, '0') }),
    );
    service.getAgentEventDeadLetters.mockImplementation(async (params) =>
      params?.offset === 10
        ? page([letter({ id: 'c'.repeat(24), code: 'SECOND_PAGE' })], 11, 10)
        : page(first, 11, 0),
    );
    renderLetters();

    expect(await screen.findByText('com_ui_events_dead_range:1,10,11')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'com_ui_prev' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_next' }));

    expect(await screen.findByText('SECOND_PAGE')).toBeInTheDocument();
    expect(screen.getByText('com_ui_events_dead_range:11,11,11')).toBeInTheDocument();
    expect(service.getAgentEventDeadLetters).toHaveBeenLastCalledWith({ limit: 10, offset: 10 });
    expect(screen.getByRole('button', { name: 'com_ui_next' })).toBeDisabled();
  });

  it('steps back to the last page with rows when another reader empties the one shown', async () => {
    const first = Array.from({ length: 10 }, (_, index) =>
      letter({ id: String(index).padStart(24, '0') }),
    );
    let total = 11;
    service.getAgentEventDeadLetters.mockImplementation(async (params) => {
      if (params?.offset === 10) {
        return total > 10
          ? page([letter({ id: 'c'.repeat(24), code: 'SECOND_PAGE' })], total, 10)
          : page([], total, 10);
      }
      return page(first, total, 0);
    });
    const { client } = renderLetters();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_next' }));
    expect(await screen.findByText('SECOND_PAGE')).toBeInTheDocument();

    // Someone else dismisses a delivery; the next read of this page comes back past the end.
    total = 10;
    await client.invalidateQueries();

    await waitFor(() =>
      expect(service.getAgentEventDeadLetters).toHaveBeenLastCalledWith({ limit: 10, offset: 0 }),
    );
    expect(await screen.findAllByTestId('event-dead-letter')).toHaveLength(10);
  });

  it('keeps a move forward while the page it opens is still being read again', async () => {
    const first = Array.from({ length: 10 }, (_, index) =>
      letter({ id: String(index).padStart(24, '0') }),
    );
    let total = 11;
    let release: () => void = () => {};
    let hold = false;
    service.getAgentEventDeadLetters.mockImplementation(async (params) => {
      if (params?.offset === 10) {
        if (hold) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return total > 10
          ? page([letter({ id: 'c'.repeat(24), code: 'SECOND_PAGE' })], total, 10)
          : page([], total, 10);
      }
      return page(first, total, 0);
    });
    const { client } = renderLetters();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_next' }));
    expect(await screen.findByText('SECOND_PAGE')).toBeInTheDocument();

    // The second page empties under the reader, who is sent back to the first.
    total = 10;
    await client.invalidateQueries();
    await waitFor(() =>
      expect(service.getAgentEventDeadLetters).toHaveBeenLastCalledWith({ limit: 10, offset: 0 }),
    );

    // The queue grows again; the first page's next read says so.
    total = 11;
    await client.invalidateQueries();
    expect(await screen.findByText('com_ui_events_dead_range:1,10,11')).toBeInTheDocument();

    // Forward again: the cached second page still says 10 while its new read is pending.
    hold = true;
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_next' }));
    await waitFor(() =>
      expect(service.getAgentEventDeadLetters).toHaveBeenLastCalledWith({ limit: 10, offset: 10 }),
    );
    release();
    expect(await screen.findByText('SECOND_PAGE')).toBeInTheDocument();
    expect(service.getAgentEventDeadLetters).toHaveBeenLastCalledWith({ limit: 10, offset: 10 });
  });

  it('formats when a delivery was given up on with the clock the host passes in', async () => {
    const shown = async (hour12: boolean) => {
      const { unmount } = renderLetters(MANAGE, hour12);
      const row = await screen.findByTestId('event-dead-letter');
      const title = row.querySelector('time')?.getAttribute('title') ?? '';
      unmount();
      return title;
    };
    const twelve = await shown(true);
    const twentyFour = await shown(false);
    expect(twelve).toMatch(/AM|PM/);
    expect(twentyFour).not.toMatch(/AM|PM/);
  });

  it('shows no paging for a single page', async () => {
    renderLetters();
    await screen.findByTestId('event-dead-letter');
    expect(screen.queryByRole('button', { name: 'com_ui_next' })).toBeNull();
  });

  it('supports keyboard-only Retry with refresh hint, recovery, and omits Retry on 404', async () => {
    const user = userEvent.setup();
    service.getAgentEventDeadLetters
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('still down'))
      .mockResolvedValueOnce(page([letter()]));
    const first = renderLetters();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_events_dead_error');
    expect(alert).not.toHaveTextContent(en.com_ui_retry_refresh_hint);

    const retry = screen.getByRole('button', { name: 'com_ui_retry' });
    retry.focus();
    expect(retry).toHaveFocus();
    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(en.com_ui_retry_refresh_hint),
    );
    expect(retry).toHaveFocus();
    await waitFor(() => expect(retry).toHaveAttribute('aria-busy', 'false'), { timeout: 2500 });

    await user.keyboard('{Enter}');
    expect(await screen.findByTestId('event-dead-letter')).toBeInTheDocument();
    first.unmount();

    service.getAgentEventDeadLetters.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 404 },
    });
    renderLetters();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_dead_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).toBeNull();
  });

  it('clears a page-2 error immediately when returning to page 1', async () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      letter({ id: String(index).padStart(24, '0') }),
    );
    service.getAgentEventDeadLetters.mockImplementation(async (params) => {
      if (params?.offset === 10) {
        throw new Error('page 2 unavailable');
      }
      return page(rows, 15, 0);
    });
    renderLetters();
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_next' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_dead_error');

    await userEvent.click(screen.getByRole('button', { name: 'com_ui_prev' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await screen.findAllByTestId('event-dead-letter')).toHaveLength(10);
  });
});
