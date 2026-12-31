import { RecoilRoot } from 'recoil';
import userEvent from '@testing-library/user-event';
import { dataService } from 'librechat-data-provider';
import { act, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TProjectChatMessagesResponse } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import ShareView from './ShareView';

jest.mock('~/hooks/useLocalize', () => ({
  __esModule: true,
  default: () => (key: string, options?: object) =>
    options ? `${key} ${Object.values(options).join(' ')}` : key,
}));
jest.mock('~/hooks/AuthContext', () => ({
  ...jest.requireActual('~/hooks/AuthContext'),
  useAuthContext: () => ({ isAuthReady: true }),
}));
jest.mock('~/components/Chat/Surface', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
jest.mock('./MessagesView', () => ({
  __esModule: true,
  default: ({ messagesTree }: { messagesTree: Array<{ text: string }> }) => (
    <p>{messagesTree[0].text}</p>
  ),
}));
/** Its own bundle, which does not see the data service mocked below. */
const mockLink = jest.fn();
let mockLinkState: {
  data?: TProjectChatMessagesResponse;
  error?: unknown;
  isError?: boolean;
  isLoading?: boolean;
  isFetching?: boolean;
  refetch?: jest.Mock;
} | null = null;
jest.mock('librechat-data-provider/react-query', () => ({
  ...jest.requireActual('librechat-data-provider/react-query'),
  useGetSharedMessages: (shareId: string, { enabled }: { enabled: boolean }) => {
    mockLink(shareId, enabled);
    if (mockLinkState != null) {
      return {
        data: enabled ? mockLinkState.data : undefined,
        error: enabled ? mockLinkState.error : null,
        isError: enabled ? mockLinkState.isError === true : false,
        isLoading: enabled ? mockLinkState.isLoading === true : false,
        isFetching: enabled ? mockLinkState.isFetching === true : false,
        refetch: mockLinkState.refetch ?? jest.fn(),
      };
    }
    return { data: enabled ? mockChat : undefined, isLoading: false, isFetching: false };
  },
}));
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getStartupConfig: jest.fn(),
      getSharedStartupConfig: jest.fn(),
      getProjectChat: jest.fn(),
      continueProjectChat: jest.fn(),
      forkSharedConversation: jest.fn(),
    },
  };
});

const api = jest.mocked(dataService);
const mockChat = {
  shareId: 's-1',
  title: 'Plan',
  author: 'Ben',
  mine: false,
  isPublic: false,
  conversationId: 'convo_x',
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
  messages: [
    { messageId: 'm-1', parentMessageId: null, conversationId: 'convo_x', text: 'hello team' },
  ],
} as unknown as TProjectChatMessagesResponse;
const refusal = (status: number) =>
  Object.assign(new Error('refused'), { isAxiosError: true, response: { status, data: {} } });

const open = (path = '/workspace/projects/p-1/chats/s-1') => {
  const router = createMemoryRouter(
    [
      { path: '/workspace/projects/:projectId/chats/:chatId', element: <ShareView /> },
      { path: '/share/:shareId', element: <ShareView /> },
      { path: '/c/:conversationId', element: <p>{'my own chat'}</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RecoilRoot>
        <RouterProvider router={router} />
      </RecoilRoot>
    </QueryClientProvider>,
  );
  return router;
};

beforeEach(() => {
  jest.clearAllMocks();
  api.getProjectChat.mockReset();
  mockLinkState = null;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const config = { appTitle: 'App' } as Awaited<ReturnType<typeof dataService.getStartupConfig>>;
  api.getStartupConfig.mockResolvedValue(config);
  api.getSharedStartupConfig.mockResolvedValue({ appTitle: 'App' });
  api.getProjectChat.mockResolvedValue(mockChat);
});

it('shows a chat shared with a project, asking nothing of the link routes', async () => {
  open();
  expect(await screen.findByText('hello team')).toBeInTheDocument();
  expect(screen.getByText('com_ui_project_shared_by Ben')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'com_ui_project_chat_back' })).toHaveAttribute(
    'href',
    '/workspace/projects/p-1',
  );
  expect(api.getProjectChat).toHaveBeenCalledWith('p-1', 's-1');
  expect(mockLink).not.toHaveBeenCalledWith(expect.anything(), true);
  expect(api.getSharedStartupConfig).not.toHaveBeenCalled();
});

