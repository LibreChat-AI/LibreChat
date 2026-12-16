import React from 'react';
import { Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import type {
  TInsightsParams,
  TInsightsResponse,
  TInsightsSelectionResponse,
} from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import Conversations from '../Conversations';
import Insights from '../Insights';

const quiet = {
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalCost: null,
  newUsers: null,
  totalResponses: 0,
  completedResponses: 0,
  failedResponses: 0,
  interruptedResponses: 0,
  lastUsed: null,
  feedback: { thumbsUp: 0, thumbsDown: 0, categories: [] },
};
const point = (date: string, messages: number) => ({
  date,
  conversations: 1,
  users: 1,
  messages,
  totalTokens: messages * 10,
  responses: messages,
  completedResponses: messages,
  failedResponses: 0,
  interruptedResponses: 0,
  thumbsUp: 0,
  thumbsDown: 0,
  cost: null,
});

const insights: TInsightsResponse = {
  scope: 'all',
  agents: [
    { id: 'agent-a', name: 'Support Triage' },
    { id: 'agent-b', name: 'Sales Coach' },
  ],
  range: { from: '2026-12-02T00:00:00.000Z', to: '2026-12-08T12:00:00.000Z', bucket: 'day' },
  details: true,
  summary: { ...quiet, totalUsers: 3, totalConversations: 4, totalMessages: 9, totalTokens: 90 },
  previous: quiet,
  timeline: [point('2026-12-07', 4), point('2026-12-08', 5)],
  previousTimeline: [point('2026-11-30', 0), point('2026-12-01', 2)],
  models: [],
  endpoints: [{ endpoint: 'agents', conversations: 4 }],
  topAgents: [{ id: 'agent-a', name: 'Support Triage', conversations: 4, users: 3 }],
  heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
  quality: { responses: 4, errors: 0, positive: 1, negative: 0 },
  comments: [],
  topUsers: [],
  churnedUsers: [],
};

type Point = TInsightsResponse['timeline'][number];

const loaded = {
  data: insights,
  isLoading: false,
  isFetching: false,
  isError: false,
  error: null as unknown,
  refetch: jest.fn(),
};
const mockInsightsQuery = jest.fn((_params: TInsightsParams): Record<string, unknown> => loaded);

const mockStartupConfig = jest.fn((): Record<string, unknown> => ({ data: {} }));

const mockConversations = jest.fn(
  (): Record<string, unknown> => ({
    data: undefined,
    isLoading: true,
  }),
);

const granted = {
  data: { access: true, scopes: ['all', 'agents'] },
  isLoading: false,
  isFetching: false,
  isError: false,
  refetch: jest.fn(),
};
const mockAccess = jest.fn((): Record<string, unknown> => granted);

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartupConfig(),
  useInsightsAccessQuery: () => mockAccess(),
  useInsightsQuery: (params: TInsightsParams) => mockInsightsQuery(params),
  useInsightsConversationsQuery: () => mockConversations(),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) => {
    const value = values?.count ?? values?.versionNumber;
    return value != null ? `${key}:${value}` : key;
  },
  useAuthContext: () => ({ user: { id: 'admin', role: 'ADMIN' } }),
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));

function renderPanel() {
  return render(
    <RecoilRoot>
      <Provider>
        <MemoryRouter>
          <Insights />
        </MemoryRouter>
      </Provider>
    </RecoilRoot>,
  );
}

