import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ProjectListResponse, TChatProject } from 'librechat-data-provider';
import ProjectsView from '../ProjectsView';
import store from '~/store';

const mockNavigate = jest.fn();
const mockAccess = { current: { loaded: true, canUse: true, canCreate: true } };

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en-US' } }),
}));

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => mockAccess.current,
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

const createQueryClient = () =>
  new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
    logger: {
      log: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });

const renderView = (queryClient = createQueryClient()) =>
  render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
        <MemoryRouter>
          <ProjectsView />
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

type ProjectsHttpHandler = (url: URL) => Promise<ProjectListResponse>;

describe('ProjectsView', () => {
  let offsetHeightSpy: jest.SpyInstance;
  let getSpy: jest.SpyInstance;
  let projectRequests: URL[];
  let handleProjectsRequest: ProjectsHttpHandler;

  beforeEach(() => {
    mockAccess.current = { loaded: true, canUse: true, canCreate: true };
    mockNavigate.mockReset();
    projectRequests = [];
    handleProjectsRequest = async () => ({ projects: [], nextCursor: null });

    getSpy = jest.spyOn(request, 'get').mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl, 'http://localhost');
      if (parsed.pathname === '/api/config') {
        return { projects: {} };
      }
      if (parsed.pathname === '/api/projects') {
        projectRequests.push(parsed);
        return handleProjectsRequest(parsed);
      }
      return {};
    });

    offsetHeightSpy = jest
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function mockRowHeight(this: HTMLElement) {
        return this.hasAttribute('data-index') ? 152 : 0;
      });
  });

  afterEach(() => {
    offsetHeightSpy.mockRestore();
    getSpy.mockRestore();
  });

  it('virtualizes 1,010 projects, preserves aria-setsize, and mounts no idle dialogs', async () => {
    const projects = Array.from({ length: 1010 }, (_, index) => makeProject(index + 1));
    handleProjectsRequest = async () => ({ projects, nextCursor: null });

    renderView();

    const list = await screen.findByRole('list', { name: 'com_ui_your_projects' });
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

  it('formats large conversation counts and suppresses epoch sentinel and invalid dates', async () => {
    handleProjectsRequest = async () => ({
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
    });

    renderView();

    expect(await screen.findByText('com_ui_project_chat_count:1,284')).toBeInTheDocument();
    expect(screen.getByText('com_ui_project_chat_count_single')).toBeInTheDocument();
    expect(screen.getByText('com_ui_project_chat_count:0')).toBeInTheDocument();
    expect(screen.getByText('Nov 28, 2026')).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('renders an error alert with Retry on initial HTTP 500 and recovers on Retry', async () => {
    let failInitial = true;
    handleProjectsRequest = async () => {
      if (failInitial) {
        throw { response: { status: 500 } };
      }
      return { projects: [makeProject(1)], nextCursor: null };
    };

    renderView();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_projects_load_error');
    expect(screen.queryByText('com_ui_no_projects')).not.toBeInTheDocument();

    failInitial = false;
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(projectRequests).toHaveLength(2);
  });

  it('renders the permission message on HTTP 403', async () => {
    handleProjectsRequest = async () => {
      throw { response: { status: 403 } };
    };

    renderView();

    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_projects_permission_error');
  });

  it('keeps loaded cards and retries only the failed cursor page on pagination failure', async () => {
    let failPage2 = true;
    handleProjectsRequest = async (url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        return {
          projects: [makeProject(1), makeProject(2)],
          nextCursor: 'page-2',
        };
      }
      if (failPage2) {
        throw { response: { status: 500 } };
      }
      return {
        projects: [makeProject(3)],
        nextCursor: null,
      };
    };

    renderView();

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_projects_load_error');
    expect(screen.getByText('Project 1')).toBeInTheDocument();
    expect(screen.getByText('Project 2')).toBeInTheDocument();

    expect(projectRequests).toHaveLength(2);
    expect(projectRequests[0].searchParams.get('cursor')).toBeNull();
    expect(projectRequests[1].searchParams.get('cursor')).toBe('page-2');

    failPage2 = false;
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByText('Project 3')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(projectRequests).toHaveLength(3);
    expect(projectRequests[2].searchParams.get('cursor')).toBe('page-2');
  });

  it('clears a previous scope page failure when the search scope changes', async () => {
    handleProjectsRequest = async (url) => {
      if (url.searchParams.get('search') === 'alpha') {
        return { projects: [makeProject(9, { name: 'Alpha' })], nextCursor: null };
      }
      if (!url.searchParams.get('cursor')) {
        return { projects: [makeProject(1)], nextCursor: 'page-2' };
      }
      throw { response: { status: 500 } };
    };

    renderView();

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_projects_load_error');

    fireEvent.change(screen.getByLabelText('search-projects'), { target: { value: 'alpha' } });

    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('distinguishes no-projects, permission-without-create, and no-matching-search states', async () => {
    mockAccess.current = { loaded: true, canUse: true, canCreate: false };
    const queryClient = createQueryClient();
    const { rerender } = renderView(queryClient);

    expect(await screen.findByText('com_ui_no_projects')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();

    mockAccess.current = { loaded: true, canUse: true, canCreate: true };
    rerender(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
          <MemoryRouter>
            <ProjectsView />
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'com_ui_new_project' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('search-projects'), { target: { value: 'missing' } });
    expect(await screen.findByText('com_ui_no_matching_projects')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();
  });

  it('hoists edit and delete dialogs and opens them on demand for the selected card', async () => {
    handleProjectsRequest = async () => ({
      projects: [makeProject(1), makeProject(2)],
      nextCursor: null,
    });

    renderView();
    expect(await screen.findByText('Project 2')).toBeInTheDocument();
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
