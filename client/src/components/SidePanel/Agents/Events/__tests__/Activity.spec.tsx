import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EventActivity, Subscription } from 'librechat-data-provider';
import { ActivityList } from '../Activity';
import { TestPanel } from '../Test';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useClockFormat: () => true,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptionActivity: jest.fn(),
    testAgentEventSubscription: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;

function renderWith(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const entry = (overrides: Partial<EventActivity> = {}): EventActivity => ({
  id: 'evl_1',
  type: 'github.pull_request_review.submitted',
  receivedAt: '2026-12-01T12:00:00.000Z',
  label: 'acme/widgets#7',
  url: 'https://github.com/acme/widgets/pull/7',
  actor: 'octocat',
  outcome: 'queued',
  mode: 'start',
  run: { status: 'success', conversationId: 'convo_1' },
  ...overrides,
});

afterEach(() => jest.clearAllMocks());

describe('ActivityList', () => {
  it('says it is loading, then lists each event with what it did and a way to its chat', async () => {
    service.getAgentEventSubscriptionActivity.mockResolvedValue({
      activity: [
        entry(),
        entry({ id: 'evl_2', outcome: 'skipped', mode: undefined, run: undefined, reason: 'bot' }),
        entry({
          id: 'evl_3',
          outcome: 'skipped',
          mode: undefined,
          run: undefined,
          reason: 'condition',
          rule: 1,
        }),
        entry({
          id: 'evl_4',
          outcome: 'skipped',
          mode: undefined,
          run: undefined,
          reason: 'newcode',
        }),
      ],
    });
    renderWith(<ActivityList id="sub_1" />);
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_events_activity_loading');
    const rows = await screen.findAllByTestId('event-activity-entry');
    expect(rows).toHaveLength(4);
    expect(rows[0]).toHaveTextContent('com_ui_events_activity_start');
    expect(screen.getByRole('link', { name: 'com_ui_events_activity_open' })).toHaveAttribute(
      'href',
      '/c/convo_1',
    );
    expect(screen.getAllByRole('link', { name: 'acme/widgets#7' })[0]).toHaveAttribute(
      'href',
      'https://github.com/acme/widgets/pull/7',
    );
    expect(rows[1]).toHaveTextContent('com_ui_events_skip_bot');
    expect(rows[2]).toHaveTextContent('com_ui_events_activity_rule:2');
    expect(rows[3]).toHaveTextContent('com_ui_events_activity_reason_unknown:newcode');
    expect(service.getAgentEventSubscriptionActivity).toHaveBeenCalledWith('sub_1', undefined);
  });

  it('says why a run was refused, and leads nowhere for a run that made no chat', async () => {
    service.getAgentEventSubscriptionActivity.mockResolvedValue({
      activity: [
        entry({
          id: 'evl_refused',
          run: { status: 'refused', reason: 'rbac_denied', conversationId: 'convo_never' },
        }),
        entry({ id: 'evl_capped', run: { status: 'skipped_cap', conversationId: 'convo_none' } }),
      ],
    });
    renderWith(<ActivityList id="sub_1" />);
    const rows = await screen.findAllByTestId('event-activity-entry');
    expect(rows[0]).toHaveTextContent('com_ui_events_activity_run_refused');
    expect(rows[0]).toHaveTextContent('com_ui_events_reason_access');
    expect(rows[1]).toHaveTextContent('com_ui_events_activity_run_skipped_cap');
    expect(screen.queryByRole('link', { name: 'com_ui_events_activity_open' })).toBeNull();
  });

  it("says how posting a run's answer back went, beside the run", async () => {
    service.getAgentEventSubscriptionActivity.mockResolvedValue({
      activity: [
        entry({
          id: 'evl_replied',
          run: { status: 'success', conversationId: 'convo_1', reply: { status: 'sent' } },
        }),
        entry({
          id: 'evl_refused_reply',
          run: {
            status: 'success',
            conversationId: 'convo_2',
            reply: { status: 'failed', code: 'reply_forbidden' },
          },
        }),
        entry({
          id: 'evl_stopped',
          run: { status: 'interrupted', reply: { status: 'sent', code: 'stopped' } },
        }),
        entry({ id: 'evl_plain' }),
      ],
    });
    renderWith(<ActivityList id="sub_1" />);
    const replies = await screen.findAllByTestId('event-activity-reply');
    expect(replies.map((reply) => reply.textContent)).toEqual([
      'com_ui_events_reply_sent',
      'com_ui_events_reply_failed_forbidden',
      'com_ui_events_reply_stopped',
    ]);
  });

  it('says nothing has arrived when the subscription has no activity', async () => {
    service.getAgentEventSubscriptionActivity.mockResolvedValue({ activity: [] });
    renderWith(<ActivityList id="sub_1" />);
    expect(await screen.findByText('com_ui_events_activity_empty')).toBeInTheDocument();
  });

  it('announces a failed read and reads again on retry', async () => {
    service.getAgentEventSubscriptionActivity
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce({ activity: [entry()] });
    renderWith(<ActivityList id="sub_1" />);
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_events_activity_error');
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findAllByTestId('event-activity-entry')).toHaveLength(1);
  });

  it('reads the next page from where the last one ended', async () => {
    service.getAgentEventSubscriptionActivity
      .mockResolvedValueOnce({ activity: [entry()], next: '2026-12-01T11:00:00.000Z' })
      .mockResolvedValueOnce({ activity: [entry({ id: 'evl_old' })] });
    renderWith(<ActivityList id="sub_1" />);
    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_events_activity_more' }),
    );
    await waitFor(() => expect(screen.getAllByTestId('event-activity-entry')).toHaveLength(2));
    expect(service.getAgentEventSubscriptionActivity).toHaveBeenLastCalledWith(
      'sub_1',
      '2026-12-01T11:00:00.000Z',
    );
    expect(screen.queryByRole('button', { name: 'com_ui_events_activity_more' })).toBeNull();
  });
});