it('continues it in a chat of the reader, in the project', async () => {
  api.continueProjectChat.mockResolvedValue({
    conversation: { conversationId: 'mine', chatProjectId: 'p-1' },
    messages: [],
  } as unknown as Awaited<ReturnType<typeof dataService.continueProjectChat>>);
  open();
  await userEvent.click(
    await screen.findByRole('button', { name: 'com_ui_project_chat_continue' }),
  );
  expect(await screen.findByText('my own chat')).toBeInTheDocument();
  expect(api.continueProjectChat).toHaveBeenCalledWith({
    projectId: 'p-1',
    chatId: 's-1',
    targetMessageIndex: 0,
    shareRevision: mockChat.updatedAt,
  });
  expect(api.forkSharedConversation).not.toHaveBeenCalled();
});

it('takes the chat off the screen when it turns out to be gone', async () => {
  api.continueProjectChat.mockRejectedValue(refusal(404));
  open();
  const action = await screen.findByRole('button', { name: 'com_ui_project_chat_continue' });
  api.getProjectChat.mockRejectedValue(refusal(404));
  await userEvent.click(action);
  expect(await screen.findByText('com_ui_project_chat_gone')).toBeInTheDocument();
  expect(screen.queryByText('hello team')).not.toBeInTheDocument();
});

it('tells an outage from a refusal', async () => {
  api.getProjectChat.mockRejectedValueOnce(refusal(500));
  open();
  expect(await screen.findByText('com_ui_project_chat_open_error')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'com_ui_retry' }));
  expect(await screen.findByText('hello team')).toBeInTheDocument();
});

it('still opens a link as before', async () => {
  open('/share/link-1');
  expect(await screen.findByText('hello team')).toBeInTheDocument();
  expect(screen.queryByText(/com_ui_project_/)).not.toBeInTheDocument();
  await waitFor(() => expect(api.getSharedStartupConfig).toHaveBeenCalledWith('link-1'));
  expect(api.getProjectChat).not.toHaveBeenCalled();
});

it.each([404, 403])(
  'shows unavailable without Retry for a public link returning %i',
  async (status) => {
    mockLinkState = { isError: true, error: refusal(status) };
    open('/share/expired-link');
    expect(await screen.findByText('com_ui_shared_link_not_found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'com_ui_retry' })).not.toBeInTheDocument();
    expect(screen.queryByText('hello team')).not.toBeInTheDocument();
  },
);

it('keeps focus on keyboard retry across a failed attempt, then recovers on success', async () => {
  api.getProjectChat
    .mockRejectedValueOnce(refusal(500))
    .mockRejectedValueOnce(refusal(500))
    .mockResolvedValueOnce(mockChat);
  open();
  const retry = await screen.findByRole('button', { name: 'com_ui_retry' });
  retry.focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(api.getProjectChat).toHaveBeenCalledTimes(2));
  const retryAgain = await screen.findByRole('button', { name: 'com_ui_retry' });
  expect(retryAgain).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(await screen.findByText('hello team')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('clears the error immediately when navigating to another shared chat', async () => {
  api.getProjectChat
    .mockRejectedValueOnce(refusal(500))
    .mockResolvedValueOnce({ ...mockChat, shareId: 's-2' });
  const router = open('/workspace/projects/p-1/chats/s-1');
  expect(await screen.findByText('com_ui_project_chat_open_error')).toBeInTheDocument();
  await act(async () => {
    await router.navigate('/workspace/projects/p-1/chats/s-2');
  });
  expect(await screen.findByText('hello team')).toBeInTheDocument();
  expect(screen.queryByText('com_ui_project_chat_open_error')).not.toBeInTheDocument();
});
