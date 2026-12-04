import { RecoilRoot } from 'recoil';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TChatProject, TConversation } from 'librechat-data-provider';
import ProjectWorkspace from '../ProjectWorkspace';

const mockRefetchProject = jest.fn();
const mockRefetchConversations = jest.fn();
const mockFetchNextPage = jest.fn();

const mockProjectQuery = {
  current: {
    data: undefined as TChatProject | undefined,
    isLoading: false,
    isError: false,
    error: null as unknown,
    isFetching: false,
  },
};

const mockConversationsQuery = {
  current: {
    data: { pages: [{ conversations: [] as TConversation[], nextCursor: null as string | null }] },
    isLoading: false,
    isError: false,
    isFetching: false,
    isFetchingNextPage: false,
  },
};

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en-US' } }),
}));

jest.mock('~/data-provider', () => ({
  useGetStartupConfig: () => ({ data: { ragEnabled: false, projects: {} } }),
  useActiveJobs: () => ({ data: undefined }),
  useProjectQuery: () => ({
    ...mockProjectQuery.current,
    refetch: mockRefetchProject,
  }),
  useConversationsInfiniteQuery: () => ({
    ...mockConversationsQuery.current,
    fetchNextPage: mockFetchNextPage,
    refetch: mockRefetchConversations,
  }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
  useNewConvo: () => ({ newConversation: jest.fn() }),
  useNavigateToConvo: () => ({ navigateToConvo: jest.fn() }),
  useClockFormat: () => false,
  useElementSize: () => ({ ref: { current: null }, height: 600, width: 400 }),
}));

jest.mock('~/hooks/useDocumentDirection', () => ({
  __esModule: true,
  default: () => 'ltr',
}));

jest.mock('~/hooks/Nav/useDrawerViewport', () => ({
  __esModule: true,
  default: () => true,
}));

jest.mock('~/components/Chat/Menus/OpenSidebar', () => () => null);
jest.mock('../ProjectDeleteDialog', () => () => null);
jest.mock('../ProjectInstructionsDialog', () => () => null);
jest.mock('../ProjectResources', () => () => null);
jest.mock('../ProjectEditor', () => () => null);
jest.mock('../ProjectChatOptions', () => () => null);
jest.mock('~/components/Conversations/ConversationEndpointIcon', () => () => null);

jest.mock('react-virtualized', () => {
  const actual = jest.requireActual('react-virtualized');
  return {
    ...actual,
    AutoSizer: ({
      children,
    }: {
      children: (size: { width: number; height: number }) => React.ReactNode;
    }) => children({ width: 320, height: 480 }),
  };
});

const sampleProject: TChatProject = {
  _id: 'proj-1',
  name: 'Architecture',
  description: 'Notes',
  instructions: '',
  conversationCount: 1284,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-15T10:00:00.000Z',
};

const renderWorkspace = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecoilRoot>
        <MemoryRouter initialEntries={['/projects/proj-1']}>
          <Routes>
            <Route path="/projects/:projectId" element={<ProjectWorkspace />} />
            <Route path="/projects" element={<div data-testid="all-projects-route" />} />
          </Routes>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

describe('ProjectWorkspace', () => {
  beforeEach(() => {
    mockRefetchProject.mockReset();
    mockRefetchConversations.mockReset();
    mockFetchNextPage.mockReset().mockResolvedValue({ isError: false });
    mockProjectQuery.current = {
      data: sampleProject,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
    };
    mockConversationsQuery.current = {
      data: { pages: [{ conversations: [], nextCursor: null }] },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
    };
  });

  it('formats large conversationCount in the chats heading', () => {
    renderWorkspace();
    expect(screen.getByRole('heading', { name: /com_ui_chats/ })).toHaveTextContent('1,284');
  });

  it('shows a retryable load error on HTTP 500 instead of Project not found', () => {
    mockProjectQuery.current = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 500 } },
      isFetching: false,
    };

    renderWorkspace();

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_project_load_error');
    expect(screen.queryByText('com_ui_project_not_found')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchProject).toHaveBeenCalledTimes(1);
  });

  it('shows Project not found on HTTP 404', () => {
    mockProjectQuery.current = {
      data: undefined,
      isLoading: false,
      isError: true,
      error: { response: { status: 404 } },
      isFetching: false,
    };

    renderWorkspace();

    expect(screen.getByText('com_ui_project_not_found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('shows a retryable chat list error instead of empty state when project chats fail', () => {
    mockConversationsQuery.current = {
      data: { pages: [{ conversations: [], nextCursor: null }] },
      isLoading: false,
      isError: true,
      isFetching: false,
      isFetchingNextPage: false,
    };

    renderWorkspace();

    expect(screen.getByRole('alert')).toHaveTextContent('com_ui_chats_load_error');
    expect(screen.queryByText('com_ui_no_project_chats')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
    expect(mockRefetchConversations).toHaveBeenCalledTimes(1);
  });

  it('omits sentinel 1970 timestamps and bogus 1970 date headers in ProjectChatList', () => {
    mockConversationsQuery.current = {
      data: {
        pages: [
          {
            conversations: [
              {
                conversationId: 'c-epoch',
                title: 'Epoch Chat',
                endpoint: 'openAI',
                updatedAt: '1970-01-01T00:00:00.000Z',
                createdAt: '1970-01-01T00:00:00.000Z',
              } as TConversation,
            ],
            nextCursor: null,
          },
        ],
      },
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetchingNextPage: false,
    };

    renderWorkspace();

    expect(screen.getByText('Epoch Chat')).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });
});
