import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import userEvent from '@testing-library/user-event';
import { PermissionBits, dataService } from 'librechat-data-provider';
import { render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TChatProject, TProjectChat, TProjectChatStatus } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import SharedChats from '../SharedChats';
import ShareChat from '../ShareChat';

const mockAccess = { loaded: true, canUse: true, canCreate: true, canShareChats: true };
jest.mock('~/hooks/Roles/useProjectsAccess', () => ({
  __esModule: true,
  default: () => mockAccess,
}));
/** Filing a chat is refused while nobody is signed in. */
jest.mock('~/utils/session', () => ({
  ...jest.requireActual('~/utils/session'),
  getSessionPrincipal: () => 'user-1',
}));
jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string, options?: object) =>
    options ? `${key} ${Object.values(options).join(' ')}` : key,
}));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      listProjects: jest.fn(),
      getProjectById: jest.fn(),
      getProjectChatStatus: jest.fn(),
      shareProjectChat: jest.fn(),
      stopProjectChat: jest.fn(),
      listProjectChats: jest.fn(),
      assignConversationToProject: jest.fn(),
    },
  };
});

const api = jest.mocked(dataService);
const at = '2026-12-20T10:00:00.000Z';
const team: TChatProject = {
  _id: 'p-1',
  name: 'Launch',
  createdAt: at,
  permissions: 15,
  sharedWith: 2,
};
const chat: TProjectChat = {
  chatId: 's-1',
  projectId: 'p-1',
  title: 'Plan',
  files: true,
  createdAt: at,
  updatedAt: at,
};
const status: TProjectChatStatus = {
  projectId: 'p-1',
  temporary: false,
  messages: 4,
  files: 2,
  tools: ['web_search'],
  canIncludeFiles: true,
  shared: null,
};
const refusal = (code: string, status = 409) =>
  Object.assign(new Error(code), {
    isAxiosError: true,
    response: { status, data: { code } },
  });

const show = (ui: ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrap = (node: ReactElement) => (
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <MemoryRouter>{node}</MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const view = render(wrap(ui));
  return { ...view, rerender: (next: ReactElement) => view.rerender(wrap(next)) };
};
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  Object.assign(mockAccess, { canUse: true, canShareChats: true });
  api.getProjectById.mockResolvedValue(team);
  api.listProjects.mockResolvedValue({ projects: [team], nextCursor: null });
  api.getProjectChatStatus.mockResolvedValue(status);
  api.shareProjectChat.mockResolvedValue(chat);
  api.stopProjectChat.mockResolvedValue({ chatId: 's-1' });
});

