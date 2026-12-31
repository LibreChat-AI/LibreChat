import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { request } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProjectListResponse, TChatProject } from 'librechat-data-provider';
import { stubStartupConfig } from 'test/requests';
import ProjectsSection from '../ProjectsSection';
import store from '~/store';

jest.mock('react-dnd', () => ({
  useDrop: () => [{ isDropOver: false, canDrop: false }, () => undefined],
}));

jest.mock('../dnd', () => ({
  CONVERSATION_DRAG_TYPE: 'conversation',
  markExternalHover: () => undefined,
  useAssignDroppedConversation: () => () => Promise.resolve(true),
  useEffectiveProjectId: () => () => null,
}));

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ loaded: true, canUse: true, canCreate: true }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useLocalStorage: () => [true, () => undefined],
  useNewConvo: () => ({ newConversation: () => undefined }),
}));

jest.mock('~/components/ui', () => ({
  Collapse: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  TooltipAnchor: ({ render: anchor }: { render: React.ReactNode }) => <>{anchor}</>,
}));

jest.mock('~/components/Projects/ProjectDeleteDialog', () => () => null);

jest.mock('../Convo', () => ({
  __esModule: true,
  default: ({ conversation }: { conversation: { title: string } }) => (
    <div>{conversation.title}</div>
  ),
}));