describe('TestPanel', () => {
  const subscription = {
    id: 'sub_1',
    events: ['github.pull_request_review.submitted', 'github.check_suite.completed'],
    prompt: 'Review {{repo}}.',
  } as unknown as Subscription;

  it('tests the chosen event and shows what it would do, with the instructions it would send', async () => {
    service.testAgentEventSubscription.mockResolvedValue({
      sample: { type: 'github.check_suite.completed', label: 'acme/widgets#1' },
      matched: true,
      actorChecked: false,
      input: 'Review acme/widgets.',
      target: 'new',
    });
    renderWith(<TestPanel subscription={subscription} />);
    await userEvent.click(screen.getByRole('radio', { name: 'com_ui_events_type_checks' }));
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_test_run' }));
    expect(await screen.findByTestId('event-test-result')).toHaveTextContent(
      'com_ui_events_test_matched',
    );
    expect(service.testAgentEventSubscription).toHaveBeenCalledWith('sub_1', {
      type: 'github.check_suite.completed',
    });
    expect(screen.getByTestId('event-test-input')).toHaveTextContent('Review acme/widgets.');
    expect(screen.getByText('com_ui_events_test_target_new')).toBeInTheDocument();
    expect(screen.getByText('com_ui_events_test_actor')).toBeInTheDocument();
  });

  it('says which rule turns the sample away', async () => {
    service.testAgentEventSubscription.mockResolvedValue({
      sample: { type: 'github.pull_request_review.submitted' },
      matched: false,
      reason: 'off',
      actorChecked: true,
      input: 'Review {{repo}}.',
      target: 'new',
    });
    renderWith(<TestPanel subscription={subscription} />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_test_run' }));
    expect(await screen.findByText('com_ui_events_skip_off')).toBeInTheDocument();
    expect(screen.getByText('com_ui_events_test_not_matched')).toBeInTheDocument();
  });

  it('announces a test that could not run', async () => {
    service.testAgentEventSubscription.mockRejectedValue(new Error('down'));
    renderWith(<TestPanel subscription={subscription} />);
    await userEvent.click(screen.getByRole('button', { name: 'com_ui_events_test_run' }));
    expect(await screen.findByText('com_ui_events_test_error')).toBeInTheDocument();
  });
});
