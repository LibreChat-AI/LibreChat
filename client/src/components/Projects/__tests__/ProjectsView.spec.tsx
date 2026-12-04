import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TChatProject } from 'librechat-data-provider';
import ProjectsView from '../ProjectsView';

const mockNavigate = jest.fn();
const mockFetchNextPage = jest.fn();
const mockRefetch = jest.fn();

type QueryState = {
  data?: { pages: Array<{ projects: TChatProject[]; nextCursor: string | null }> };
  error?: unknown;
  isError: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  isLoading: boolean;
  isPreviousData: boolean;
  hasNextPage: boolean;
};

const defaultQueryState = (): QueryState => ({
  data: { pages: [{ projects: [], nextCursor: null }] },
  error: null,
  isError: false,
  isFetching: false,
  isFetchingNextPage: false,
  isLoading: false,
  isPreviousData: false,
  hasNextPage: false,
});

const mockQuery = { current: defaultQueryState() };
const mockAccess = { current: { loaded: true, canUse: true, canCreate: true } };

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en-US' } }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { projects: {} } }),
  useProjectsInfiniteQuery: () => ({
    ...mockQuery.current,
    fetchNextPage: mockFetchNextPage,
    refetch: mockRefetch,
  }),
}));

jest.mock('~/hooks', () => ({
  useProjectsAccess: () => mockAccess.current,
  useLocalize:
    () =>
    (key: string, options?: { count?: number | string; replace?: Record<string, string> }) => {
      const value = options?.replace?.count ?? options?.count;
      return value !== undefined ? `${key}:${value}` : key;
    },
}));

jest.mock('../ProjectsNavBar', () => ({
  __esModule: true,
  default: ({
    onCreate,
    search,
    onSearchChange,
  }: {
    onCreate?: () => void;
    search: string;
    onSearchChange: (value: string) => void;
  }) => (
    <header>
      <input
        aria-label="search-projects"
        value={search}
        onChange={(event) => onSearchChange(event.target.value)}
      />
      {onCreate ? (
        <button type="button" onClick={onCreate}>
          {'new-project'}
        </button>
      ) : null}
    </header>
  ),
}));

jest.mock('../ProjectCreateDialog', () => () => null);
jest.mock(
  '../ProjectEditDialog',
  () =>
    ({
      open,
      onOpenChange,
      project,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      project: TChatProject;
    }) =>
      open ? (
        <div role="dialog" aria-label="edit-dialog">
          <span>{project.name}</span>
          <button type="button" onClick={() => onOpenChange(false)}>
            {'close-edit'}
          </button>
        </div>
      ) : null,
);
jest.mock(
  '../ProjectDeleteDialog',
  () =>
    ({
      open,
      onOpenChange,
      project,
    }: {
      open: boolean;
      onOpenChange: (open: boolean) => void;
      project: TChatProject;
    }) =>
      open ? (
        <div role="dialog" aria-label="delete-dialog">
          <span>{project.name}</span>
          <button type="button" onClick={() => onOpenChange(false)}>
            {'close-delete'}
          </button>
        </div>
      ) : null,
);

function makeProject(index: number, overrides: Partial<TChatProject> = {}): TChatProject {
  return {
    _id: `p-${index}`,
    name: `Project ${index}`,
    description: `Description ${index}`,
    conversationCount: index,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-15T10:00:00.000Z',
    lastConversationAt: '2026-11-28T15:00:00.000Z',
    ...overrides,
  };
}

const renderView = () =>
  render(
    <MemoryRouter>
      <ProjectsView />
    </MemoryRouter>,
  );