describe('ShareChat', () => {
  it('says who reads what, and shares the branch on screen without its files if asked to', async () => {
    show(<ShareChat conversationId="c-1" resolveTarget={async () => 'm-9'} />);

    expect(await screen.findByText('com_ui_project_chat_audience Launch')).toBeInTheDocument();
    expect(screen.getByText(/com_ui_project_chat_messages 4/)).toHaveTextContent(
      'com_ui_project_chat_tools com_ui_tool_name_web_search',
    );
    await userEvent.click(screen.getByRole('switch', { name: 'com_ui_project_chat_files 2' }));
    await userEvent.click(button('com_ui_project_chat_share'));

    await waitFor(() =>
      expect(api.shareProjectChat.mock.calls[0][0]).toEqual({
        projectId: 'p-1',
        conversationId: 'c-1',
        targetMessageId: 'm-9',
        files: false,
      }),
    );
    expect(api.assignConversationToProject).not.toHaveBeenCalled();
  });

  it('says so when nobody else can open the project yet', async () => {
    api.getProjectById.mockResolvedValue({ ...team, sharedWith: 0 });
    show(<ShareChat conversationId="c-1" />);
    expect(await screen.findByText('com_ui_project_chat_audience_owner')).toBeInTheDocument();
  });

  it('updates and ends a shared chat', async () => {
    api.getProjectChatStatus.mockResolvedValue({
      ...status,
      shared: { ...chat, files: false, newer: 3 },
    });
    show(<ShareChat conversationId="c-1" targetMessageId="m-2" />);

    expect(await screen.findByText('com_ui_project_chat_newer 3')).toBeInTheDocument();
    expect(screen.getByRole('switch')).not.toBeChecked();
    await userEvent.click(button('com_ui_update'));
    await waitFor(() =>
      expect(api.shareProjectChat.mock.calls[0][0]).toMatchObject({
        targetMessageId: 'm-2',
        files: false,
      }),
    );

    await userEvent.click(button('com_ui_project_chat_stop'));
    await waitFor(() =>
      expect(api.stopProjectChat.mock.calls[0][0]).toEqual({ projectId: 'p-1', chatId: 's-1' }),
    );
  });

  it('adds a chat to a project and shares it, and can share again when only that failed', async () => {
    api.getProjectChatStatus.mockResolvedValueOnce({ ...status, projectId: null });
    api.assignConversationToProject.mockResolvedValue({
      conversation: { conversationId: 'c-1', chatProjectId: 'p-1' },
    } as Awaited<ReturnType<typeof dataService.assignConversationToProject>>);
    api.shareProjectChat.mockRejectedValueOnce(refusal('changing'));
    show(<ShareChat conversationId="c-1" />);

    expect(
      await screen.findByRole('button', { name: 'com_ui_project_chat_add_share' }),
    ).toBeDisabled();
    await userEvent.click(await screen.findByRole('combobox', { name: /com_ui_project/ }));
    await userEvent.click(await screen.findByRole('option', { name: 'Launch' }));
    await userEvent.click(button('com_ui_project_chat_add_share'));

    expect(await screen.findByText(/com_ui_project_chat_only_added/)).toHaveTextContent(
      'com_ui_share_target_not_saved',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_project_chat_share' }));
    await waitFor(() => expect(api.shareProjectChat).toHaveBeenCalledTimes(2));
    expect(api.assignConversationToProject).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByText(/com_ui_project_chat_only_added/)).not.toBeInTheDocument(),
    );
  });

  it.each([
    ['a chat that is not shared', status, false],
    ['a chat that is', { ...status, shared: { ...chat, newer: 0 } }, true],
  ])('without the permission, for %s', async (_name, answer, canStop) => {
    mockAccess.canShareChats = false;
    api.getProjectChatStatus.mockResolvedValue(answer);
    const { container } = show(<ShareChat conversationId="c-1" />);
    await waitFor(() => expect(api.getProjectChatStatus).toHaveBeenCalled());
    if (canStop) {
      await screen.findByRole('button', { name: 'com_ui_project_chat_stop' });
      expect(screen.getAllByRole('button')).toHaveLength(1);
    } else {
      expect(container).toBeEmptyDOMElement();
    }
  });

  it('only offers to end a chat whose project the author lost', async () => {
    api.getProjectChatStatus.mockResolvedValue({
      ...status,
      projectId: null,
      shared: { ...chat, detached: true, newer: 0 },
    });
    show(<ShareChat conversationId="c-1" />);
    expect(await screen.findByText('com_ui_project_chat_detached')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toEqual([button('com_ui_project_chat_stop')]);
    expect(api.getProjectById).not.toHaveBeenCalled();
  });

  it('offers nothing for a temporary chat, and a retry when the answer failed', async () => {
    api.getProjectChatStatus.mockResolvedValueOnce({ ...status, temporary: true });
    const { container, unmount } = show(<ShareChat conversationId="c-1" />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();

    api.getProjectChatStatus.mockRejectedValueOnce(refusal('', 500));
    show(<ShareChat conversationId="c-2" />);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_retry' }));
    expect(await screen.findByText('com_ui_project_chat_audience Launch')).toBeInTheDocument();
  });
});

describe('SharedChats', () => {
  const item = {
    chatId: 's-1',
    title: 'Plan',
    author: 'Ben',
    mine: false,
    createdAt: at,
    updatedAt: at,
  };
  const viewer = {
    ...team,
    permissions: PermissionBits.VIEW,
    owner: 'Olga',
    sharedWith: undefined,
  };

  it('lists them with their author, and lets only the author and the owner end one', async () => {
    api.listProjectChats.mockResolvedValue({
      chats: [item, { ...item, chatId: 's-2', title: 'Mine', author: 'Ana', mine: true }],
      nextCursor: null,
    });
    show(<SharedChats project={viewer} />);

    const link = await screen.findByRole('link', { name: /Plan/ });
    expect(link).toHaveAttribute('href', '/workspace/projects/p-1/chats/s-1');
    expect(link).toHaveTextContent('Ben');
    expect(screen.getByRole('link', { name: /Mine/ })).toHaveTextContent('com_ui_you');
    expect(screen.getAllByRole('button')).toEqual([button('com_ui_project_chat_stop_name Mine')]);
  });

  it('ends one after asking', async () => {
    api.listProjectChats.mockResolvedValue({ chats: [item], nextCursor: null });
    show(<SharedChats project={team} />);

    await userEvent.click(
      await screen.findByRole('button', { name: 'com_ui_project_chat_stop_name Plan' }),
    );
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('com_ui_project_chat_stop_theirs');
    expect(api.stopProjectChat).not.toHaveBeenCalled();
    api.listProjectChats.mockResolvedValue({ chats: [], nextCursor: null });
    await userEvent.click(within(dialog).getByRole('button', { name: 'com_ui_project_chat_stop' }));
    await waitFor(() => expect(screen.queryByText('Plan')).not.toBeInTheDocument());
  });

  it.each([
    ['a project with members', team, true, true],
    ['somebody who may not share', team, false, false],
    ['a project nobody else can open', { ...team, sharedWith: 0 }, true, false],
  ])('while there is none, for %s', async (_name, project, canShareChats, hint) => {
    mockAccess.canShareChats = canShareChats;
    api.listProjectChats.mockResolvedValue({ chats: [], nextCursor: null });
    const { container } = show(<SharedChats project={project} />);
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    if (hint) {
      expect(screen.getByText('com_ui_project_chats_empty')).toBeInTheDocument();
    } else {
      expect(container).toBeEmptyDOMElement();
    }
  });

  it('passes over pages whose chats are all gone, without calling the list empty', async () => {
    api.listProjectChats.mockResolvedValueOnce({ chats: [], nextCursor: 'a' });
    api.listProjectChats.mockResolvedValueOnce({ chats: [], nextCursor: 'b' });
    let answer: (page: Awaited<ReturnType<typeof dataService.listProjectChats>>) => void = () => {};
    api.listProjectChats.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    show(<SharedChats project={viewer} />);
    await waitFor(() => expect(api.listProjectChats).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByText('com_ui_project_chats_empty')).not.toBeInTheDocument();
    answer({ chats: [item], nextCursor: null });
    expect(await screen.findByRole('link', { name: /Plan/ })).toBeInTheDocument();
    expect(api.listProjectChats).toHaveBeenCalledTimes(3);
  });

  it('loads more, and shows a failure with a retry', async () => {
    api.listProjectChats.mockRejectedValueOnce(new Error('down'));
    api.listProjectChats.mockResolvedValueOnce({ chats: [item], nextCursor: 'next' });
    api.listProjectChats.mockResolvedValueOnce({
      chats: [{ ...item, chatId: 's-2', title: 'Older' }],
      nextCursor: null,
    });
    show(<SharedChats project={viewer} />);
    expect(await screen.findByText('com_ui_project_chats_error')).toBeInTheDocument();
    await userEvent.click(button('com_ui_retry'));
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_load_more' }));
    expect(await screen.findByRole('link', { name: /Older/ })).toBeInTheDocument();
    expect(api.listProjectChats).toHaveBeenLastCalledWith('p-1', 'next');
  });

  it('keeps loaded chats visible when a later page fails and omits Retry on 403', async () => {
    api.listProjectChats.mockResolvedValueOnce({ chats: [item], nextCursor: 'next' });
    api.listProjectChats.mockRejectedValueOnce(new Error('page-2-down'));
    const view = show(<SharedChats project={viewer} />);
    await userEvent.click(await screen.findByRole('button', { name: 'com_ui_load_more' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_project_chats_error');
    expect(screen.getByRole('link', { name: /Plan/ })).toBeInTheDocument();
    expect(button('com_ui_retry')).toBeInTheDocument();

    api.listProjectChats.mockRejectedValueOnce(
      Object.assign(new Error('forbidden'), { isAxiosError: true, response: { status: 403 } }),
    );
    view.rerender(<SharedChats project={{ ...viewer, _id: 'p-2' }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('com_ui_project_chats_error');
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
  });
});
