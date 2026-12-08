import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { FEEDBACK_REASON_KEYS } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  TInsightsSelectionResponse,
  TInsightsDailyPoint,
  TInsightsResponse,
  TInsightsParams,
} from 'librechat-data-provider';
import translationEn from '~/locales/en/translation.json';
import InsightsView from '../InsightsView';

const insightsData: TInsightsResponse = {
  agents: [
    { id: 'agent-1', name: 'Alpha' },
    { id: 'agent-2', name: 'Beta' },
    { id: 'agent-3', name: 'Gamma' },
  ],
  summary: {
    totalConversations: 4,
    totalUsers: 2,
    totalMessages: 8,
    totalTokens: 100,
    totalResponses: 4,
    completedResponses: 3,
    failedResponses: 1,
    interruptedResponses: 0,
    lastUsed: '2026-10-01T12:00:00.000Z',
    spendUSD: null,
    feedback: {
      thumbsUp: 0,
      thumbsDown: 0,
      categories: FEEDBACK_REASON_KEYS.map((key) => ({ key, count: 0 })),
    },
  },
  daily: [],
  models: [],
  latest: { conversations: [], page: 1, pageSize: 10, pages: 1 },
  topUsers: [],
  churnedUsers: [],
};
const selection: TInsightsSelectionResponse = {
  selectionRequired: true,
  agents: insightsData.agents,
};

const mockUseInsightsQuery = jest.fn(
  (
    params: TInsightsParams,
    _options?: { enabled?: boolean; retry?: boolean },
  ): {
    data?: TInsightsResponse | TInsightsSelectionResponse;
    isLoading: boolean;
    isFetching: boolean;
    isPreviousData?: boolean;
    isError?: boolean;
    error: Error | null;
    params: TInsightsParams;
  } => ({
    data: insightsData,
    isLoading: false,
    isFetching: false,
    error: null,
    params,
  }),
);

const mockStartupConfig = jest.fn(() => ({
  data: { insightsEnabled: true } as Record<string, unknown>,
  isLoading: false,
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => mockStartupConfig(),
  useInsightsQuery: (params: TInsightsParams, options?: { enabled?: boolean; retry?: boolean }) =>
    mockUseInsightsQuery(params, options),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string | number>) => {
    if (options?.count != null) {
      return `${key}:${options.count}`;
    }
    if (options?.page != null && options?.pages != null) {
      return `${key}:${options.page}/${options.pages}`;
    }
    if (options?.name) return `${key}:${options.name}`;
    if (options?.label) return `${key}:${options.label}`;
    if (options?.versionNumber != null) return `${key}:${options.versionNumber}`;
    return key;
  },
  useAuthContext: () => ({ user: { id: 'user-1' } }),
  useDocumentTitle: () => undefined,
  useElementSize: () => ({ ref: jest.fn(), width: 0, height: 0 }),
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('~/components/ui', () => ({
  LocalizedDateRangePicker: () => null,
}));

function lastQueryParams(): TInsightsParams {
  return mockUseInsightsQuery.mock.calls[mockUseInsightsQuery.mock.calls.length - 1][0];
}

function queryResult(
  params: TInsightsParams,
  data?: TInsightsResponse | TInsightsSelectionResponse,
) {
  return { data, isLoading: false, isFetching: false, error: null, params };
}

function renderView(path = '/insights') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <InsightsView />
    </MemoryRouter>,
  );
}

function metricCard(title: string) {
  const card = screen.getByRole('heading', { name: title }).closest('section');
  if (!card) throw new Error(`Missing metric card: ${title}`);
  return within(card);
}

function dailyPoint(date: string, spendUSD: number | null): TInsightsDailyPoint {
  return {
    date,
    conversations: 1,
    users: 1,
    messages: 3,
    totalTokens: 50,
    responses: 2,
    completedResponses: 1,
    failedResponses: 1,
    interruptedResponses: 0,
    feedback: insightsData.summary.feedback,
    spendUSD,
  };
}

async function openAgentMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText('com_insights_all_agents:3'));
  await screen.findByRole('option', { name: 'Alpha' });
}