describe('ProjectsView', () => {
  let offsetHeightSpy: jest.SpyInstance;

  beforeEach(() => {
    mockQuery.current = defaultQueryState();
    mockAccess.current = { loaded: true, canUse: true, canCreate: true };
    mockNavigate.mockReset();
    mockFetchNextPage.mockReset().mockResolvedValue({ isError: false });
    mockRefetch.mockReset().mockResolvedValue({ isError: false });
    offsetHeightSpy = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function mockRowHeight(this: HTMLElement) {
        return this.hasAttribute('data-index') ? 152 : 0;
      });
  });

  afterEach(() => {
    offsetHeightSpy.mockRestore();
  });

  it('virtualizes 1,010 projects, preserves aria-setsize, and mounts no idle dialogs', () => {
    const projects = Array.from({ length: 1010 }, (_, index) => makeProject(index + 1));
    mockQuery.current = {
      ...defaultQueryState(),
      data: { pages: [{ projects, nextCursor: null }] },
    };

    renderView();

    const list = screen.getByRole('list', { name: 'com_ui_your_projects' });
    expect(list).toBeInTheDocument();
    const listItems = screen.getAllByRole('listitem');
    expect(listItems.length).toBeGreaterThan(0);
    expect(listItems.length).toBeLessThan(40);
    expect(listItems[0]).toHaveAttribute('aria-posinset', '1');
    expect(listItems[0]).toHaveAttribute('aria-setsize', '1010');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Project 1')).toBeInTheDocument();
    expect(screen.queryByText('Project 1010')).not.toBeInTheDocument();
  });

  it('formats large conversation counts and suppresses epoch sentinel and invalid dates', () => {
    mockQuery.current = {
      ...defaultQueryState(),
      data: {
        pages: [
          {
            projects: [
              makeProject(1, {
                conversationCount: 1284,
                lastConversationAt: '1970-01-01T00:00:00.000Z',
                updatedAt: '2026-11-28T15:00:00.000Z',
              }),
              makeProject(2, {
                conversationCount: 1,
                lastConversationAt: '1970-01-01T00:00:00.000Z',
                updatedAt: '1970-01-01T00:00:00.000Z',
                createdAt: '1970-01-01T00:00:00.000Z',
              }),
              makeProject(3, {
                conversationCount: 0,
                lastConversationAt: 'not-a-date',
                updatedAt: '',
                createdAt: '',
              }),
            ],
            nextCursor: null,
          },
        ],
      },
    };

    renderView();

    expect(screen.getByText('com_ui_project_chat_count:1,284')).toBeInTheDocument();
    expect(screen.getByText('com_ui_project_chat_count_single')).toBeInTheDocument();
    expect(screen.getByText('com_ui_project_chat_count:0')).toBeInTheDocument();
    expect(screen.getByText('Nov 28, 2026')).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('renders an error alert with Retry instead of an empty state on initial HTTP 500', () => {
    mockQuery.current = {
      ...defaultQueryState(),
      data: undefined,
      isError: true,
      error: { response: { status: 500 } },
    };

    renderView();

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_projects_load_error');
    expect(screen.queryByText('com_ui_no_projects')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mockFetchNextPage).not.toHaveBeenCalled();
  });

  it('renders the permission message on HTTP 403', () => {
    mockQuery.current = {
      ...defaultQueryState(),
      data: undefined,
      isError: true,
      error: { response: { status: 403 } },
    };

    renderView();

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_projects_permission_error');
  });

  it('keeps loaded cards and retries the failed cursor page on pagination failure', async () => {
    mockFetchNextPage.mockResolvedValueOnce({ isError: true });
    mockQuery.current = {
      ...defaultQueryState(),
      data: { pages: [{ projects: [makeProject(1), makeProject(2)], nextCursor: 'page-2' }] },
      hasNextPage: true,
    };

    const { rerender } = renderView();

    await waitFor(() => expect(mockFetchNextPage).toHaveBeenCalledTimes(1));

    mockQuery.current = {
      ...mockQuery.current,
      isError: true,
      error: { response: { status: 500 } },
    };
    rerender(
      <MemoryRouter>
        <ProjectsView />
      </MemoryRouter>,
    );

    expect(screen.getByText('Project 1')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_projects_load_error');
    expect(mockFetchNextPage).toHaveBeenCalledTimes(1);

    mockFetchNextPage.mockResolvedValueOnce({ isError: false });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    });
    expect(mockFetchNextPage).toHaveBeenCalledTimes(2);
    expect(mockRefetch).not.toHaveBeenCalled();
  });

  it('distinguishes no-projects, permission-without-create, and no-matching-search states', () => {
    mockAccess.current = { loaded: true, canUse: true, canCreate: false };
    const { rerender } = renderView();
    expect(screen.getByText('com_ui_no_projects')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();

    mockAccess.current = { loaded: true, canUse: true, canCreate: true };
    rerender(
      <MemoryRouter>
        <ProjectsView />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'com_ui_new_project' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('search-projects'), { target: { value: 'missing' } });
    expect(screen.getByText('com_ui_no_matching_projects')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();
  });

  it('hoists edit and delete dialogs and opens them on demand for the selected card', async () => {
    mockQuery.current = {
      ...defaultQueryState(),
      data: { pages: [{ projects: [makeProject(1), makeProject(2)], nextCursor: null }] },
    };

    renderView();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_more_options' })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'com_ui_edit_project' }));
    expect(screen.getByRole('dialog', { name: 'edit-dialog' })).toHaveTextContent('Project 2');

    fireEvent.click(screen.getByRole('button', { name: 'close-edit' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());

    fireEvent.click(screen.getAllByRole('button', { name: 'com_ui_more_options' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'com_ui_delete' }));
    expect(screen.getByRole('dialog', { name: 'delete-dialog' })).toHaveTextContent('Project 1');
  });
});