describe('Insights side panel', () => {
  beforeEach(() => {
    mockInsightsQuery.mockReset();
    mockInsightsQuery.mockImplementation(() => loaded);
    mockAccess.mockImplementation(() => granted);
  });

  it('calls a refused access lookup a refusal, and leaves the chat its tab title', () => {
    document.title = 'My chat';
    mockAccess.mockImplementation(() => ({
      ...granted,
      data: undefined,
      isError: true,
      error: { response: { status: 403 } },
    }));
    renderPanel();

    expect(screen.getByText('com_insights_no_access')).toBeInTheDocument();
    expect(document.title).toBe('My chat');
  });

  it('offers a retry when the access lookup fails, rather than calling it a refusal', () => {
    mockAccess.mockImplementation(() => ({ ...granted, data: undefined, isError: true }));
    renderPanel();

    expect(screen.getByText('com_insights_load_error')).toBeInTheDocument();
    expect(screen.queryByText('com_insights_no_access')).not.toBeInTheDocument();
  });

  it('says a refresh failed even when the last figures held no activity', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      isError: true,
      data: { ...insights, summary: quiet, previous: quiet, churnedUsers: [] },
    }));
    renderPanel();

    expect(screen.getByRole('alert')).toHaveTextContent('com_insights_refresh_error');
  });

  it('shows the whole deployment, then narrows to the agent picked in the scope picker', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(screen.getByRole('region', { name: 'com_insights_title' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'com_insights_active_users' })).toHaveTextContent(
      '3',
    );
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ scope: expect.anything() }),
    );
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(expect.objectContaining({ range: '7d' }));

    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    await user.click(await screen.findByRole('option', { name: 'Sales Coach' }));

    await waitFor(() =>
      expect(mockInsightsQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({ scope: 'agents', agentIds: ['agent-b'] }),
      ),
    );
    const period = screen.getByRole('radiogroup', { name: 'com_insights_period' });
    await user.click(within(period).getByRole('radio', { name: 'com_insights_range_30_days' }));
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(expect.objectContaining({ range: '30d' }));
  });
  it('says a refresh failed above the figures it kept', () => {
    mockInsightsQuery.mockImplementation(() => ({ ...loaded, isError: true }));
    renderPanel();

    expect(screen.getByRole('alert')).toHaveTextContent('com_insights_refresh_error');
    expect(screen.getByRole('region', { name: 'com_insights_active_users' })).toHaveTextContent(
      '3',
    );
  });

  it('falls back to the widest scope when a picked agent is refused', async () => {
    const user = userEvent.setup();
    mockInsightsQuery.mockImplementation((params) =>
      params.agentIds?.length
        ? { ...loaded, isError: true, error: { response: { status: 403 } } }
        : loaded,
    );
    renderPanel();

    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    await user.click(await screen.findByRole('option', { name: 'Sales Coach' }));

    await waitFor(() =>
      expect(mockInsightsQuery).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ agentIds: expect.anything() }),
      ),
    );
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ scope: expect.anything() }),
    );
  });

  it('asks an administrator what to load, then loads the choice', async () => {
    const user = userEvent.setup();
    const selection: TInsightsSelectionResponse = {
      selectionRequired: true,
      agents: insights.agents,
    };
    mockInsightsQuery.mockImplementation((params) =>
      params.scope == null ? { ...loaded, data: selection } : loaded,
    );
    renderPanel();

    expect(screen.getByText('com_insights_choose_scope_detail')).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'com_insights_active_users' }),
    ).not.toBeInTheDocument();
    const picker = screen.getByRole('combobox', { name: 'com_insights_scope' });
    expect(picker).toHaveTextContent('com_insights_choose_scope');

    await user.click(picker);
    await user.click(await screen.findByRole('option', { name: 'com_insights_scope_all' }));

    await waitFor(() =>
      expect(mockInsightsQuery).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'all' })),
    );
    expect(screen.getByRole('region', { name: 'com_insights_active_users' })).toBeInTheDocument();
    expect(screen.queryByText('com_insights_choose_scope_detail')).not.toBeInTheDocument();
  });

  it('shows no choice of the last answer while the one just picked loads', async () => {
    const user = userEvent.setup();
    const selection: TInsightsSelectionResponse = {
      selectionRequired: true,
      agents: insights.agents,
    };
    mockInsightsQuery.mockImplementation((params) => ({
      ...loaded,
      data: selection,
      isPreviousData: params.scope != null,
    }));
    renderPanel();

    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    await user.click(await screen.findByRole('option', { name: 'Sales Coach' }));

    await waitFor(() =>
      expect(screen.queryByText('com_insights_choose_scope_detail')).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('combobox', { name: 'com_insights_scope' })).toHaveTextContent(
      'Sales Coach',
    );
  });

  it('lists the chats of a scope only once its own figures have loaded', () => {
    mockInsightsQuery.mockImplementation(() => ({ ...loaded, isPreviousData: true }));
    mockConversations.mockClear();
    const page = () => (
      <RecoilRoot>
        <Provider>
          <MemoryRouter>
            <WorkspaceContext.Provider value={true}>
              <Insights />
            </WorkspaceContext.Provider>
          </MemoryRouter>
        </Provider>
      </RecoilRoot>
    );
    const { rerender } = render(page());
    expect(mockConversations).not.toHaveBeenCalled();

    mockInsightsQuery.mockImplementation(() => loaded);
    rerender(page());
    expect(mockConversations).toHaveBeenCalled();
  });

  it('keeps the scope picker when the scope picked fails to load', async () => {
    const user = userEvent.setup();
    const selection: TInsightsSelectionResponse = {
      selectionRequired: true,
      agents: insights.agents,
    };
    const { data: _data, ...failed } = loaded;
    mockInsightsQuery.mockImplementation((params) =>
      params.scope == null
        ? { ...loaded, data: selection }
        : { ...failed, isError: true, error: { response: { status: 500 } } },
    );
    renderPanel();

    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    await user.click(await screen.findByRole('option', { name: 'Sales Coach' }));

    expect(await screen.findByText('com_insights_load_error')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'com_insights_scope' })).toHaveTextContent(
      'Sales Coach',
    );
  });

  it('keeps the comparison of a quiet period instead of calling it empty', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: { ...insights, summary: quiet, previous: { ...quiet, totalMessages: 6 } },
    }));
    renderPanel();

    /** The dashboard, with the tile that carries the comparison, rather than the empty state. */
    expect(screen.getByRole('region', { name: 'com_insights_messages' })).toBeInTheDocument();
    expect(screen.queryByText('com_insights_empty_period_detail')).not.toBeInTheDocument();
  });

  it.each([
    ['this period', { summary: { ...quiet, totalCost: 2 }, previous: quiet }],
    ['the previous period', { summary: quiet, previous: { ...quiet, totalCost: 2 } }],
  ])('shows spend that is the only activity, in %s', (_period, totals) => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: { ...insights, ...totals, churnedUsers: [] },
    }));
    renderPanel();

    expect(screen.queryByText('com_insights_empty_period_detail')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'com_insights_cost' })).toHaveTextContent(
      /com_insights_vs_previous_period/,
    );
  });

  it('shows usage recorded at no cost instead of calling the period empty', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: { ...insights, summary: { ...quiet, totalCost: 0 }, previous: quiet, churnedUsers: [] },
    }));
    renderPanel();

    expect(screen.queryByText('com_insights_empty_period_detail')).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'com_insights_cost' })).toBeInTheDocument();
  });

  it('shows tokens instead of a fall in spend when the messages have no recorded spend', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: { ...insights, previous: { ...quiet, totalMessages: 2, totalCost: 2 } },
    }));
    renderPanel();

    expect(screen.queryByRole('region', { name: 'com_insights_cost' })).not.toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'com_insights_total_tokens' })).toBeInTheDocument();
  });

  it('counts the models past the ranking limit as Other rather than leaving them out', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: {
        ...insights,
        summary: { ...insights.summary, totalCost: 10 },
        models: [
          {
            model: 'gpt-4.1',
            messages: 3,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            cost: 6,
          },
        ],
      },
    }));
    renderPanel();

    const card = screen.getByRole('region', { name: 'com_insights_spend_by_model' });
    expect(card).toHaveTextContent('com_insights_other_share');
    expect(card).toHaveTextContent('60%');
  });

  it('tells apart agents that share a name in the scope picker', async () => {
    const user = userEvent.setup();
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: {
        ...insights,
        agents: [
          { id: 'agent_aaaaaa', name: 'Helper' },
          { id: 'agent_bbbbbb', name: 'Helper' },
        ],
      },
    }));
    renderPanel();

    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    /** The list renders a window of rows; searching brings both namesakes into it. */
    await user.type(await screen.findByPlaceholderText('com_insights_search_agents'), 'Helper');
    expect(await screen.findByRole('option', { name: /Helper \(aaaaaa\)/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Helper \(bbbbbb\)/ })).toBeInTheDocument();
  });
});

