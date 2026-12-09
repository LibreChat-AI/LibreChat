import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TInsightsConversationsParams } from 'librechat-data-provider';
import translationEn from '~/locales/en/translation.json';
import InsightsView from '../InsightsView';

/** The dashboard and its conversation list in one fixture; the mocks below split them. */
const insightsData = {
  agents: [
    { id: 'agent-1', name: 'Alpha' },
    { id: 'agent-2', name: 'Beta' },
    { id: 'agent-3', name: 'Gamma' },
  ],
  summary: { totalConversations: 4, totalUsers: 2, totalMessages: 8, totalTokens: 100 },
  daily: [],
  latest: { conversations: [], page: 1, pageSize: 10, pages: 1 },
  topUsers: [],
  churnedUsers: [],
};

type QueryResult = {
  data?: Record<string, unknown>;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  params: TInsightsConversationsParams;
};

const mockUseInsightsQuery = jest.fn(
  (params: TInsightsConversationsParams): QueryResult => ({
    data: insightsData,
    isLoading: false,
    isFetching: false,
    error: null,
    params,
  }),
);

type Fixture = { data?: { daily?: unknown[]; latest?: Record<string, unknown> } };

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { insightsEnabled: true }, isLoading: false }),
  useInsightsAccessQuery: () => ({
    data: { access: true, scopes: ['agents'] },
    isFetched: true,
  }),
  useInsightsQuery: (params: TInsightsConversationsParams) => {
    const result = mockUseInsightsQuery(params) as Fixture;
    return {
      ...result,
      isSuccess: true,
      data: result.data && { ...result.data, timeline: result.data.daily ?? [] },
    };
  },
  /** Called after the dashboard query, so the last recorded params carry the page. */
  useInsightsConversationsQuery: (params: TInsightsConversationsParams) => {
    const result = mockUseInsightsQuery(params) as Fixture;
    return { ...result, isError: false, data: result.data?.latest };
  },
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: Record<string, string | number>) => {
    if (options?.count != null) {
      return `${key}:${options.count}`;
    }
    if (options?.page != null && options?.pages != null) {
      return `${key}:${options.page}/${options.pages}`;
    }
    return options?.name ? `${key}:${options.name}` : key;
  },
  useAuthContext: () => ({ user: { id: 'user-1' } }),
  useDocumentTitle: () => undefined,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('~/components/ui', () => ({
  LocalizedDateRangePicker: () => null,
}));

function lastQueryParams(): TInsightsConversationsParams {
  return mockUseInsightsQuery.mock.calls[mockUseInsightsQuery.mock.calls.length - 1][0];
}

function renderView() {
  return render(
    <MemoryRouter initialEntries={['/insights']}>
      <InsightsView />
    </MemoryRouter>,
  );
}

async function openAgentMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText('com_insights_all_agents:3'));
  await screen.findByRole('option', { name: 'Alpha' });
}

describe('InsightsView agent selection', () => {
  beforeEach(() => {
    mockUseInsightsQuery.mockClear();
    mockUseInsightsQuery.mockImplementation((params) => ({
      data: insightsData,
      isLoading: false,
      isFetching: false,
      error: null,
      params,
    }));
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
    expect(screen.getAllByRole('option')).toHaveLength(12);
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
        summary: { totalConversations: 12, totalUsers: 4, totalMessages: 40, totalTokens: 5000 },
        daily: [
          { date: '', conversations: 2, users: 1, messages: 5, totalTokens: 100 },
          { date: 'not-a-date', conversations: 4, users: 2, messages: 12, totalTokens: 300 },
          { date: '2026-12-04', conversations: 6, users: 3, messages: 23, totalTokens: 600 },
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

    expect(screen.getByText('com_insights_all_agents:1')).toBeInTheDocument();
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
            { date: '2026-12-01', conversations: 1, users: 1, messages: 2, totalTokens: 50 },
            { date: '2026-12-02', conversations: 3, users: 2, messages: 6, totalTokens: 150 },
            { date: '2026-12-03', conversations: 5, users: 3, messages: 10, totalTokens: 250 },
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
