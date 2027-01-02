import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import Agents from './Agents';

const mockQuery = jest.fn();
let mockCanCreate = true;
const mockRefetch = jest.fn();
let mockAgentId: string | undefined;
/** The id the open editor holds once its agent is stored, as the real context would. */
let mockStoredId: string | undefined;
let mockEditorMounts = 0;
let mockRole = 'USER';
let mockOnline = true;
let mockConfig: { interface?: { marketplace?: { retryDelaysMs?: number[] } } } | undefined;
let mockFetchMeta: { fetchMore?: { direction?: string } } | undefined;
/** The cache entry of the failed list, which keeps what the failed fetch asked for. */
let mockError: Error | undefined;
jest.mock('@tanstack/react-query', () => {
  const { createContext } = jest.requireActual('react');
  const findAll = () => [{ state: { error: mockError, fetchMeta: mockFetchMeta } }];
  return {
    ...jest.requireActual('@tanstack/react-query'),
    defaultContext: createContext({ getQueryCache: () => ({ findAll }) }),
  };
});
const mockResult = {
  data: {
    data: [
      {
        id: 'agent-1',
        name: 'Research',
        description: 'Find sources',
        author: 'me',
        category: 'rd',
      },
      { id: 'agent-2', name: 'Travel', description: 'Plans trips', author: 'you', category: 'hr' },
    ],
  },
  isLoading: false,
  isError: false,
  hasNextPage: false,

  refetch: mockRefetch,
};
jest.mock('~/hooks', () => ({
  useClockFormat: () => true,
  useWeekStart: () => 0,
  useLocalize: () => (key: string) => key,
  useDebounce: (value: string) => value,
  useHasAccess: () => mockCanCreate,
  useAuthContext: () => ({ user: { id: 'me', role: mockRole } }),
  useOnline: () => mockOnline,
}));
jest.mock('~/data-provider', () => ({
  useListAgentsInfiniteQuery: (...args: object[]) => {
    const result = mockQuery(...args);
    return { ...result, data: result.data && { pages: [result.data] } };
  },
  useGetAgentCategoriesQuery: () => ({ data: [{ value: 'rd', label: 'Science' }] }),
  useGetStartupConfig: () => ({ data: mockConfig }),
}));
jest.mock('~/Providers/AgentPanelContext', () => ({
  AgentPanelProvider: ({
    children,
    initialAgentId,
  }: {
    children: React.ReactNode;
    initialAgentId?: string;
  }) => {
    mockAgentId = initialAgentId;
    return children;
  },
  useAgentPanelContext: () => ({
    agent_id: mockStoredId ?? mockAgentId,
  }),
}));
jest.mock('~/components/SidePanel/Agents/AgentPanel', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    __esModule: true,
    default: function MockAgentPanel() {
      useEffect(() => {
        mockEditorMounts += 1;
      }, []);
      return <div data-testid="editor" />;
    },
  };
});
jest.mock('~/components/SidePanel/Agents/AdminSettings', () => ({
  __esModule: true,
  default: () => <button type="button" aria-label="agent-admin" />,
}));
function mount(path = '/workspace/agents') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Agents />
    </MemoryRouter>,
  );
}
beforeEach(() => {
  jest.clearAllMocks();
  mockCanCreate = true;
  mockRole = 'USER';
  mockOnline = true;
  mockConfig = undefined;
  mockAgentId = undefined;
  mockStoredId = undefined;
  mockEditorMounts = 0;
  mockQuery.mockImplementation(({ category, search, shared, mine }) => {
    if (search === 'zzz') return { ...mockResult, data: { data: [] } };
    if (category === 'rd' || mine)
      return { ...mockResult, data: { data: mockResult.data.data.slice(0, 1) } };
    if (shared) return { ...mockResult, data: { data: mockResult.data.data.slice(1) } };
    return mockResult;
  });
});
/** The names of the rows shown, in their order. */
const shown = () =>
  screen.getAllByRole('listitem').map((row) => within(row).getByRole('button').textContent);

