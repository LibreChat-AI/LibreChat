import copy from 'copy-to-clipboard';
import { ToastContext } from '@librechat/client';
import { setTokenHeader } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, fireEvent } from 'test/layout-test-utils';
import { ChatContext } from '~/Providers/ChatContext';
import { AuthContext } from '~/hooks/AuthContext';
import ConvoOptions from '../ConvoOptions';

const mockProjects = jest.fn();
const mockAssign = jest.fn();
jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: {
      ...actual.dataService,
      getAIEndpoints: async () => ({}),
      getStartupConfig: async () => ({}),
      listProjects: () => mockProjects(),
      assignConversationToProject: () => mockAssign(),
    },
  };
});

jest.mock('copy-to-clipboard', () => jest.fn(() => true));

/** The row's real menu, opened; only the server's answers and the clipboard are made up. */
const url = `${window.location.origin}/c/chat-1`;

/** Someone whose role has its defaults, which allow projects. */
const auth = {
  isAuthenticated: true,
  user: { role: 'USER' },
  roles: { USER: { name: 'USER', permissions: {} } },
};

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const showToast = jest.fn();
  const chat = { index: 0, conversation: null, setConversation: jest.fn() };
  const row = (isMounted: boolean) => (
    <QueryClientProvider client={client}>
      <ToastContext.Provider value={{ showToast }}>
        <AuthContext.Provider value={auth as never}>
          <ChatContext.Provider value={chat as never}>
            {isMounted && (
              <ConvoOptions
                conversationId="chat-1"
                chatProjectId={null}
                title="A chat"
                retainView={jest.fn()}
                renameHandler={jest.fn()}
                isPopoverActive={true}
                setIsPopoverActive={jest.fn()}
                isActiveConvo={false}
              />
            )}
          </ChatContext.Provider>
        </AuthContext.Provider>
      </ToastContext.Provider>
    </QueryClientProvider>
  );
  const view = render(row(true));
  return { showToast, removeRow: () => view.rerender(row(false)) };
}

const item = (name: string) => screen.findByRole('menuitem', { name });

describe('ConvoOptions address and project', () => {
  beforeAll(() => setTokenHeader('token'));
  afterAll(() => setTokenHeader(undefined));
  beforeEach(() => mockProjects.mockResolvedValue({ projects: [], nextCursor: null }));

  it('copies the address of the chat', async () => {
    const { showToast } = mount();

    fireEvent.click(await item('Copy link'));

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Link copied. Only you can open it.' }),
      ),
    );
    expect(jest.mocked(copy).mock.calls[0][0]).toBe(url);
  });

  it('opens the chat in a new tab without handing that tab this page', async () => {
    const open = jest.spyOn(window, 'open').mockReturnValue(null);
    mount();

    fireEvent.click(await item('Open in new tab'));

    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener');
  });

  it('confirms a project change that takes the row off its list', async () => {
    mockProjects.mockResolvedValue({
      projects: [{ _id: 'project-1', name: 'Garden' }],
      nextCursor: null,
    });
    let land: (value: unknown) => void = () => undefined;
    mockAssign.mockReturnValue(new Promise((resolve) => (land = resolve)));
    const { showToast, removeRow } = mount();

    fireEvent.click(await item('Change project'));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Garden' }));
    await waitFor(() => expect(mockAssign).toHaveBeenCalled());
    removeRow();
    land({ conversation: { conversationId: 'chat-1', chatProjectId: 'project-1' } });

    await waitFor(() =>
      expect(showToast).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Project assignment updated' }),
      ),
    );
  });
});
