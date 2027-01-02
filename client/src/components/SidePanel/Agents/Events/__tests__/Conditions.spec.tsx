import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { createStore, Provider as JotaiProvider } from 'jotai';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  AGENT_EVENT_TYPES,
  QueryKeys,
  SUBSCRIPTION_SHAPES,
  dataService,
  eventFields,
} from 'librechat-data-provider';
import type { ConnectionChoice, RunGrantView, Subscription } from 'librechat-data-provider';
import EventPanelEditor from '~/components/Automations/EventPanelEditor';
import { draftFrom, ruleFrom, whenFrom } from '../Conditions';
import { fieldLabels, valueLabels } from '../labels';

jest.mock('~/Providers', () => ({
  useLiveAnnouncer: () => ({
    announcePolite: jest.fn(),
    announceAssertive: jest.fn(),
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
  useAuthContext: () => ({ isAuthenticated: true }),
  useClockFormat: () => true,
  useHasAccess: () => true,
}));

jest.mock('~/hooks/Roles', () => ({
  useProjectsAccess: () => ({ canUse: false, canCreate: false, loaded: true }),
}));

jest.mock('~/hooks/Agents/useAgentsMap', () => ({
  __esModule: true,
  default: () => ({ 'agent-1': { name: 'PR Reviewer' } }),
}));

jest.mock('~/data-provider', () => ({
  ...jest.requireActual('~/data-provider'),
  useGetStartupConfig: () => ({ data: { agentEventsEnabled: true } }),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getAgentEventSubscriptions: jest.fn(),
    getAgentEventConnections: jest.fn(),
    createAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionOffer: jest.fn(),
    updateAgentEventSubscription: jest.fn(),
    getAgentEventSubscriptionGrant: jest.fn(),
    getAgentEventSubscriptionRuns: jest.fn(),
    getAgentEventSetupAccess: jest.fn(),
  },
}));

const service = dataService as jest.Mocked<typeof dataService>;
const REVIEW = 'github.pull_request_review.submitted';
const CHECKS = 'github.check_suite.completed';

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

function renderEditor({
  stored,
  connections = [host],
  ruleLimit = 20,
}: {
  stored?: Subscription;
  connections?: ConnectionChoice[];
  ruleLimit?: number;
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  client.setQueryData([QueryKeys.agentEventSubscriptions, 'agent-1'], {
    subscriptions: stored ? [stored] : [],
    rules: ruleLimit,
  });
  const store = createStore();
  render(
    <JotaiProvider store={store}>
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <EventPanelEditor
            subscription={stored}
            initialProvider={stored ? undefined : 'github'}
            agentId="agent-1"
            connections={connections}
            placeholders={false}
            ruleLimit={ruleLimit}
            onBack={jest.fn()}
            onDeleted={jest.fn()}
          />
        </QueryClientProvider>
      </MemoryRouter>
    </JotaiProvider>,
  );
  return screen.getByTestId('automations-event-panel-editor');
}

async function openConditions(editor: HTMLElement) {
  const toggle = within(editor).getByRole('button', { name: /com_ui_events_conditions/ });
  if (toggle.getAttribute('aria-expanded') !== 'true') {
    await userEvent.click(toggle);
  }
}

async function pickEvent(label: string) {
  await userEvent.click(screen.getByRole('combobox', { name: 'com_ui_events_listen' }));
  await userEvent.click(await screen.findByRole('option', { name: label }));
  await userEvent.keyboard('{Escape}');
}

beforeEach(() => {
  jest.clearAllMocks();
  service.getAgentEventConnections.mockResolvedValue({ connections: [host] });
  service.getAgentEventSubscriptions.mockResolvedValue({ subscriptions: [], rules: 20 });
  service.getAgentEventSubscriptionGrant.mockResolvedValue({
    state: 'active',
    targets: [],
    tools: { offered: [], allowed: [] },
  } as Partial<RunGrantView> as RunGrantView);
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

describe('the Conditions section in EventPanelEditor', () => {
  it('adds a condition on a field of the chosen events and saves it with the subscription', async () => {
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    const editor = renderEditor();
    await openConditions(editor);
    const add = within(editor).getByRole('button', { name: 'com_ui_events_condition_add' });
    expect(add).toBeDisabled();

    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_repositories'),
      'acme/widgets',
    );
    await pickEvent('com_ui_events_type_review');
    await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(add);
    const save = within(editor).getByRole('button', { name: 'com_ui_create' });
    expect(within(editor).getAllByTestId('event-condition')).toHaveLength(1);
    expect(save).toBeDisabled();

    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_condition_value 1'),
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
    const editor = renderEditor();
    await openConditions(editor);
    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_repositories'),
      'acme/widgets',
    );
    await pickEvent('com_ui_events_type_review');
    await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(
      within(editor).getByRole('button', { name: 'com_ui_events_condition_add' }),
    );
    await userEvent.click(
      within(editor).getByRole('button', { name: 'com_ui_events_condition_remove:1' }),
    );
    expect(within(editor).queryAllByTestId('event-condition')).toHaveLength(0);
    await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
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
    const editor = renderEditor({ stored: one, ruleLimit: 1 });
    await openConditions(editor);
    expect(
      within(editor).getByRole('button', { name: 'com_ui_events_condition_add' }),
    ).toBeDisabled();
    expect(within(editor).getByText('com_ui_events_conditions_limit:1')).toBeInTheDocument();
  });

  it('says when a stored rule tests a field none of the chosen events carries, and holds the save', async () => {
    const editor = renderEditor({
      stored: {
        ...subscription,
        when: { match: 'all', rules: [{ field: 'check.conclusion', op: 'is', value: 'failure' }] },
      },
    });
    // Auto-expands conditions when a stored rule has an uncarried-field error.
    expect(within(editor).getByRole('alert')).toHaveTextContent(
      'com_ui_events_condition_uncarried',
    );
    expect(within(editor).getByRole('button', { name: 'com_ui_save' })).toBeDisabled();
    await pickEvent('com_ui_events_type_checks');
    expect(within(editor).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(editor).getByRole('button', { name: 'com_ui_save' })).toBeEnabled();
  });

  it('keeps stored conditions it cannot show when another field is edited', async () => {
    const future = { field: 'payload.future', op: 'is', value: 'x' };
    service.updateAgentEventSubscription.mockResolvedValue(subscription);
    const editor = renderEditor({
      stored: {
        ...subscription,
        when: { match: 'all', rules: [future] } as never,
      },
    });
    await openConditions(editor);
    expect(within(editor).getByTestId('event-conditions-kept')).toHaveTextContent(
      'com_ui_events_conditions_kept:1',
    );
    const prompt = within(editor).getByLabelText('com_ui_events_prompt');
    await userEvent.clear(prompt);
    await userEvent.type(prompt, 'Other.');
    await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_save' }));
    await waitFor(() => expect(service.updateAgentEventSubscription).toHaveBeenCalled());
    expect(service.updateAgentEventSubscription.mock.calls[0][1]).toEqual({
      prompt: 'Other.',
      expectedRevision: 3,
    });
  });

  it('is not offered by a server that does not say it holds conditions', async () => {
    const { conditions: _conditions, ...older } = SUBSCRIPTION_SHAPES.github;
    service.createAgentEventSubscription.mockResolvedValue(subscription);
    const editor = renderEditor({ connections: [{ ...host, shape: older }] });
    await openConditions(editor);
    expect(
      within(editor).queryByRole('button', { name: 'com_ui_events_condition_add' }),
    ).not.toBeInTheDocument();
    await userEvent.type(
      within(editor).getByLabelText('com_ui_events_filter_repositories'),
      'acme/widgets',
    );
    await pickEvent('com_ui_events_type_review');
    await userEvent.type(within(editor).getByLabelText('com_ui_events_prompt'), 'Fix it.');
    await userEvent.click(within(editor).getByRole('button', { name: 'com_ui_create' }));
    await waitFor(() => expect(service.createAgentEventSubscription).toHaveBeenCalled());
    expect(service.createAgentEventSubscription.mock.calls[0][0]).not.toHaveProperty('when');
  });
});