describe('InsightsView agent selection', () => {
  it('opens with no agents selected and lets admins choose All agents explicitly', async () => {
    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, params.agentIds?.length || params.allAgents ? insightsData : selection),
    );
    const user = userEvent.setup();
    renderView();
    expect(screen.getByText('com_insights_select_agents_to_load')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'com_insights_models' })).not.toBeInTheDocument();
    await user.click(screen.getByText('com_insights_no_agents_selected'));
    await user.click(screen.getByRole('button', { name: 'com_insights_select_all_agents' }));
    await waitFor(() => expect(lastQueryParams().allAgents).toBe(true));
    expect(lastQueryParams().agentIds).toBeUndefined();
    expect(screen.queryByText('com_insights_select_agents_to_load')).not.toBeInTheDocument();
  });

  beforeEach(() => {
    mockUseInsightsQuery.mockClear();
    mockStartupConfig.mockImplementation(() => ({
      data: { insightsEnabled: true },
      isLoading: false,
    }));
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: insightsData,
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));
  });

  it('keeps agent choices available but hides previous statistics while a new selection loads', () => {
    mockUseInsightsQuery.mockImplementation((params) => ({
      ...queryResult(params, insightsData),
      isFetching: true,
      isPreviousData: true,
    }));
    renderView('/insights?agentIds=agent-2');
    expect(screen.getByRole('combobox')).toHaveTextContent('Beta');
    expect(screen.getByText('com_insights_loading')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'com_insights_models' })).not.toBeInTheDocument();
  });

  it('shows only as many version markers as the configured limit allows', () => {
    const versioned: TInsightsResponse = {
      ...insightsData,
      daily: [dailyPoint('2026-10-01', null), dailyPoint('2026-10-02', null)],
      agentVersions: [
        { agentId: 'agent-1', version: 1, savedAt: '2026-10-01T09:00:00.000Z', active: false },
        { agentId: 'agent-1', version: 2, savedAt: '2026-10-02T09:00:00.000Z', active: true },
      ],
    };
    mockUseInsightsQuery.mockImplementation((params) => queryResult(params, versioned));
    mockStartupConfig.mockReturnValue({
      data: { insightsEnabled: true, interface: { insights: { versionMarkerLimit: 1 } } },
      isLoading: false,
    });
    renderView('/insights?agentIds=agent-1');
    expect(screen.getAllByText('com_insights_version_tag:2').length).toBeGreaterThan(0);
    expect(screen.queryByText('com_insights_version_tag:1')).not.toBeInTheDocument();
  });

  it('keeps the conversation search mounted and focused while a new search loads', async () => {
    mockUseInsightsQuery.mockImplementation((params) => ({
      ...queryResult(params, insightsData),
      ...(params.search ? { isFetching: true, isPreviousData: true } : {}),
    }));
    const user = userEvent.setup();
    renderView('/insights?agentIds=agent-1');
    const search = screen.getByRole('textbox', { name: 'com_insights_search_placeholder' });
    await user.type(search, 'abc');
    await waitFor(() =>
      expect(mockUseInsightsQuery).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'abc' }),
        expect.anything(),
      ),
    );
    expect(screen.getByRole('textbox', { name: 'com_insights_search_placeholder' })).toHaveFocus();
    expect(screen.getByRole('heading', { name: 'com_insights_models' })).toBeInTheDocument();
  });

  it('renders an aggregate-only response without detail tables or identity search', () => {
    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, {
        agents: insightsData.agents,
        summary: insightsData.summary,
        daily: insightsData.daily,
        models: insightsData.models,
      }),
    );
    renderView();
    expect(screen.getByText('com_insights_total_conversations')).toBeInTheDocument();
    expect(screen.queryByText('com_insights_top_users')).not.toBeInTheDocument();
    expect(screen.queryByText('com_insights_latest_conversations')).not.toBeInTheDocument();
  });

  it('shows the aggregate response, outcome, feedback and period-activity fields', () => {
    const categoryCounts = new Map([
      ['inaccurate', 1],
      ['other', 1],
      ['clear_well_written', 3],
    ]);
    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, {
        agents: insightsData.agents,
        summary: {
          ...insightsData.summary,
          feedback: {
            thumbsUp: 5,
            thumbsDown: 2,
            categories: FEEDBACK_REASON_KEYS.map((key) => ({
              key,
              count: categoryCounts.get(key) ?? 0,
            })),
          },
        },
        daily: [dailyPoint('2026-10-01', null), dailyPoint('2026-10-02', null)],
        models: [],
      }),
    );

    renderView();

    expect(metricCard('com_insights_responses').getByText('4')).toBeInTheDocument();
    expect(metricCard('com_insights_completed').getByText('3')).toBeInTheDocument();
    expect(metricCard('com_insights_failed').getByText('1')).toBeInTheDocument();
    expect(metricCard('com_insights_interrupted').getByText('0')).toBeInTheDocument();
    expect(metricCard('com_insights_thumbs_up').getByText('5')).toBeInTheDocument();
    expect(metricCard('com_insights_thumbs_down').getByText('2')).toBeInTheDocument();
    expect(
      screen.getByText('com_ui_feedback_tag_other_issue').nextElementSibling,
    ).toHaveTextContent('1');
    expect(
      screen.getByText('com_ui_feedback_tag_clear_well_written').nextElementSibling,
    ).toHaveTextContent('3');
    expect(screen.queryByText('com_ui_feedback_tag_bad_style')).not.toBeInTheDocument();
    expect(screen.getByText('com_insights_last_used').querySelector('time')).toHaveAttribute(
      'datetime',
      insightsData.summary.lastUsed,
    );

    const responseTrend = metricCard('com_insights_responses').getByRole('img');
    fireEvent.focus(responseTrend);
    expect(within(responseTrend).getByText('2')).toBeInTheDocument();
  });

  it('shows the written feedback of the period, or says there is none', () => {
    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, {
        ...insightsData,
        comments: [
          {
            agentId: 'agent-1',
            agentName: 'Alpha',
            date: '2026-10-01T12:00:00.000Z',
            rating: 'thumbsUp',
            tag: 'other_feedback',
            text: 'Saved me an hour',
          },
        ],
      }),
    );
    const { unmount } = renderView();

    const comment = screen.getByText('Saved me an hour').closest('li');
    expect(comment).not.toBeNull();
    expect(within(comment as HTMLElement).getByRole('img')).toHaveAccessibleName(
      'com_ui_feedback_positive',
    );
    expect(comment).not.toHaveTextContent('com_ui_feedback_tag_other_feedback');
    expect(comment).toHaveTextContent('Alpha');
    unmount();

    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, { ...insightsData, comments: [] }),
    );
    renderView();
    expect(screen.getByText('com_insights_no_feedback_comments')).toBeInTheDocument();
  });

  it('lists recorded models, an unknown-model row and missing spend as zero', () => {
    const counts = {
      completedResponses: 0,
      failedResponses: 0,
      interruptedResponses: 0,
      thumbsUp: 0,
      thumbsDown: 0,
    };
    mockUseInsightsQuery.mockImplementation((params) =>
      queryResult(params, {
        ...insightsData,
        models: [
          {
            ...counts,
            model: 'gpt-4.1',
            responses: 3,
            completedResponses: 2,
            failedResponses: 1,
            thumbsUp: 1,
            usageTokens: 1234,
            spendUSD: 0.5,
          },
          { ...counts, model: 'title-model', responses: 0, usageTokens: 20, spendUSD: 0.01 },
          {
            ...counts,
            model: null,
            responses: 1,
            interruptedResponses: 1,
            thumbsDown: 1,
            usageTokens: 0,
            spendUSD: null,
          },
        ],
      }),
    );

    renderView();

    const panel = metricCard('com_insights_models');
    expect(panel.getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      'com_insights_model',
      'com_insights_responses',
      'com_insights_completed',
      'com_insights_failed',
      'com_insights_interrupted',
      'com_insights_thumbs_up',
      'com_insights_thumbs_down',
      'com_insights_usage_tokens',
      'com_insights_spend',
    ]);
    const rows = panel
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      );
    expect(rows).toEqual([
      ['gpt-4.1', '3', '2', '1', '0', '1', '0', '1,234', '$0.50'],
      ['title-model', '0', '0', '0', '0', '0', '0', '20', '$0.01'],
      ['com_insights_unknown_model', '1', '0', '0', '1', '0', '1', '0', '$0.00'],
    ]);
  });

  it('filters names without changing selection and clears search on close', async () => {
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: {
        ...insightsData,
        agents: Array.from({ length: 12 }, (_, i) => ({ id: `agent-${i}`, name: `Agent ${i}` })),
      },
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));
    const user = userEvent.setup();
    renderView();
    await user.click(screen.getByText('com_insights_all_agents:12'));
    const search = screen.getByRole('textbox', { name: 'com_insights_search_agents' });
    await user.type(search, 'AGENT 11');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(lastQueryParams().agentIds).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'com_ui_clear_all' }));
    await user.click(screen.getByRole('button', { name: 'com_insights_select_all_agents' }));
    expect(screen.getByText('com_insights_all_agents:12')).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'no match');
    expect(screen.getByRole('status')).toHaveTextContent('com_insights_no_agents_found');
    await user.keyboard('{Escape}');
    await user.click(screen.getByText('com_insights_all_agents:12'));
    expect(screen.getByRole('textbox', { name: 'com_insights_search_agents' })).toHaveValue('');
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-setsize', '12');
  });

  it('clears every agent without committing the empty selection', async () => {
    const user = userEvent.setup();
    renderView();
    await openAgentMenu(user);

    await user.click(screen.getByRole('button', { name: 'com_ui_clear_all' }));

    expect(screen.getByText('com_insights_no_agents_selected')).toBeInTheDocument();
    for (const option of screen.getAllByRole('option')) {
      expect(option).toHaveAttribute('aria-selected', 'false');
    }
    expect(lastQueryParams().agentIds).toBeUndefined();
  });

  it('commits only the agents picked after clearing', async () => {
    const user = userEvent.setup();
    renderView();
    await openAgentMenu(user);

    await user.click(screen.getByRole('button', { name: 'com_ui_clear_all' }));
    await user.click(screen.getByRole('option', { name: 'Beta' }));

    await waitFor(() => expect(lastQueryParams().agentIds).toEqual(['agent-2']));
  });

  it('restores the committed selection when the menu closes while empty', async () => {
    const user = userEvent.setup();
    renderView();
    await openAgentMenu(user);

    await user.click(screen.getByRole('button', { name: 'com_ui_clear_all' }));
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.getByText('com_insights_all_agents:3')).toBeInTheDocument());
    expect(lastQueryParams().agentIds).toBeUndefined();
  });

  it('re-enables select all from the cleared state', async () => {
    const user = userEvent.setup();
    renderView();
    await openAgentMenu(user);

    await user.click(screen.getByRole('button', { name: 'com_ui_clear_all' }));
    const selectAll = screen.getByRole('button', { name: 'com_insights_select_all_agents' });

    await user.click(selectAll);
    expect(screen.getByText('com_insights_all_agents:3')).toBeInTheDocument();
    expect(lastQueryParams().agentIds).toBeUndefined();
  });
});