describe('Agent statistics', () => {
  const show = (data: Partial<TInsightsResponse>) => {
    mockInsightsQuery.mockImplementation(() => ({ ...loaded, data: { ...insights, ...data } }));
    renderPanel();
  };
  const card = (name: string) => within(screen.getByRole('region', { name }));

  beforeEach(() => {
    mockInsightsQuery.mockReset();
    mockAccess.mockImplementation(() => granted);
    mockStartupConfig.mockImplementation(() => ({ data: {} }));
  });

  it('leaves the people out when the response holds numbers only', () => {
    show({ scope: 'agents', details: false });

    expect(screen.getByRole('region', { name: 'com_insights_messages' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'com_insights_people' })).not.toBeInTheDocument();
  });

  it('shows how many responses completed, failed and were interrupted', () => {
    show({
      summary: {
        ...insights.summary,
        totalResponses: 10,
        completedResponses: 7,
        failedResponses: 1,
        interruptedResponses: 2,
      },
      quality: { responses: 10, errors: 1, positive: 1, negative: 0 },
    });

    const quality = card('com_insights_quality');
    expect(quality.getByText('com_insights_completed_of:7')).toBeInTheDocument();
    expect(quality.getByText('com_insights_errors_of:1')).toBeInTheDocument();
    expect(quality.getByText('com_insights_interrupted_of:2')).toBeInTheDocument();
    expect(quality.getByText('70%')).toBeInTheDocument();
    expect(quality.getByText('20%')).toBeInTheDocument();
  });

  it('charts one response outcome at a time', async () => {
    const user = userEvent.setup();
    show({ timeline: [{ ...point('2026-12-08', 5), failedResponses: 3 }], previousTimeline: [] });

    const outcomes = card('com_insights_response_outcomes');
    expect(outcomes.getByRole('rowheader').closest('tr')).toHaveTextContent('5');
    const group = outcomes.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_failed' }));
    expect(outcomes.getByRole('rowheader').closest('tr')).toHaveTextContent('3');
  });

  it('offers spend over time only when either period recorded some', () => {
    show({});
    const radio = { name: 'com_insights_cost' };
    expect(card('com_insights_activity').queryByRole('radio', radio)).not.toBeInTheDocument();
    cleanup();

    show({
      summary: { ...insights.summary, totalCost: 2 },
      timeline: [{ ...point('2026-12-08', 5), cost: 2 }],
    });
    expect(card('com_insights_activity').getByRole('radio', radio)).toBeInTheDocument();
    cleanup();

    show({
      previous: { ...quiet, totalCost: 2 },
      previousTimeline: [{ ...point('2026-12-01', 2), cost: 2 }],
    });
    expect(card('com_insights_activity').getByRole('radio', radio)).toBeInTheDocument();
  });

  it('shows spend below a cent beside larger amounts instead of rounding it to nothing', async () => {
    const user = userEvent.setup();
    show({
      summary: { ...insights.summary, totalCost: 1.002 },
      timeline: [
        { ...point('2026-12-07', 4), cost: 1 },
        { ...point('2026-12-08', 5), cost: 0.002 },
      ],
      previousTimeline: [],
    });

    const activity = card('com_insights_activity');
    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_cost' }));
    const rows = activity.getAllByRole('rowheader').map((header) => header.closest('tr'));
    expect(rows[0]).toHaveTextContent('$1.00');
    expect(rows[1]).toHaveTextContent('$0.002');
  });

  it('charts spend recorded at no cost instead of calling the period empty', async () => {
    const user = userEvent.setup();
    show({
      summary: { ...insights.summary, totalCost: 0 },
      timeline: [{ ...point('2026-12-08', 5), cost: 0 }],
      previousTimeline: [],
    });

    const activity = card('com_insights_activity');
    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_cost' }));
    expect(activity.queryByText('com_insights_empty_period')).not.toBeInTheDocument();
    expect(activity.getAllByRole('cell')[1]).toHaveTextContent('$0.00');
  });

  it('labels the spend axis with the exact amount of each line', async () => {
    const user = userEvent.setup();
    show({
      summary: { ...insights.summary, totalCost: 22 },
      timeline: [
        { ...point('2026-12-07', 4), cost: 21 },
        { ...point('2026-12-08', 5), cost: 1 },
      ],
      previousTimeline: [],
    });

    const activity = card('com_insights_activity');
    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_cost' }));
    expect(activity.getByText('$25')).toBeInTheDocument();
    expect(activity.getByText('$12.50')).toBeInTheDocument();
    expect(activity.getByText('$0')).toBeInTheDocument();
  });

  it('keeps the cents of a spend above ten dollars', async () => {
    const user = userEvent.setup();
    show({
      summary: { ...insights.summary, totalCost: 10.49 },
      timeline: [{ ...point('2026-12-08', 1), cost: 10.49 }],
      previousTimeline: [],
    });

    const activity = card('com_insights_activity');
    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_cost' }));
    expect(activity.getByRole('cell', { name: '$10.49' })).toBeInTheDocument();
  });

  it('gives the extra bucket of a previous period a column of its own', async () => {
    const user = userEvent.setup();
    show({
      timeline: [point('2026-12-07', 1), point('2026-12-08', 1)],
      previousTimeline: [
        point('2026-11-30', 0),
        { ...point('2026-12-01', 3), users: 2 },
        point('2026-12-02', 4),
      ],
    });

    const activity = card('com_insights_activity');
    const columns = () =>
      activity.getAllByRole('rowheader').map((header) => {
        const cells = within(header.closest('tr') as HTMLElement).getAllByRole('cell');
        return [header.textContent, ...cells.map((cell) => cell.textContent)];
      });
    expect(columns()).toEqual([
      ['Mon, Dec 7', '0', '1'],
      ['Tue, Dec 8', '3', '1'],
      ['Wed, Dec 2', '4', '0'],
    ]);
    expect(activity.getByText('Dec 8')).toBeInTheDocument();
    expect(activity.queryByText('Dec 2')).not.toBeInTheDocument();

    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_people_short' }));
    expect(columns().map(([, previous]) => previous)).toEqual(['1', '2', '1']);
  });

  it('keeps the spend axis lines below a cent apart', async () => {
    const user = userEvent.setup();
    show({
      summary: { ...insights.summary, totalCost: 0.000001 },
      timeline: [{ ...point('2026-12-08', 1), cost: 0.000001 }],
      previousTimeline: [],
    });

    const activity = card('com_insights_activity');
    const group = activity.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_cost' }));
    expect(activity.getByText('$0.0000005')).toBeInTheDocument();
    expect(activity.getByText('$0')).toBeInTheDocument();
  });

  it('shows spend below a cent on the spend tile', () => {
    mockInsightsQuery.mockImplementation(() => ({
      ...loaded,
      data: { ...insights, summary: { ...quiet, totalCost: 0.002 }, previous: quiet },
    }));
    renderPanel();

    expect(screen.getByRole('region', { name: 'com_insights_cost' })).toHaveTextContent('$0.002');
  });

  it.each([
    ['below a cent', 0.002, '$0.002'],
    ['above ten dollars', 10.49, '$10.49'],
  ])('shows the exact cost of a model %s', (_kind, cost, shown) => {
    show({
      scope: 'agents',
      models: [
        {
          model: 'model-x',
          messages: 1,
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
          cost,
        },
      ],
    });

    expect(card('com_insights_models').getAllByRole('cell').at(-1)).toHaveTextContent(shown);
  });

  it('shows the versions saved in a period without activity', () => {
    const idle = {
      scope: 'agents' as const,
      summary: quiet,
      previous: quiet,
      churnedUsers: [],
    };
    const saved = (savedAt: string) => [{ agentId: 'agent-a', version: 1, savedAt, active: true }];
    show({ ...idle, agentVersions: saved('2026-12-07T12:00:00.000Z') });
    expect(screen.queryByText('com_insights_empty_period_detail')).not.toBeInTheDocument();
    expect(
      card('com_insights_activity').getByText('com_insights_version_tag:1'),
    ).toBeInTheDocument();
    cleanup();

    show({ ...idle, agentVersions: saved('2026-11-01T12:00:00.000Z') });
    expect(screen.getByText('com_insights_empty_period_detail')).toBeInTheDocument();
  });

  it('keeps the version markers on a chart whose values are all zero', async () => {
    const user = userEvent.setup();
    show({
      scope: 'agents',
      agentVersions: [
        { agentId: 'agent-a', version: 1, savedAt: '2026-12-07T12:00:00.000Z', active: true },
      ],
    });

    const outcomes = card('com_insights_response_outcomes');
    const group = outcomes.getByRole('radiogroup', { name: 'com_insights_metric_label' });
    await user.click(within(group).getByRole('radio', { name: 'com_insights_failed' }));
    expect(outcomes.getByText('com_insights_version_tag:1')).toBeInTheDocument();
  });

  it('ranks the feedback categories that were used', () => {
    show({
      summary: {
        ...insights.summary,
        feedback: {
          thumbsUp: 1,
          thumbsDown: 4,
          categories: [
            { key: 'accurate_reliable', count: 1 },
            { key: 'inaccurate', count: 4 },
            { key: 'bad_style', count: 0 },
          ],
        },
      },
    });

    const rows = card('com_insights_feedback_categories').getAllByRole('listitem');
    expect(rows.map((row) => row.textContent)).toEqual([
      'com_ui_feedback_tag_inaccurate4',
      'com_ui_feedback_tag_accurate_reliable1',
    ]);
  });

  it('lists the written feedback, or says there is none', () => {
    show({});
    expect(
      card('com_insights_feedback_comments').getByText('com_insights_no_feedback_comments'),
    ).toBeInTheDocument();
    cleanup();

    show({
      comments: [
        {
          agentId: 'agent-a',
          agentName: 'Support Triage',
          date: '2026-12-08T09:00:00.000Z',
          rating: 'thumbsDown',
          tag: 'inaccurate',
          text: 'Wrong invoice total',
        },
      ],
    });
    const row = card('com_insights_feedback_comments').getByRole('listitem');
    expect(row).toHaveTextContent('Wrong invoice total');
    const day = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(
      new Date('2026-12-08T09:00:00.000Z'),
    );
    expect(row).toHaveTextContent(`com_ui_feedback_tag_inaccurate · Support Triage · ${day}`);
    expect(within(row).getByRole('img', { name: 'com_insights_thumbs_down' })).toBeInTheDocument();
  });

  it('breaks the responses of the agents down by model', () => {
    const models: TInsightsResponse['models'] = [
      {
        model: '',
        messages: 3,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 1200,
        cost: null,
        replies: {
          responses: 9,
          completedResponses: 6,
          failedResponses: 2,
          interruptedResponses: 1,
          thumbsUp: 4,
          thumbsDown: 5,
        },
      },
    ];
    show({ models });
    expect(screen.queryByRole('region', { name: 'com_insights_models' })).not.toBeInTheDocument();
    cleanup();

    show({ scope: 'agents', models });
    const cells = card('com_insights_models').getAllByRole('cell');
    expect(cells.map((cell) => cell.textContent)).toEqual([
      'com_insights_unknown',
      '9',
      '6',
      '2',
      '1',
      '4',
      '5',
      '1,200',
      '–',
    ]);
  });

  it('marks the saved versions of one agent, up to the configured limit', () => {
    const localNoon = (day: number) => new Date(2026, 11, day, 12).toISOString();
    const versions: Partial<TInsightsResponse> = {
      scope: 'agents',
      timeline: [point('2026-12-05', 1), point('2026-12-06', 4), point('2026-12-07', 5)],
      agentVersions: [
        { agentId: 'agent-a', version: 1, savedAt: localNoon(5), active: false },
        { agentId: 'agent-a', version: 2, savedAt: localNoon(6), active: false },
        { agentId: 'agent-a', version: 3, savedAt: localNoon(7), active: true },
      ],
    };
    show(versions);
    expect(card('com_insights_activity').getAllByText(/^com_insights_version_tag/)).toHaveLength(3);
    cleanup();

    mockStartupConfig.mockImplementation(() => ({
      data: { interface: { insights: { versionMarkerLimit: 2 } } },
    }));
    show(versions);
    const tags = card('com_insights_activity').getAllByText(/^com_insights_version_tag/);
    expect(tags.map((tag) => tag.textContent)).toEqual([
      'com_insights_version_tag:2',
      'com_insights_version_tag:3',
    ]);
  });

  it.each(['all', 'agents'] as const)(
    'keeps the figures an older server sends for %s and leaves the new ones out',
    (scope) => {
      const { comments: _comments, details: _details, ...older } = insights;
      const { totalUsers, totalConversations, totalMessages, totalTokens, newUsers } =
        insights.summary;
      const summary = {
        totalUsers,
        totalConversations,
        totalMessages,
        totalTokens,
        totalCost: 2,
        newUsers,
      };
      const bare = ({ date, conversations, users, messages, totalTokens: tokens }: Point) => ({
        date,
        conversations,
        users,
        messages,
        totalTokens: tokens,
      });
      mockInsightsQuery.mockImplementation(() => ({
        ...loaded,
        data: {
          ...older,
          scope,
          summary,
          previous: summary,
          timeline: insights.timeline.map(bare),
          previousTimeline: insights.previousTimeline.map(bare),
        },
      }));
      renderPanel();

      expect(screen.getByRole('region', { name: 'com_insights_active_users' })).toHaveTextContent(
        '3',
      );
      expect(card('com_insights_quality').getAllByRole('listitem')).toHaveLength(2);
      expect(
        card('com_insights_activity').queryByRole('radio', { name: 'com_insights_cost' }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('region', { name: 'com_insights_people' })).toBeInTheDocument();
      for (const name of [
        'com_insights_feedback_categories',
        'com_insights_feedback_comments',
        'com_insights_response_outcomes',
        'com_insights_models',
      ]) {
        expect(screen.queryByRole('region', { name })).not.toBeInTheDocument();
      }
    },
  );

  it('leaves out a last use it cannot read', () => {
    show({ scope: 'agents', summary: { ...insights.summary, lastUsed: 'not-a-date' } });

    expect(screen.getByRole('region', { name: 'com_insights_activity' })).toBeInTheDocument();
    expect(screen.queryByText(/com_insights_last_used/)).not.toBeInTheDocument();
  });

  it('says when the agents were last used', () => {
    const lastUsed = '2026-12-08T09:00:00.000Z';
    show({ scope: 'agents', summary: { ...insights.summary, lastUsed } });

    const day = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(new Date(lastUsed));
    expect(screen.getByText(/com_insights_last_used/)).toHaveTextContent(day);
  });
});

describe('Latest conversations', () => {
  it('says a refresh failed instead of passing the rows it kept off as current', async () => {
    const refetch = jest.fn();
    mockConversations.mockReturnValue({
      data: {
        conversations: [
          {
            conversationId: 'c1',
            title: 'Kept row',
            agentId: '',
            agentName: '',
            endpoint: 'openAI',
            model: 'gpt-4.1',
            date: '2026-12-08T09:00:00.000Z',
            userId: 'u1',
            name: 'Ada',
            email: 'ada@example.com',
            firstMessage: 'Kept row',
            messages: 2,
            totalTokens: 20,
          },
        ],
        page: 1,
        pageSize: 10,
        pages: 1,
        total: 1,
      },
      isLoading: false,
      isFetching: false,
      isPreviousData: false,
      isError: true,
      refetch,
    });
    render(<Conversations params={{ range: '7d' }} locale="en" />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('com_insights_conversations_error');
    expect(screen.getByText('Kept row')).toBeInTheDocument();
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'com_ui_retry' }));
    expect(refetch).toHaveBeenCalled();
  });
});
