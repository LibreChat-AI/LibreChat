import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  dataService,
  eventFields,
  AGENT_EVENT_TYPES,
  SUBSCRIPTION_SHAPES,
} from 'librechat-data-provider';
import type { ConnectionChoice, Subscription, RunGrantView } from 'librechat-data-provider';
import { draftFrom, ruleFrom, whenFrom } from '../Conditions';
import { fieldLabels, valueLabels } from '../labels';
import Automations from '../../Automations';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useClockFormat: () => true,
  useHasAccess: () => true,
}));
jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: {} }),
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventConnections: jest.fn(),
    createAgentEventSubscription: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    getAgentEventSetupAccess: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const REVIEW = 'github.pull_request_review.submitted';
const CHECKS = 'github.check_suite.completed';

/** A connection on a server that says its subscriptions may hold conditions. */
const host: ConnectionChoice = {
  id: 'conn_1',
  provider: 'github',
  account: 'acme',
  status: 'active',
  shape: SUBSCRIPTION_SHAPES.github,
};

const subscription: Subscription = {
  id: 'sub_1',
  user: 'user-1',
  connection: 'conn_1',
  agentId: 'agent-1',
  events: [REVIEW],
  target: 'new',
  prompt: 'Review the feedback.',
  actors: 'write',
  bots: false,
  enabled: true,
  watch: false,
  revision: 3,
};

async function addEvent() {
  await userEvent.click(await screen.findByTestId('automations-new'));
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'com_ui_events_provider_github' }),
  );
}

function renderEvents() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  return render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <Automations agentId="agent-1" canEvents canCreateEvents canSchedules={false} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

async function edit(stored: Subscription) {
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [stored] });
  service.updateAgentEventSubscription.mockResolvedValue(stored);
  renderEvents();
  await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
  return screen.findByRole('dialog');
}

beforeEach(() => {
  jest.clearAllMocks();
  service.getAgentEventConnections.mockResolvedValue({ connections: [host] });
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [], rules: 20 });
  service.getAgentEventSubscriptionGrant.mockResolvedValue({ state: 'active' } as RunGrantView);
  service.getAgentEventSubscriptionRuns.mockResolvedValue({ runs: [] });
  service.getAgentEventSetupAccess.mockResolvedValue({ read: false, manage: false });
});

describe('the conditions a draft stands for', () => {
  it('is none for no rules, and nothing to save while a rule is incomplete', () => {
    const draft = draftFrom();
    expect(whenFrom(draft, [REVIEW])).toBeNull();
    const blank = {
      ...draft,
      rules: [{ field: 'repo', op: 'is' as const, text: '' }],
    };
    expect(whenFrom(blank, [REVIEW])).toBeUndefined();
    const typed = { ...blank, rules: [{ ...blank.rules[0], text: ' acme/widgets ' }] };
    expect(whenFrom(typed, [REVIEW])).toEqual({
      match: 'all',
      rules: [{ field: 'repo', op: 'is', value: 'acme/widgets' }],
    });
  });

  it('reads a number from its text, and nothing that is not one', () => {
    const rule = { field: 'number' as const, op: 'gt' as const, text: '10' };
    expect(ruleFrom(rule)).toEqual({ field: 'number', op: 'gt', value: 10 });
    expect(ruleFrom({ ...rule, text: 'ten' })).toBeUndefined();
    expect(ruleFrom({ ...rule, text: '' })).toBeUndefined();
  });

  it('holds a rule on a field none of the events carries', () => {
    const draft = draftFrom({
      match: 'all',
      rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }],
    });
    expect(whenFrom(draft, [REVIEW])).toBeUndefined();
    expect(whenFrom(draft, [REVIEW, CHECKS])).toEqual({
      match: 'all',
      rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }],
    });
  });

  it('keeps a stored rule it cannot show, and saves it back after the ones it shows', () => {
    const future = { field: 'payload.future', op: 'is', value: 'x' };
    const draft = draftFrom({
      match: 'any',
      rules: [future, { field: 'labels', op: 'contains', value: 'bug' }],
    } as never);
    expect(draft.kept).toEqual([future]);
    expect(draft.rules).toHaveLength(1);
    expect(whenFrom(draft, [REVIEW])).toEqual({
      match: 'any',
      rules: [{ field: 'labels', op: 'contains', value: 'bug' }, future],
    });
  });
});

describe('the words for the catalog', () => {
  const catalog = AGENT_EVENT_TYPES.flatMap((type) => [...eventFields(type)]);

  it('has words for every field, so none is offered as a bare name', () => {
    for (const { name } of catalog) {
      expect(fieldLabels[name]).toBeDefined();
    }
  });

  it("has words for every value a field from a known set may take, so none is shown in the provider's own spelling", () => {
    const listed = catalog.flatMap((entry) => [...(entry.values ?? [])]);
    expect(listed.length).toBeGreaterThan(0);
    for (const value of listed) {
      expect(valueLabels[value]).toBe(`com_ui_events_value_${value}`);
    }
  });
});