describe('InsightsView resilience, pagination, tables, and sparkline', () => {
  beforeEach(() => {
    mockUseInsightsQuery.mockClear();
  });

  it('renders without crashing when daily, churned, and conversation dates are invalid, empty, legacy, or future', async () => {
    const user = userEvent.setup();
    const futureDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: {
        agents: [{ id: 'agent-1', name: 'Alpha' }],
        summary: {
          ...insightsData.summary,
          totalConversations: 12,
          totalUsers: 4,
          totalMessages: 40,
          totalTokens: 5000,
        },
        models: [],
        daily: [
          { ...dailyPoint('', null), conversations: 2, users: 1, messages: 5, totalTokens: 100 },
          {
            ...dailyPoint('not-a-date', null),
            conversations: 4,
            users: 2,
            messages: 12,
            totalTokens: 300,
          },
          {
            ...dailyPoint('2026-12-04', null),
            conversations: 6,
            users: 3,
            messages: 23,
            totalTokens: 600,
          },
        ],
        topUsers: [
          {
            userId: 'u-1',
            name: '   ',
            email: 'bartholomew.fitzgerald@northwindindustriesholdings.example.com',
            conversations: 1000000,
            messages: 12345678,
          },
        ],
        churnedUsers: [
          {
            userId: 'u-2',
            name: 'Legacy User',
            email: 'legacy@example.com',
            conversations: 1284,
            messages: 1234567,
            firstSeen: '',
            lastSeen: 'not-a-date',
          },
          {
            userId: 'u-3',
            name: 'Historical User',
            email: 'hist@example.com',
            conversations: 1,
            messages: 1,
            firstSeen: '1970-01-01T12:00:00.000Z',
            lastSeen: '2019-06-15T12:00:00.000Z',
          },
        ],
        latest: {
          conversations: [
            {
              conversationId: 'c-invalid',
              agentId: 'agent-1',
              agentName: 'Alpha',
              date: '',
              userId: 'u-1',
              name: 'User One',
              email: 'one@example.com',
              firstMessage:
                'https://example.com/very/long/unbreakable/url/that/must/wrap/cleanly/without/overflow',
              messages: 1234567,
              totalTokens: 500000,
            },
            {
              conversationId: 'c-future',
              agentId: 'agent-1',
              agentName: 'Alpha',
              date: futureDate,
              userId: 'u-2',
              name: 'Future User',
              email: 'future@example.com',
              firstMessage: 'Scheduled check',
              messages: 3,
              totalTokens: 120,
            },
          ],
          page: 1,
          pageSize: 10,
          pages: 1,
        },
      },
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));

    renderView();

    expect(screen.getAllByText('Alpha')).not.toHaveLength(0);
    expect(screen.getByText('com_insights_unknown_user')).toBeInTheDocument();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText(/in [23]d/)).toBeInTheDocument();

    const sparklines = screen.getAllByRole('img', {
      name: /com_insights_sparkline_accessibility/,
    });
    act(() => {
      sparklines[0].focus();
    });
    expect(screen.getByRole('tooltip')).toHaveTextContent('Dec 4, 2026 6');

    await user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tooltip')).toHaveTextContent('— 4');

    await user.keyboard('{Home}');
    expect(screen.getByRole('tooltip')).toHaveTextContent('— 2');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('defines singular and plural English keys for com_insights_all_agents', () => {
    expect(translationEn.com_insights_all_agents_one).toBe('1 agent');
    expect(translationEn.com_insights_all_agents_other).toBe('All {{count}} agents');
  });

  it('hides pagination when empty on page 1 (including pages=0) and allows recovery when page exceeds pages', async () => {
    const user = userEvent.setup();
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: {
        ...insightsData,
        latest: { conversations: [], page: 1, pageSize: 10, pages: 0 },
      },
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));

    const { unmount } = renderView();
    expect(screen.queryByText(/com_insights_page_of/)).not.toBeInTheDocument();
    unmount();

    let shrunk = false;
    mockUseInsightsQuery.mockImplementation((params) => {
      const requestedPage = params.page ?? 1;
      if (requestedPage >= 3) {
        shrunk = true;
      }
      return {
        data: {
          ...insightsData,
          latest:
            requestedPage >= 3
              ? { conversations: [], page: requestedPage, pageSize: 10, pages: 1 }
              : {
                  conversations: [
                    {
                      conversationId: `c-${requestedPage}`,
                      agentId: 'agent-1',
                      agentName: 'Alpha',
                      date: '2026-12-04T10:00:00.000Z',
                      userId: 'u-1',
                      name: 'User',
                      email: 'user@example.com',
                      firstMessage: 'Hello',
                      messages: 2,
                      totalTokens: 50,
                    },
                  ],
                  page: requestedPage,
                  pageSize: 10,
                  pages: shrunk ? 1 : 3,
                },
        },
        isLoading: false,
        isFetching: false,
        error: null,
        params,
      };
    });

    renderView();
    const prevButton = screen.getByRole('button', { name: 'com_ui_prev' });
    const nextButton = screen.getByRole('button', { name: 'com_ui_next' });
    expect(screen.getByText('com_insights_page_of:1/3')).toBeInTheDocument();

    await user.click(nextButton);
    await waitFor(() => expect(lastQueryParams().page).toBe(2));
    await user.click(nextButton);
    await waitFor(() => expect(lastQueryParams().page).toBe(3));

    expect(screen.getByText('com_insights_page_of:3/1')).toBeInTheDocument();
    expect(prevButton).toBeEnabled();
    expect(nextButton).toBeDisabled();

    await user.click(prevButton);
    await waitFor(() => expect(lastQueryParams().page).toBe(1));
    expect(screen.getByText('com_insights_page_of:1/1')).toBeInTheDocument();
  });

  it('uses start-aligned headers, logical RTL search padding, LTR email direction, and wrap-anywhere on firstMessage', () => {
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: {
        ...insightsData,
        topUsers: [
          {
            userId: 'u-1',
            name: 'Aleksandra',
            email: 'aleksandra@example.com',
            conversations: 5,
            messages: 10,
          },
        ],
        churnedUsers: [
          {
            userId: 'u-2',
            name: 'Churned',
            email: 'churned@example.com',
            conversations: 2,
            messages: 4,
            firstSeen: '2026-01-01T00:00:00.000Z',
            lastSeen: '2026-02-01T00:00:00.000Z',
          },
        ],
        latest: {
          conversations: [
            {
              conversationId: 'c-1',
              agentId: 'agent-1',
              agentName: 'Alpha',
              date: '2026-12-04T10:00:00.000Z',
              userId: 'u-1',
              name: 'Aleksandra',
              email: 'aleksandra@example.com',
              firstMessage: 'UnbreakableTokenWithoutSpaces',
              messages: 4,
              totalTokens: 200,
            },
          ],
          page: 1,
          pageSize: 10,
          pages: 1,
        },
      },
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));

    renderView();

    const tables = screen.getAllByRole('table');
    expect(tables).toHaveLength(3);
    for (const table of tables) {
      expect(table).toHaveClass('table-fixed');
      const headers = within(table).getAllByRole('columnheader');
      for (const header of headers) {
        expect(header).toHaveAttribute('scope', 'col');
        expect(header.className).toMatch(/text-start|text-end/);
      }
    }

    const searchInput = screen.getByRole('textbox', { name: 'com_insights_search_placeholder' });
    expect(searchInput).toHaveClass('ps-9');
    expect(searchInput).not.toHaveClass('pl-9');

    const emailNode = screen.getAllByText('aleksandra@example.com')[0];
    expect(emailNode).toHaveAttribute('dir', 'ltr');

    const firstMessageNode = screen.getByText('UnbreakableTokenWithoutSpaces');
    expect(firstMessageNode).toHaveClass('wrap-anywhere');
  });

  it('coalesces Sparkline mousemove via requestAnimationFrame and cancels pending frame on mouseleave', () => {
    const queuedFrames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    const rafSpy = jest
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextFrameId++;
        queuedFrames.set(id, callback);
        return id;
      });
    const cancelSpy = jest
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((id: number) => {
        queuedFrames.delete(id);
      });

    try {
      mockUseInsightsQuery.mockImplementation((params) => ({
        data: {
          ...insightsData,
          daily: [
            {
              ...dailyPoint('2026-12-01', null),
              conversations: 1,
              users: 1,
              messages: 2,
              totalTokens: 50,
            },
            {
              ...dailyPoint('2026-12-02', null),
              conversations: 3,
              users: 2,
              messages: 6,
              totalTokens: 150,
            },
            {
              ...dailyPoint('2026-12-03', null),
              conversations: 5,
              users: 3,
              messages: 10,
              totalTokens: 250,
            },
          ],
        },
        isLoading: false,
        isFetching: false,
        error: null,
        params,
      }));

      renderView();
      const sparkline = screen.getAllByRole('img', {
        name: /com_insights_sparkline_accessibility/,
      })[0];
      jest.spyOn(sparkline, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        right: 200,
        bottom: 56,
        width: 200,
        height: 56,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      fireEvent.mouseEnter(sparkline);
      rafSpy.mockClear();
      cancelSpy.mockClear();
      fireEvent.mouseMove(sparkline, { clientX: 10 });
      fireEvent.mouseMove(sparkline, { clientX: 100 });
      expect(rafSpy).toHaveBeenCalledTimes(1);

      const frame = [...queuedFrames.values()][queuedFrames.size - 1];
      queuedFrames.clear();
      act(() => {
        frame(16);
      });
      expect(screen.getByRole('tooltip')).toHaveTextContent('Dec 2, 2026 3');
      expect(screen.getByRole('tooltip').style.transform).toContain('translate3d(');

      fireEvent.mouseMove(sparkline, { clientX: 190 });
      fireEvent.mouseLeave(sparkline);
      expect(cancelSpy).toHaveBeenCalled();
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });
});
