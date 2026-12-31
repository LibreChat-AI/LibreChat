import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { request, QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  ConversationListResponse,
  TChatProject,
  TConversation,
} from 'librechat-data-provider';
import ProjectWorkspace from '../ProjectWorkspace';
import { stubStartupConfig } from 'test/requests';
import store from '~/store';

jest.mock('@librechat/client', () => ({
  ...jest.requireActual('@librechat/client'),
  useToastContext: () => ({ showToast: jest.fn() }),
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));

jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => ({ loaded: true, canUse: true, canCreate: true }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, options?: { shared?: string; role?: string }) =>
    options?.role ? `${options.shared} ${options.role}` : key,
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
jest.mock('~/components/Sharing', () => ({
  GenericGrantAccessDialog: ({
    resourceDbId,
    sharedWith,
    onGrantAccess,
  }: {
    resourceDbId: string;
    sharedWith?: number;
    onGrantAccess: () => void;
  }) => (
    <button type="button" data-shared-with={sharedWith} onClick={onGrantAccess}>
      {`share ${resourceDbId}`}
    </button>
  ),
}));
jest.mock('../ProjectSettingsDialog', () => () => null);
jest.mock(
  '../ProjectInstructionsDialog',
  () =>
    ({ open }: { open: boolean }) =>
      open ? <div data-testid="instructions-dialog" /> : null,
);
jest.mock('../ProjectResources', () => () => null);
jest.mock('../SharedChats', () => () => null);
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

let go: (path: string) => void = () => undefined;
function Navigator() {
  go = useNavigate();
  return null;
}

const renderWorkspace = (client = createQueryClient()) =>
  render(
    <QueryClientProvider client={client}>
      <RecoilRoot initializeState={({ set }) => set(store.queriesEnabled, true)}>
        <MemoryRouter initialEntries={['/workspace/projects/proj-1']}>
          <Navigator />
          <Routes>
            <Route path="/workspace/projects/:projectId" element={<ProjectWorkspace />} />
            <Route path="/workspace/projects" element={<div data-testid="all-projects-route" />} />
          </Routes>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );

describe('ProjectWorkspace', () => {
  let getSpy: jest.SpyInstance;
  let configSpy: jest.SpyInstance;
  let projectRequests: URL[];
  let convoRequests: URL[];
  let handleProjectRequest: (url: URL) => Promise<TChatProject>;
  let handleConvosRequest: (url: URL) => Promise<ConversationListResponse>;
  let handleOtherRequest: (url: URL) => Promise<TChatProject>;

  beforeEach(() => {
    projectRequests = [];
    convoRequests = [];
    handleProjectRequest = async () => sampleProject;
    handleOtherRequest = async () => ({ ...sampleProject, _id: 'proj-2', permissions: 1 });
    handleConvosRequest = async () => ({ conversations: [], nextCursor: null });

    configSpy = stubStartupConfig({ ragEnabled: false, projects: {} });
    getSpy = jest.spyOn(request, 'get').mockImplementation(async (rawUrl: string) => {
      const parsed = new URL(rawUrl, 'http://localhost');
      if (parsed.pathname === '/api/agents/chat/active') {
        return { activeJobIds: [] };
      }
      if (parsed.pathname === '/api/projects/proj-2') {
        return handleOtherRequest(parsed);
      }
      if (parsed.pathname === '/api/projects/proj-1') {
        projectRequests.push(parsed);
        return handleProjectRequest(parsed);
      }
      if (parsed.pathname === '/api/convos') {
        convoRequests.push(parsed);
        return handleConvosRequest(parsed);
      }
      return {};
    });
  });

  afterEach(() => {
    getSpy.mockRestore();
    configSpy.mockRestore();
  });

  it('formats large conversationCount in the chats heading', async () => {
    renderWorkspace();
    expect(await screen.findByRole('heading', { name: /com_ui_chats/ })).toHaveTextContent('1,284');
  });

  describe('when another request about the open project is refused', () => {
    const failure = (status: number) =>
      Object.assign(new Error('refused'), { isAxiosError: true, response: { status } });

    const refuse = async (client: QueryClient, status: number) => {
      await act(async () => {
        await client
          .fetchQuery([QueryKeys.projectFiles, 'proj-1'], () => Promise.reject(failure(status)))
          .catch(() => undefined);
      });
    };

    const open = async () => {
      const client = createQueryClient();
      renderWorkspace(client);
      await screen.findByRole('heading', { name: 'Architecture' });
      return client;
    };

    it('says the project is not found once its lookup says so', async () => {
      const client = await open();
      handleProjectRequest = () => Promise.reject(failure(404));
      await refuse(client, 404);
      expect(await screen.findByText('com_ui_project_not_found')).toBeInTheDocument();
      expect(screen.queryByRole('heading', { name: 'Architecture' })).not.toBeInTheDocument();
    });

    it('holds the page only for a dialog of the project on screen', async () => {
      const client = await open();
      act(() => go('/workspace/projects/proj-2'));
      await waitFor(() => expect(client.getQueryData(['project', 'proj-2'])).toBeDefined());
      act(() => go('/workspace/projects/proj-1'));
      handleOtherRequest = () => Promise.reject(failure(404));
      fireEvent.click(screen.getByRole('button', { name: 'com_ui_project_edit_instructions' }));
      expect(screen.getByTestId('instructions-dialog')).toBeInTheDocument();

      act(() => go('/workspace/projects/proj-2'));

      expect(await screen.findByText('com_ui_project_not_found')).toBeInTheDocument();
    });

    it('asks for the chat lists again, where released chats now belong', async () => {
      const client = await open();
      const key = [QueryKeys.allConversations, { projectId: 'unassigned' }];
      client.setQueryData(key, { pages: [], pageParams: [] });
      handleProjectRequest = () => Promise.reject(failure(404));
      await refuse(client, 404);
      await waitFor(() => expect(client.getQueryState(key)?.isInvalidated).toBe(true));
    });

    it('drops the editing controls of someone made a viewer', async () => {
      handleProjectRequest = async () => ({ ...sampleProject, permissions: 3 });
      const client = await open();
      handleProjectRequest = async () => ({ ...sampleProject, permissions: 1 });
      await refuse(client, 403);
      await waitFor(() =>
        expect(
          screen.queryByRole('button', { name: 'com_ui_project_settings' }),
        ).not.toBeInTheDocument(),
      );
    });

    it('keeps the project when the server fails', async () => {
      const client = await open();
      handleProjectRequest = () => Promise.reject(failure(404));
      await refuse(client, 500);
      expect(screen.getByRole('heading', { name: 'Architecture' })).toBeInTheDocument();
      expect(projectRequests).toHaveLength(1);
    });
  });

  describe('by what the person may do', () => {
    const shared = {
      ...sampleProject,
      description: '',
      instructions: 'Be brief.',
      conversationCount: undefined,
      owner: 'Olga',
      instructionsEditor: 'Edgar',
      instructionsAt: '2026-11-20T10:00:00.000Z',
    };
    const settings = () => screen.queryByRole('button', { name: 'com_ui_project_settings' });
    const instructions = () =>
      screen.queryByRole('button', { name: 'com_ui_project_edit_instructions' });

    it('lets the owner share and change it', async () => {
      handleProjectRequest = async () => ({ ...sampleProject, permissions: 15 });
      renderWorkspace();
      expect(await screen.findByRole('button', { name: 'share proj-1' })).toBeInTheDocument();
      expect(settings()).toBeInTheDocument();
      expect(instructions()).toBeInTheDocument();
      expect(screen.queryByText(/com_ui_project_shared_by/)).not.toBeInTheDocument();
    });

    it('hands on how many it is shared with, and reads that again after a change', async () => {
      let sharedWith = 2;
      handleProjectRequest = async () => ({ ...sampleProject, permissions: 15, sharedWith });
      renderWorkspace();
      const share = await screen.findByRole('button', { name: 'share proj-1' });
      expect(share).toHaveAttribute('data-shared-with', '2');
      sharedWith = 3;
      fireEvent.click(share);
      await waitFor(() => expect(share).toHaveAttribute('data-shared-with', '3'));
      expect(getSpy.mock.calls.flat()).not.toContainEqual(expect.stringContaining('permissions'));
    });

    it('says that it is shared when the name of its owner is not known', async () => {
      handleProjectRequest = async () => ({ ...shared, owner: '', permissions: 1 });
      renderWorkspace();
      expect(
        await screen.findByText('com_ui_project_shared_with_you com_ui_role_viewer'),
      ).toBeVisible();
    });

    it('keeps everything but sharing on a server from before it', async () => {
      renderWorkspace();
      await screen.findByRole('heading', { name: /com_ui_chats/ });
      expect(settings()).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'share proj-1' })).not.toBeInTheDocument();
    });

    it('lets an editor change it, not share it', async () => {
      handleProjectRequest = async () => ({ ...shared, permissions: 3 });
      renderWorkspace();
      expect(await screen.findByText(/com_ui_project_shared_by.*com_ui_role_editor/)).toBeVisible();
      expect(settings()).toBeInTheDocument();
      expect(instructions()).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'share proj-1' })).not.toBeInTheDocument();
    });

    it('lets a viewer read it and see who wrote the instructions', async () => {
      handleProjectRequest = async () => ({ ...shared, permissions: 1 });
      renderWorkspace();
      expect(await screen.findByText(/com_ui_project_shared_by.*com_ui_role_viewer/)).toBeVisible();
      expect(screen.getByText('Be brief.')).toBeVisible();
      expect(screen.getByText('com_ui_project_instructions_changed')).toBeVisible();
      expect(settings()).not.toBeInTheDocument();
      expect(instructions()).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'com_ui_project_add_description' }),
      ).not.toBeInTheDocument();
    });
  });

  it('shows a retryable load error on HTTP 500 instead of Project not found and recovers on Retry', async () => {
    let failInitial = true;
    handleProjectRequest = async () => {
      if (failInitial) {
        throw { response: { status: 500 } };
      }
      return sampleProject;
    };

    renderWorkspace();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_project_load_error');
    expect(screen.queryByText('com_ui_project_not_found')).not.toBeInTheDocument();

    failInitial = false;
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByRole('heading', { name: /com_ui_chats/ })).toHaveTextContent('1,284');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(projectRequests).toHaveLength(2);
  });

  it('shows Project not found on HTTP 404', async () => {
    handleProjectRequest = async () => {
      throw { response: { status: 404 } };
    };

    renderWorkspace();

    expect(await screen.findByText('com_ui_project_not_found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });

  it('shows a retryable chat list error instead of empty state when project chats fail and recovers on Retry', async () => {
    let failInitial = true;
    handleConvosRequest = async () => {
      if (failInitial) {
        throw { response: { status: 500 } };
      }
      return {
        conversations: [
          {
            conversationId: 'c-recovered',
            title: 'Recovered Chat',
            endpoint: 'openAI',
            updatedAt: '2026-12-01T10:00:00.000Z',
            createdAt: '2026-12-01T10:00:00.000Z',
          } as TConversation,
        ],
        nextCursor: null,
      };
    };

    renderWorkspace();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_chats_load_error');
    expect(screen.queryByText('com_ui_no_project_chats')).not.toBeInTheDocument();

    failInitial = false;
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByText('Recovered Chat')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(convoRequests).toHaveLength(2);
  });

  it('keeps loaded chats and retries only the failed cursor page when chat pagination fails', async () => {
    let failPage2 = true;
    handleConvosRequest = async (url) => {
      const cursor = url.searchParams.get('cursor');
      if (!cursor) {
        return {
          conversations: [
            {
              conversationId: 'c-page-1',
              title: 'Page 1 Chat',
              endpoint: 'openAI',
              updatedAt: '2026-12-01T10:00:00.000Z',
              createdAt: '2026-12-01T10:00:00.000Z',
            } as TConversation,
          ],
          nextCursor: 'chat-page-2',
        };
      }
      if (failPage2) {
        throw { response: { status: 500 } };
      }
      return {
        conversations: [
          {
            conversationId: 'c-page-2',
            title: 'Page 2 Chat',
            endpoint: 'openAI',
            updatedAt: '2026-11-30T10:00:00.000Z',
            createdAt: '2026-11-30T10:00:00.000Z',
          } as TConversation,
        ],
        nextCursor: null,
      };
    };

    renderWorkspace();

    expect(await screen.findByText('Page 1 Chat')).toBeInTheDocument();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('com_ui_chats_load_error');
    expect(screen.getByText('Page 1 Chat')).toBeInTheDocument();
    expect(convoRequests).toHaveLength(2);
    expect(convoRequests[0].searchParams.get('cursor')).toBeNull();
    expect(convoRequests[1].searchParams.get('cursor')).toBe('chat-page-2');

    failPage2 = false;
    fireEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));

    expect(await screen.findByText('Page 2 Chat')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(convoRequests).toHaveLength(3);
    expect(convoRequests[2].searchParams.get('cursor')).toBe('chat-page-2');
  });

  it('omits sentinel 1970 timestamps and bogus 1970 date headers in ProjectChatList', async () => {
    handleConvosRequest = async () => ({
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
    });

    renderWorkspace();

    expect(await screen.findByText('Epoch Chat')).toBeInTheDocument();
    expect(screen.queryByText(/1970/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Invalid Date/)).not.toBeInTheDocument();
  });

  it('gives Tab to the chats and not to the list that scrolls them', async () => {
    handleConvosRequest = async () => ({
      conversations: [
        { conversationId: 'c-tab', title: 'Reachable Chat', endpoint: 'openAI' } as TConversation,
      ],
      nextCursor: null,
    });
    const user = userEvent.setup();

    renderWorkspace();

    const row = await screen.findByRole('button', { name: /Reachable Chat/ });
    const list = screen.getByRole('grid', { name: 'com_ui_chats' });
    const reached: Element[] = [];
    for (let stop = 0; stop < 30 && !reached.includes(row); stop++) {
      await user.tab();
      if (document.activeElement) {
        reached.push(document.activeElement);
      }
    }

    expect(reached).toContain(row);
    expect(reached).not.toContain(list);
  });
});
