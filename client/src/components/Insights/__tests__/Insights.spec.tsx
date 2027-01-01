import React from 'react';
import { Provider } from 'jotai';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { TInsightsParams, TInsightsResponse } from 'librechat-data-provider';
import Conversations from '../Conversations';
import { InsightsView } from '../Insights';
import { usageEnd } from '../state';
import Activity from '../Activity';

const quiet = {
  totalUsers: 0,
  totalConversations: 0,
  totalMessages: 0,
  totalTokens: 0,
  totalCost: null,
  newUsers: null,
};
const point = (date: string, messages: number) => ({
  date,
  conversations: 1,
  users: 1,
  messages,
  totalTokens: messages * 10,
});

const insights: TInsightsResponse = {
  scope: 'all',
  agents: [
    { id: 'agent-a', name: 'Support Triage' },
    { id: 'agent-b', name: 'Sales Coach' },
  ],
  range: { from: '2026-12-02T00:00:00.000Z', to: '2026-12-08T12:00:00.000Z', bucket: 'day' },
  summary: { ...quiet, totalUsers: 3, totalConversations: 4, totalMessages: 9, totalTokens: 90 },
  previous: quiet,
  timeline: [point('2026-12-07', 4), point('2026-12-08', 5)],
  previousTimeline: [point('2026-11-30', 0), point('2026-12-01', 2)],
  models: [],
  endpoints: [{ endpoint: 'agents', conversations: 4 }],
  topAgents: [{ id: 'agent-a', name: 'Support Triage', conversations: 4, users: 3 }],
  heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
  quality: { responses: 4, errors: 0, positive: 1, negative: 0 },
  topUsers: [],
  churnedUsers: [],
};

const loaded = {
  data: insights,
  isLoading: false,
  isFetching: false,
  isError: false,
  error: null as unknown,
  refetch: jest.fn(),
};
const mockInsightsQuery = jest.fn((_params: TInsightsParams): Record<string, unknown> => loaded);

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
  useGetStartupConfig: () => ({ data: undefined, isSuccess: false, isError: false }),
  useInsightsAccessQuery: () => mockAccess(),
  useInsightsQuery: (params: TInsightsParams) => mockInsightsQuery(params),
  useInsightsConversationsQuery: () => mockConversations(),
}));

let mockRole = 'ADMIN';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string | number>) =>
    values?.count != null ? `${key}:${values.count}` : key,
  useAuthContext: () => ({ user: { id: 'admin', role: mockRole } }),
  usePageTitle: jest.requireActual('~/hooks/useDocumentTitle').usePageTitle,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  }),
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({ __esModule: true, default: () => false }));

function renderPanel() {
  return render(
    <RecoilRoot>
      <Provider>
        <MemoryRouter>
          <InsightsView usageEnabled={false} />
        </MemoryRouter>
      </Provider>
    </RecoilRoot>,
  );
}

describe('Insights side panel', () => {
  beforeEach(() => {
    mockRole = 'ADMIN';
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
    mockAccess.mockImplementation(() => ({
      ...granted,
      data: undefined,
      isError: true,
      error: new Error('Network Error'),
    }));
    renderPanel();

    expect(screen.getByText('com_insights_load_error')).toBeInTheDocument();
    expect(screen.queryByText('com_insights_no_access')).not.toBeInTheDocument();
  });

  it('keeps the figures when a refresh of the access lookup fails', () => {
    mockAccess.mockImplementation(() => ({
      ...granted,
      isError: true,
      error: new Error('Network Error'),
    }));
    renderPanel();

    expect(screen.queryByText('com_insights_no_access')).not.toBeInTheDocument();
    expect(screen.queryByText('com_insights_load_error')).not.toBeInTheDocument();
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

  it.each([
    ['ADMIN', 'com_insights_usage_admin_off'],
    ['USER', 'com_insights_usage_off'],
  ])('explains unavailable recording to %s for a selected agent', async (role, message) => {
    mockRole = role;
    const user = userEvent.setup();
    mockInsightsQuery.mockImplementation((params) => ({
      ...loaded,
      data: { ...insights, scope: params.scope, summary: quiet },
    }));
    renderPanel();
    await user.click(screen.getByRole('combobox', { name: 'com_insights_scope' }));
    await user.click(await screen.findByRole('option', { name: 'Sales Coach' }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText('com_insights_empty_period')).not.toBeInTheDocument();
  });

  it('shows the whole deployment, then narrows to the agent picked in the scope picker', async () => {
    const user = userEvent.setup();
    renderPanel();

    expect(screen.getByRole('region', { name: 'com_insights_title' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'com_insights_active_users' })).toHaveTextContent(
      '3',
    );
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: 'all', range: '7d' }),
    );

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
    expect(mockInsightsQuery).toHaveBeenLastCalledWith(expect.objectContaining({ scope: 'all' }));
  });

  it('shows tokens and spend by default when all readable agents worked as helpers', () => {
    mockRole = 'USER';
    mockAccess.mockImplementation(() => ({
      ...granted,
      data: { access: true, scopes: ['agents'] },
    }));
    mockInsightsQuery.mockImplementation((params) => ({
      ...loaded,
      data: {
        ...insights,
        scope: params.scope,
        summary: { ...quiet, totalTokens: 123, totalCost: 0.5 },
        timeline: [],
        previousTimeline: [],
        topAgents: [],
      },
    }));
    renderPanel();
    expect(screen.getByRole('region', { name: 'com_insights_total_tokens' })).toHaveTextContent(
      '123',
    );
    expect(screen.getByRole('region', { name: 'com_insights_cost' })).toHaveTextContent('0.50');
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

it('ends usage at the current instant when a local date ends tomorrow in UTC', () => {
  const now = Date.parse('2026-12-18T18:00:00Z');
  expect(usageEnd('2026-12-18T23:59:59.999-08:00', now)).toBe(now);
  expect(usageEnd('2026-12-17T23:59:59.999-08:00', now)).toBe(
    Date.parse('2026-12-18T07:59:59.999Z'),
  );
});

it('keeps the last comparison bucket when a local period spans fewer dates', async () => {
  const user = userEvent.setup();
  const data: TInsightsResponse = {
    ...insights,
    scope: 'agents',
    timeline: [point('2026-03-08', 1)],
    previousTimeline: [point('2026-03-06', 0), point('2026-03-07', 3)],
  };
  render(<Activity data={data} locale="en" />);
  await user.click(screen.getByRole('radio', { name: 'com_insights_total_tokens' }));
  const chart = screen.getByRole('table', { name: 'com_insights_activity_chart' });
  expect(within(chart).getByRole('cell', { name: '30' })).toBeInTheDocument();
});