it('opens the selected editor independently of the current conversation', () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Research/ }));
  expect(screen.getByTestId('editor')).toBeInTheDocument();
  expect(mockAgentId).toBe('agent-1');
});
it('prevents creation for users with view access only', () => {
  mockCanCreate = false;
  mount('/workspace/agents?agent=new');
  expect(screen.getByText('com_ui_no_read_access')).toBeInTheDocument();
  expect(screen.queryByTestId('editor')).not.toBeInTheDocument();
});
it('says the agents could not be loaded and offers a retry after a failed list request', () => {
  mockQuery.mockReturnValue({
    ...mockResult,
    data: undefined,
    isError: true,
    isFetching: false,
    error: new Error('Network Error'),
  });
  mount();
  expect(screen.queryByText('Research')).not.toBeInTheDocument();
  expect(screen.getByRole('alert')).toHaveTextContent('com_ui_agents_load_error');
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(mockRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
});
it('leaves the retry to the person where the deployment sets no automatic attempts', () => {
  mockConfig = { interface: { marketplace: { retryDelaysMs: [] } } };
  mockQuery.mockReturnValue({
    ...mockResult,
    data: undefined,
    isError: true,
    isFetching: false,
    error: new Error('Network Error'),
  });
  mount();
  expect(screen.getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
  expect(screen.queryByText('com_agents_error_retry_countdown')).not.toBeInTheDocument();
});
it('keeps the failed card while a first load is asked for again, so its retries are counted', () => {
  const failed = { ...mockResult, data: undefined, errorUpdatedAt: 1 };
  mockQuery.mockReturnValue({ ...failed, isError: true, error: new Error('Network Error') });
  const view = mount();
  const card = screen.getByRole('alert');
  mockQuery.mockReturnValue({ ...failed, isLoading: true, isFetching: true, error: null });
  view.rerender(
    <MemoryRouter initialEntries={['/workspace/agents']}>
      <Agents />
    </MemoryRouter>,
  );
  expect(card).toBeInTheDocument();
  expect(screen.queryByText('com_ui_loading')).not.toBeInTheDocument();
});
it('shows the connection card instead of a spinner while offline', () => {
  mockQuery.mockReturnValue({
    ...mockResult,
    data: undefined,
    isLoading: true,
    isError: false,
    fetchStatus: 'paused',
  });
  mount();
  expect(screen.queryByText('com_ui_loading')).not.toBeInTheDocument();
  expect(screen.getByText('com_agents_error_network_title')).toBeInTheDocument();
});
it('names the connection as the cause while the browser is offline and retrying', () => {
  mockOnline = false;
  mockQuery.mockReturnValue({ ...mockResult, data: undefined, isLoading: true, isError: false });
  mount();
  expect(screen.getByText('com_agents_error_network_title')).toBeInTheDocument();
});
it('keeps loaded agents when a later page fails, and retries that page', () => {
  mockFetchMeta = { fetchMore: { direction: 'forward' } };
  const fetchNextPage = jest.fn();
  mockError = new Error('Network Error');
  mockQuery.mockReturnValue({
    ...mockResult,
    isError: true,
    isFetching: false,
    error: mockError,
    fetchNextPage,
  });
  mount('/workspace/agents?q=source');
  expect(screen.queryByText('com_ui_no_results_found')).not.toBeInTheDocument();

  expect(screen.getByText('Research')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(fetchNextPage).toHaveBeenCalledWith({ cancelRefetch: false });
  expect(mockRefetch).not.toHaveBeenCalled();
});
it('refreshes the loaded agents when a refresh of them failed, instead of paging on', () => {
  mockFetchMeta = undefined;
  const fetchNextPage = jest.fn();
  mockError = new Error('Network Error');
  mockQuery.mockReturnValue({
    ...mockResult,
    isError: true,
    isFetching: false,
    error: mockError,
    fetchNextPage,
  });
  mount();
  expect(screen.getByText('Research')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(mockRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
  expect(fetchNextPage).not.toHaveBeenCalled();
});
it('leaves only the matches, says when there are none, and sets everything back at once', async () => {
  mount('/workspace/agents?category=rd');
  expect(shown()).toEqual(['Research']);
  const search = screen.getByLabelText('com_ui_workspace_search_agents');
  fireEvent.change(search, { target: { value: 'zzz' } });
  expect(await screen.findByText('com_ui_no_results_found')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_clear_filters' }));
  expect(shown()).toEqual(['Research', 'Travel']);
  expect(search).toHaveValue('');
});
it('divides the agents into own and shared ones', () => {
  mount();
  fireEvent.click(screen.getByRole('tab', { name: 'com_marketplace_shared' }));
  expect(shown()).toEqual(['Travel']);
  fireEvent.click(screen.getByRole('tab', { name: 'com_marketplace_mine' }));
  expect(shown()).toEqual(['Research']);
});
it('does not call a search empty while later pages are still coming', () => {
  mockQuery.mockReturnValue({ ...mockResult, data: undefined, isLoading: true });
  mount('/workspace/agents?q=zzz');
  expect(screen.queryByText('com_ui_no_results_found')).not.toBeInTheDocument();
  expect(screen.getByText('com_ui_loading')).toBeInTheDocument();
});
it('invites creating the first agent when there are none', () => {
  mockQuery.mockReturnValue({ ...mockResult, data: { data: [] } });
  mount();
  expect(screen.getByText('com_agents_none_title')).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'com_ui_agent_new' }).length).toBeGreaterThan(0);
});
it('hands the whole page to the editor, which brings its own bar', () => {
  mount('/workspace/agents?agent=agent_saved');
  expect(screen.getByTestId('editor')).toBeInTheDocument();
  expect(screen.queryByLabelText('com_ui_workspace_search_agents')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'com_ui_agent_new' })).not.toBeInTheDocument();
});
it('keeps role permissions on the list for admins only', () => {
  mount();
  expect(screen.queryByRole('button', { name: 'agent-admin' })).not.toBeInTheDocument();
  mockRole = 'ADMIN';
  mount();
  expect(screen.getByRole('button', { name: 'agent-admin' })).toBeInTheDocument();
});
it('keeps the editor mounted when a new agent is stored and the route follows its id', async () => {
  const view = mount('/workspace/agents?agent=new');
  expect(mockEditorMounts).toBe(1);
  mockStoredId = 'agent-9';
  view.rerender(
    <MemoryRouter initialEntries={['/workspace/agents?agent=new']}>
      <Agents />
    </MemoryRouter>,
  );
  await waitFor(() => expect(mockAgentId).toBe('agent-9'));
  expect(mockEditorMounts).toBe(1);
});