describe('the Conditions section', () => {
  it('adds a condition on a field of the chosen events and saves it with the subscription', async () => {
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    const add = within(dialog).getByRole('button', { name: 'com_ui_events_condition_add' });
    // Nothing to test until an event is chosen.
    expect(add).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(add);
    const save = within(dialog).getByRole('button', { name: 'com_ui_save' });
    expect(within(dialog).getAllByTestId('event-condition')).toHaveLength(1);
    // The new rule has no value yet, so there is nothing to save.
    expect(save).toBeDisabled();
    await userEvent.type(
      within(dialog).getByLabelText('com_ui_events_condition_value 1'),
      'acme/widgets',
    );
    await userEvent.click(save);
    await waitFor(() =>
      expect(service.createAgentEventSubscription).toHaveBeenCalledWith(
        expect.objectContaining({
          events: [REVIEW],
          when: { match: 'all', rules: [{ field: 'repo', op: 'is', value: 'acme/widgets' }] },
        }),
      ),
    );
  });

  it('removes a condition, and sends none when none is left', async () => {
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_condition_add' }),
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'com_ui_events_condition_remove:1' }),
    );
    expect(within(dialog).queryAllByTestId('event-condition')).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(service.createAgentEventSubscription).toHaveBeenCalled());
    expect(service.createAgentEventSubscription.mock.calls[0][0]).not.toHaveProperty('when');
  });

  it('stops adding at the number of rules the deployment allows', async () => {
    const one = {
      ...subscription,
      when: {
        match: 'all' as const,
        rules: [{ field: 'labels' as const, op: 'contains' as const, value: 'x' }],
      },
    };
    service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [one], rules: 1 });
    renderEvents();
    await userEvent.click(await screen.findByRole('button', { name: /com_ui_events_options/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'com_ui_edit' }));
    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByRole('button', { name: 'com_ui_events_condition_add' }),
    ).toBeDisabled();
    expect(within(dialog).getByText('com_ui_events_conditions_limit:1')).toBeInTheDocument();
  });

  it('says when a stored rule tests a field none of the chosen events carries, and holds the save', async () => {
    const dialog = await edit({
      ...subscription,
      when: { match: 'all', rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }] },
    });
    expect(within(dialog).getByRole('alert')).toHaveTextContent(
      'com_ui_events_condition_uncarried',
    );
    expect(within(dialog).getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_checks' }),
    );
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });

  it('keeps stored conditions it cannot show when another field is edited', async () => {
    const future = { field: 'payload.future', op: 'is', value: 'x' };
    const dialog = await edit({
      ...subscription,
      when: { match: 'all', rules: [future] } as never,
    });
    expect(within(dialog).getByTestId('event-conditions-kept')).toHaveTextContent(
      'com_ui_events_conditions_kept:1',
    );
    const prompt = within(dialog).getByLabelText('com_ui_events_prompt');
    await userEvent.clear(prompt);
    await userEvent.type(prompt, 'Other.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(service.updateAgentEventSubscription).toHaveBeenCalled());
    expect(service.updateAgentEventSubscription.mock.calls[0][1]).toEqual({
      prompt: 'Other.',
      expectedRevision: 3,
    });
  });

  it('is not offered by a server that does not say it holds conditions', async () => {
    const { conditions: _conditions, ...older } = SUBSCRIPTION_SHAPES.github;
    service.getAgentEventConnections.mockResolvedValue({
      connections: [{ ...host, shape: older }],
    });
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    renderEvents();
    await addEvent();
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('com_ui_events_conditions')).not.toBeInTheDocument();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: 'com_ui_events_type_review' }),
    );
    await userEvent.type(within(dialog).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(service.createAgentEventSubscription).toHaveBeenCalled());
    expect(service.createAgentEventSubscription.mock.calls[0][0]).not.toHaveProperty('when');
  });
});

describe('the card of a subscription with conditions', () => {
  it('says how many conditions it holds and whether all or any must', async () => {
    const rules = [
      { field: 'labels' as const, op: 'contains' as const, value: 'bug' },
      { field: 'bot', op: 'is' as const, value: false },
    ];
    service.getAgentEventSubscriptions.mockResolvedValue({
      subscriptions: [
        { ...subscription, when: { match: 'all', rules } },
        { ...subscription, id: 'sub_2', when: { match: 'any', rules } },
        { ...subscription, id: 'sub_3' },
      ],
    });
    renderEvents();
    const rows = await screen.findAllByTestId('event-pipeline');
    expect(rows.map((row) => row.querySelector('[data-step="conditions"]')?.textContent)).toEqual([
      'com_ui_events_step_conditions: com_ui_events_conditions_all:2',
      'com_ui_events_step_conditions: com_ui_events_conditions_any:2',
      'com_ui_events_step_conditions: com_ui_events_step_conditions_none',
    ]);
  });
});
