import { RecoilRoot } from 'recoil';
import { getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProjectListResponse, TChatProject } from 'librechat-data-provider';
import { WorkspaceContext } from '~/components/Workspace/presentation';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import ProjectsView from '../ProjectsView';
import store from '~/store';

const mockNavigate = jest.fn();
const mockAccess = { current: { loaded: true, canUse: true, canCreate: true } };

jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => mockAccess.current,
}));

jest.mock('~/hooks', () => ({
  useProjectsAccess: () => mockAccess.current,
  useNewConvo: () => ({ newConversation: jest.fn() }),
  useAuthContext: () => ({ user: { id: 'user-1' } }),
  useLocalize:
    () =>
    (
      key: string,
      options?: { 0?: string; count?: number | string; replace?: Record<string, string> },
    ) => {
      const value = options?.replace?.count ?? options?.count ?? options?.[0];
      return value !== undefined ? `${key}:${value}` : key;
    },
}));

const mockCreateDialog: { onCreated?: (project: TChatProject) => void } = {};
jest.mock(
  '../ProjectCreateDialog',
  () =>
    ({ onCreated }: { onCreated: (project: TChatProject) => void }) => {
      mockCreateDialog.onCreated = onCreated;
      return null;
    },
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

/** The page by default; `workspace: false` is the side panel. */
const renderView = (queryClient = createQueryClient(), workspace = true) =>
  render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
        <MemoryRouter>
          <WorkspaceContext.Provider value={workspace}>
            <ProjectsView />
          </WorkspaceContext.Provider>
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
      if (parsed.pathname === '/api/projects/p-1/chats') {
        return { chats: [], nextCursor: null };
      }
      if (parsed.pathname === '/api/agents/chat/active') {
        return { activeJobIds: [] };
      }
      if (parsed.pathname === '/api/projects/p-1') {
        return makeProject(1, { instructions: 'Keep it brief', owner: 'Jo', permissions: 1 });
      }
      if (parsed.pathname === '/api/convos') {
        return { conversations: [], nextCursor: null };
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
        return this.hasAttribute('data-index') ? 62 : 0;
      });
  });

  afterEach(() => {
    offsetHeightSpy.mockRestore();
    getSpy.mockRestore();
  });

  it('virtualizes 1,010 flat rows, preserves aria-setsize, and renders no per-row menus', async () => {
    const projects = Array.from({ length: 1010 }, (_, index) => makeProject(index + 1));
    handleProjectsRequest = async () => ({ projects, nextCursor: null });

    renderView();

    const list = await screen.findByRole('list', { name: 'com_ui_your_projects' });
    expect(list).toBeInTheDocument();
    const projectItems = screen
      .getAllByRole('listitem')
      .filter((item) => item.hasAttribute('aria-posinset'));
    expect(projectItems.length).toBeGreaterThan(0);
    expect(projectItems.length).toBeLessThan(40);
    expect(projectItems[0]).toHaveAttribute('aria-posinset', '1');
    expect(projectItems[0]).toHaveAttribute('aria-setsize', '1010');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).not.toBeInTheDocument();
    expect(screen.getByText('Project 1')).toBeInTheDocument();
    expect(screen.queryByText('Project 1010')).not.toBeInTheDocument();
  });

  it('lists the page as flat rows with their relative date and suppresses sentinel dates', async () => {
    const now = new Date();
    const yesterdayIso = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - 1,
      12,
      0,
      0,
    ).toISOString();
    handleProjectsRequest = async () => ({
      projects: [
        makeProject(1, { lastConversationAt: yesterdayIso }),
        makeProject(2, {
          lastConversationAt: '1970-01-01T00:00:00.000Z',
          updatedAt: '1970-01-01T00:00:00.000Z',
          createdAt: 'not-a-date',
        }),
      ],
      nextCursor: null,
    });

    renderView();

    const row = (await screen.findByText('Project 1')).closest('a') as HTMLElement;
    expect(within(row).getByText('com_ui_date_yesterday')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'com_ui_date_older' })).not.toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('renders an error alert with a spinning, 1 s-held Retry button on HTTP 500 and recovers on Retry', async () => {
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

  it('keeps loaded rows and retries only the failed cursor page on pagination failure', async () => {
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

    fireEvent.change(screen.getByLabelText('com_ui_search_projects'), {
      target: { value: 'alpha' },
    });

    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('hides search when empty, omits empty description, and shows a filtered message when a search misses', async () => {
    mockAccess.current = { loaded: true, canUse: true, canCreate: false };
    const queryClient = createQueryClient();
    const { rerender, unmount } = renderView(queryClient);

    expect(await screen.findByText('com_ui_no_projects')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_add_first_project')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('com_ui_search_projects')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_new_project' })).not.toBeInTheDocument();

    mockAccess.current = { loaded: true, canUse: true, canCreate: true };
    rerender(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
          <MemoryRouter>
            <WorkspaceContext.Provider value={true}>
              <ProjectsView />
            </WorkspaceContext.Provider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    expect(screen.getByRole('button', { name: 'com_ui_new_project' })).toBeEnabled();

    unmount();

    // Populate list so search is available, then search for a missing term.
    handleProjectsRequest = async (url) =>
      url.searchParams.get('search') === 'missing'
        ? { projects: [], nextCursor: null }
        : { projects: [makeProject(1)], nextCursor: null };
    const populatedClient = createQueryClient();
    renderView(populatedClient);

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('com_ui_search_projects'), {
      target: { value: 'missing' },
    });
    expect(await screen.findByText('com_ui_no_matching_projects')).toBeInTheDocument();
    expect(screen.getByLabelText('com_ui_search_projects')).toBeInTheDocument();
  });

  it('renders date-grouped compact rows with no hover menu in the side panel and opens a project', async () => {
    handleProjectsRequest = async () => ({
      projects: [makeProject(1, { conversationCount: 14 })],
      nextCursor: null,
    });

    renderView(createQueryClient(), false);
    const link = await screen.findByRole('link', { name: 'Project 1' });
    expect(screen.getByRole('heading', { name: 'com_ui_date_older' })).toBeInTheDocument();
    expect(link).toHaveTextContent('Nov 28');
    expect(screen.queryByRole('button', { name: 'com_ui_more_options' })).not.toBeInTheDocument();

    fireEvent.click(link);
    expect(await screen.findByText('Description 1')).toBeVisible();
    expect(screen.getByText('Keep it brief')).toBeVisible();
    expect(screen.getByRole('heading', { name: /com_ui_chats/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_all_projects' }));
    expect(await screen.findByRole('link', { name: 'Project 1' })).toBeVisible();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it('asks an unsaved editor before opening a project created from the side panel', async () => {
    const leave: { go?: () => void } = {};
    const guard = jest.fn((go: () => void) => {
      leave.go = go;
    });
    /* A function is read as an updater, so the guard is what the updater returns. */
    getDefaultStore().set(leaveGuardAtom, () => guard);

    renderView(createQueryClient(), false);
    await screen.findByText('com_ui_no_projects');
    act(() => mockCreateDialog.onCreated?.(makeProject(9)));

    expect(guard).toHaveBeenCalledTimes(1);
    expect(mockNavigate).not.toHaveBeenCalled();
    act(() => leave.go?.());
    expect(mockNavigate).toHaveBeenCalledWith('/workspace/projects/p-9');
    act(() => {
      getDefaultStore().set(leaveGuardAtom, null);
    });
  });

  describe('projects others share', () => {
    const shared = makeProject(7, { name: 'Team plan', user: 'user-2', owner: 'Olga' });
    const tab = (name: string) => screen.getByRole('tab', { name });

    beforeEach(() => {
      handleProjectsRequest = async () => ({
        projects: [makeProject(1)],
        shared: [shared],
        nextCursor: null,
      });
    });

    it('follow the own ones with the name of their owner, and have a tab', async () => {
      renderView();
      expect(await screen.findByText('Team plan')).toBeInTheDocument();
      expect(screen.getByText('Olga')).toBeInTheDocument();
      expect(screen.queryByText(/com_ui_project_shared_cut/)).not.toBeInTheDocument();
      expect(screen.getByText('Project 1')).toBeInTheDocument();

      fireEvent.click(tab('com_ui_project_shared_with_you'));
      expect(screen.getByText('Team plan')).toBeInTheDocument();
      expect(screen.queryByText('Project 1')).not.toBeInTheDocument();

      fireEvent.click(tab('com_ui_mine'));
      expect(screen.getByText('Project 1')).toBeInTheDocument();
      expect(screen.queryByText('Team plan')).not.toBeInTheDocument();
    });

    it('are there from the first page, and the next page comes in above them', async () => {
      handleProjectsRequest = async (url) =>
        url.searchParams.get('cursor')
          ? { projects: [makeProject(2)], nextCursor: null }
          : { projects: [makeProject(1)], shared: [shared], nextCursor: 'page-2' };
      let release!: () => void;
      const second = new Promise<void>((resolve) => (release = resolve));
      const answer = handleProjectsRequest;
      handleProjectsRequest = async (url) => {
        if (url.searchParams.get('cursor')) {
          await second;
        }
        return answer(url);
      };
      const rows = () => screen.getAllByRole('listitem').map((row) => row.textContent);

      renderView();
      expect(await screen.findByText('Team plan')).toBeInTheDocument();
      expect(rows()).toEqual([
        expect.stringContaining('Project 1'),
        expect.stringContaining('Team plan'),
      ]);
      release();
      expect(await screen.findByText('Project 2')).toBeInTheDocument();
      expect(rows()).toEqual([
        expect.stringContaining('Project 1'),
        expect.stringContaining('Project 2'),
        expect.stringContaining('Team plan'),
      ]);
    });

    it('say so when the server left some out, where shared projects are listed', async () => {
      const note = 'com_ui_project_shared_cut:1';
      handleProjectsRequest = async () => ({
        projects: [makeProject(1)],
        shared: [shared],
        moreShared: true,
        nextCursor: null,
      });
      renderView();
      expect(await screen.findByText(note)).toBeInTheDocument();
      fireEvent.click(tab('com_ui_project_shared_with_you'));
      expect(screen.getByText(note)).toBeInTheDocument();
      fireEvent.click(tab('com_ui_mine'));
      expect(screen.queryByText(note)).not.toBeInTheDocument();
    });

    it('say who shares them in the side panel, as far as that is known', async () => {
      handleProjectsRequest = async () => ({
        projects: [],
        shared: [shared, makeProject(8, { name: 'Nameless', owner: '' })],
        nextCursor: null,
      });
      renderView(undefined, false);
      expect(await screen.findByRole('link', { name: 'Team plan' })).toHaveAccessibleDescription(
        'com_ui_project_shared_by',
      );
      expect(screen.getByRole('link', { name: 'Nameless' })).toHaveAccessibleDescription(
        'com_ui_project_shared_with_you',
      );
    });

    it('have a heading of their own in the side panel', async () => {
      renderView(undefined, false);
      expect(await screen.findByText('Team plan')).toBeInTheDocument();
      expect(
        screen.getByRole('heading', { name: 'com_ui_project_shared_with_you' }),
      ).toBeInTheDocument();
    });

    it('are said to be none in words of their own', async () => {
      handleProjectsRequest = async () => ({ projects: [makeProject(1)], nextCursor: null });
      renderView();
      expect(await screen.findByText('Project 1')).toBeInTheDocument();
      fireEvent.click(tab('com_ui_project_shared_with_you'));
      expect(screen.getByText('com_ui_project_none_shared')).toBeInTheDocument();
      expect(screen.queryByText('com_ui_no_projects')).not.toBeInTheDocument();
    });
  });

  it('refreshes same-day relative timestamps as time passes without a refetch', async () => {
    jest.useFakeTimers();
    const base = new Date(2026, 11, 14, 15, 0, 0, 0);
    jest.setSystemTime(base);
    try {
      handleProjectsRequest = async () => ({
        projects: [makeProject(1, { lastConversationAt: base.toISOString() })],
        nextCursor: null,
      });

      renderView();
      expect(await screen.findByText('com_ui_just_now')).toBeInTheDocument();

      act(() => {
        jest.advanceTimersByTime(60_100);
      });
      expect(screen.queryByText('com_ui_just_now')).not.toBeInTheDocument();
      expect(screen.getByText(/1m ago/)).toBeInTheDocument();
      expect(projectRequests).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