function makeProject(index: number): TChatProject {
  return {
    _id: `p-${index}`,
    name: `Project ${index}`,
    description: '',
    conversationCount: 0,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-15T10:00:00.000Z',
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

const renderSection = ({
  initialEntries = ['/c/new'],
  queryClient = createQueryClient(),
}: {
  initialEntries?: string[];
  queryClient?: QueryClient;
} = {}) => ({
  queryClient,
  ...render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
        <MemoryRouter initialEntries={initialEntries}>
          <ProjectsSection toggleNav={(afterSlide) => afterSlide?.()} isAuthenticated />
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  ),
});

describe('ProjectsSection real query large lists and error recovery', () => {
  let getSpy: jest.SpyInstance;
  let configSpy: jest.SpyInstance;
  let projectRequests: URL[];
  let handleProjectsRequest: (url: URL) => Promise<ProjectListResponse>;

  beforeEach(() => {
    projectRequests = [];
    handleProjectsRequest = async () => ({ projects: [], nextCursor: null });

    configSpy = stubStartupConfig({ projects: {} });
    getSpy = jest.spyOn(request, 'get').mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl, 'http://localhost');
      if (parsed.pathname === '/api/agents/chat/active') {
        return { activeJobIds: [] };
      }
      if (parsed.pathname === '/api/projects') {
        projectRequests.push(parsed);
        return handleProjectsRequest(parsed);
      }
      if (parsed.pathname === '/api/convos') {
        return { conversations: [], nextCursor: null };
      }
      return {};
    });
  });

  afterEach(() => {
    getSpy.mockRestore();
    configSpy.mockRestore();
    localStorage.clear();
  });

  it('caps large project payloads to 5 inline rows and renders an All projects link', async () => {
    const projects = Array.from({ length: 1010 }, (_, index) => makeProject(index + 1));
    handleProjectsRequest = async () => ({ projects, nextCursor: null });

    renderSection();

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'com_ui_more_options' })).toHaveLength(5);
    expect(screen.getByText('Project 5')).toBeInTheDocument();
    expect(screen.queryByText('Project 6')).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('list')).getByRole('button', { name: 'com_ui_all_projects' }),
    ).toBeInTheDocument();
  });

  it('keeps the highlighted route project visible when it sits past the inline cap', async () => {
    const projects = Array.from({ length: 12 }, (_, index) => makeProject(index + 1));
    handleProjectsRequest = async () => ({ projects, nextCursor: null });

    renderSection({ initialEntries: ['/workspace/projects/p-10'] });

    expect(await screen.findByText('Project 10')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'com_ui_more_options' })).toHaveLength(6);
    expect(
      within(screen.getByRole('list')).getByRole('button', { name: 'com_ui_all_projects' }),
    ).toBeInTheDocument();
  });

  it('shows a retryable error alert on HTTP 500, stays busy while retrying, and recovers to rows', async () => {
    let attempt = 0;
    let resolveRetry: ((value: ProjectListResponse) => void) | null = null;
    handleProjectsRequest = async () => {
      attempt += 1;
      if (attempt === 1) {
        throw { response: { status: 500 } };
      }
      return new Promise<ProjectListResponse>((resolve) => {
        resolveRetry = resolve;
      });
    };

    renderSection();

    const alert = await screen.findByTestId('projects-section-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('com_ui_projects_load_error');
    expect(screen.queryByText('com_ui_no_projects')).not.toBeInTheDocument();

    const retryButton = within(alert).getByRole('button', { name: 'com_ui_retry' });
    fireEvent.click(retryButton);

    await waitFor(() =>
      expect(within(alert).getByRole('button')).toHaveAttribute('aria-busy', 'true'),
    );
    expect(projectRequests).toHaveLength(2);

    await act(async () => {
      resolveRetry?.({ projects: [makeProject(1), makeProject(2)], nextCursor: null });
    });

    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    expect(screen.getByText('Project 2')).toBeInTheDocument();
    expect(screen.queryByTestId('projects-section-error')).not.toBeInTheDocument();
  });

  it('renders a permission error message without Retry on HTTP 403', async () => {
    handleProjectsRequest = async () => {
      throw { response: { status: 403 } };
    };

    renderSection();

    const alert = await screen.findByTestId('projects-section-error');
    expect(alert).toHaveTextContent('com_ui_projects_permission_error');
    expect(within(alert).queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('preserves cached project rows if a subsequent refetch fails', async () => {
    let fail = false;
    handleProjectsRequest = async () => {
      if (fail) {
        throw { response: { status: 500 } };
      }
      return { projects: [makeProject(1), makeProject(2)], nextCursor: null };
    };

    const { queryClient } = renderSection();
    expect(await screen.findByText('Project 1')).toBeInTheDocument();

    fail = true;
    await act(async () => {
      await queryClient.refetchQueries();
    });

    expect(screen.getByText('Project 1')).toBeInTheDocument();
    expect(screen.getByText('Project 2')).toBeInTheDocument();
    expect(screen.queryByTestId('projects-section-error')).not.toBeInTheDocument();
    expect(projectRequests).toHaveLength(2);
  });

  it('shows refresh hint after a failed keyboard retry while keeping focus, then recovers', async () => {
    let attempt = 0;
    handleProjectsRequest = async () => {
      attempt += 1;
      if (attempt <= 2) {
        throw Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500 } });
      }
      return { projects: [makeProject(1)], nextCursor: null };
    };

    renderSection();
    const alert = await screen.findByTestId('projects-section-error');
    const retry = within(alert).getByRole('button', { name: 'com_ui_retry' });
    retry.focus();
    fireEvent.click(retry);

    await waitFor(() => expect(alert).toHaveTextContent('Try refreshing the page'));
    const retryAgain = await within(alert).findByRole('button', { name: 'com_ui_retry' });
    expect(retryAgain).toHaveFocus();

    fireEvent.click(retryAgain);
    expect(await screen.findByText('Project 1')).toBeInTheDocument();
    expect(screen.queryByTestId('projects-section-error')).not.toBeInTheDocument();
  });

  it('shows the error card with Retry when a refresh fails over a cached empty list', async () => {
    let fail = false;
    handleProjectsRequest = async () => {
      if (fail) {
        throw Object.assign(new Error('500'), { isAxiosError: true, response: { status: 500 } });
      }
      return { projects: [], nextCursor: null };
    };

    const { queryClient } = renderSection();
    expect(await screen.findByText('com_ui_no_projects')).toBeInTheDocument();

    fail = true;
    await act(async () => {
      await queryClient.refetchQueries();
    });

    const alert = await screen.findByTestId('projects-section-error');
    expect(alert).toHaveTextContent('com_ui_projects_load_error');
    expect(within(alert).getByRole('button', { name: 'com_ui_retry' })).toBeInTheDocument();
    expect(screen.queryByText('com_ui_no_projects')).not.toBeInTheDocument();
  });
});
