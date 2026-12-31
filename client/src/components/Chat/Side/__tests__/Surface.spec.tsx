import { useRef, useSyncExternalStore } from 'react';
import { dataService } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SideChatSurfaceProps } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { PrivateText } from '~/components/Chat/Messages/PrivateText';
import SideChatSurface from '~/components/Chat/Side/Surface';

let mockOwnerId = 'owner';
let mockTenantId = 'tenant-a';

jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: { id: mockOwnerId, tenantId: mockTenantId } }),
}));

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

jest.mock('~/Providers/ComposerPreferencesContext', () => ({
  useComposerPreferences: () => ({
    enterToSend: true,
    autoSendText: -1,
    speechSettingsInitialized: true,
  }),
}));

jest.mock('~/Providers/ChatSettingsContext', () => ({
  useChatSettings: () => ({ saveDrafts: false }),
}));

jest.mock('~/hooks/Chat/target', () => ({
  __esModule: true,
  default: () => ({
    ready: true,
    pending: false,
    failed: false,
    denied: false,
    missing: false,
    retry: jest.fn(),
  }),
}));

jest.mock('~/components/Chat/Input/Files/DragDropWrapper', () => ({
  __esModule: true,
  default: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

jest.mock('~/components/Chat/Input/ChatForm', () => ({
  __esModule: true,
  default: () => <div data-testid="side-chat-form" />,
}));

jest.mock('~/components/Chat/Messages/Content/MessageContent', () => ({
  DisplayMessage: ({ text, message }: { text: string; message: TMessage }) => (
    <div data-testid={`msg-${message.messageId}`} data-canonical={message.text}>
      {text}
    </div>
  ),
}));

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: { getOwnerMessageTexts: jest.fn() },
}));

const load = dataService.getOwnerMessageTexts as jest.Mock;

function createStore(initial: TMessage[]) {
  let messages = initial;
  let revision = 0;
  const listeners = new Set<() => void>();
  return {
    getMessages: () => messages,
    getMessagesRevision: () => revision,
    subscribeMessages: (onChange: () => void) => {
      listeners.add(onChange);
      return () => {
        listeners.delete(onChange);
      };
    },
    push: (next: TMessage[]) => {
      messages = next;
      revision += 1;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

const ordinaryMessage: TMessage = Object.freeze({
  messageId: 'side-msg-0',
  conversationId: 'side-convo-1',
  isCreatedByUser: true,
  text: 'Ordinary side message.',
}) as TMessage;

const firstProtected: TMessage = Object.freeze({
  messageId: 'side-msg-1',
  conversationId: 'side-convo-1',
  isCreatedByUser: true,
  text: 'Contact [EMAIL_1_side1] about Tuesday.',
  privacyRevision: 'rev-1',
}) as TMessage;

const secondProtected: TMessage = Object.freeze({
  messageId: 'side-msg-2',
  conversationId: 'side-convo-1',
  isCreatedByUser: true,
  text: 'Copy [EMAIL_1_side2] on the notes.',
  privacyRevision: 'rev-2',
}) as TMessage;

let nextMountId = 0;

function renderSurface(
  store: ReturnType<typeof createStore>,
  options: { conversationId?: string; isSubmitting?: boolean } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const conversationId = options.conversationId ?? 'side-convo-1';
  const contract = {
    index: 3,
    messagesKey: conversationId,
    conversation: { conversationId },
    setConversation: jest.fn(),
    ask: jest.fn(() => true),
    isSubmitting: options.isSubmitting ?? false,
    getMessages: store.getMessages,
    getMessagesRevision: store.getMessagesRevision,
    subscribeMessages: store.subscribeMessages,
  } as unknown as SideChatSurfaceProps['contract'];

  function Thread() {
    const instanceId = useRef<string>();
    if (instanceId.current == null) {
      nextMountId += 1;
      instanceId.current = `mount-${nextMountId}`;
    }
    useSyncExternalStore(store.subscribeMessages, store.getMessagesRevision);
    const list = store.getMessages();
    return (
      <div data-testid="side-thread" data-instance={instanceId.current}>
        {list
          .filter((message) => Boolean(message.privacyRevision))
          .map((message) => (
            <PrivateText key={message.messageId} message={message} />
          ))}
      </div>
    );
  }

  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <SideChatSurface
        contract={contract}
        ready={true}
        handedText={undefined}
        handoffKey="side-convo-1"
        onHandedTextTaken={() => undefined}
        onDraftTaken={() => undefined}
        draft=""
        onDraftChange={() => undefined}
        clearsFooter={false}
        focusWhenReady={false}
      >
        <Thread />
      </SideChatSurface>
    </QueryClientProvider>
  );

  const view = render(tree());
  return { ...view, rerenderTree: () => view.rerender(tree()) };
}

beforeEach(() => {
  mockOwnerId = 'owner';
  mockTenantId = 'tenant-a';
  nextMountId = 0;
  load.mockReset();
});

describe('SideChatSurface owner text', () => {
  it('restores the writer original in the side chat and updates when new protected messages arrive', async () => {
    const store = createStore([firstProtected]);
    load.mockImplementation(async (_conversationId: string, messageIds: string[]) => ({
      messages: messageIds
        .map((id) => {
          if (id === firstProtected.messageId) {
            return {
              messageId: firstProtected.messageId,
              canonicalText: firstProtected.text,
              revision: firstProtected.privacyRevision,
              text: 'Contact alex@example.com about Tuesday.',
            };
          }
          if (id === secondProtected.messageId) {
            return {
              messageId: secondProtected.messageId,
              canonicalText: secondProtected.text,
              revision: secondProtected.privacyRevision,
              text: 'Copy sam@example.com on the notes.',
            };
          }
          return null;
        })
        .filter(Boolean),
    }));

    renderSurface(store);

    expect(await screen.findByText('Contact alex@example.com about Tuesday.')).toBeInTheDocument();
    expect(screen.getByTestId('msg-side-msg-1')).toHaveAttribute(
      'data-canonical',
      firstProtected.text,
    );
    expect(firstProtected.text).toBe('Contact [EMAIL_1_side1] about Tuesday.');
    expect(screen.getByRole('status')).toHaveTextContent('com_ui_private_text_hidden');
    expect(screen.getByRole('status')).not.toHaveTextContent('com_ui_private_text_unavailable');

    await act(async () => {
      store.push([firstProtected, secondProtected]);
    });

    expect(await screen.findByText('Copy sam@example.com on the notes.')).toBeInTheDocument();
  });

  it('recovers via retry after a failed owner-text load and clears originals on account switch', async () => {
    const store = createStore([firstProtected]);
    load.mockRejectedValueOnce(new Error('temporary outage'));
    load.mockResolvedValueOnce({
      messages: [
        {
          messageId: firstProtected.messageId,
          canonicalText: firstProtected.text,
          revision: firstProtected.privacyRevision,
          text: 'Contact alex@example.com about Tuesday.',
        },
      ],
    });
    load.mockResolvedValue({ messages: [] });

    const { rerenderTree } = renderSurface(store);

    const retry = await screen.findByRole('button', { name: 'com_ui_private_text_retry' });
    expect(screen.getByText(firstProtected.text)).toBeInTheDocument();

    fireEvent.click(retry);
    expect(await screen.findByText('Contact alex@example.com about Tuesday.')).toBeInTheDocument();

    mockOwnerId = 'other-user';
    rerenderTree();

    await waitFor(() => {
      expect(screen.queryByText('Contact alex@example.com about Tuesday.')).not.toBeInTheDocument();
    });
    expect(screen.getByText(firstProtected.text)).toBeInTheDocument();
  });

  it('keeps thread state mounted when the first protected message arrives in an ordinary side chat', async () => {
    const store = createStore([ordinaryMessage]);
    load.mockResolvedValue({
      messages: [
        {
          messageId: firstProtected.messageId,
          canonicalText: firstProtected.text,
          revision: firstProtected.privacyRevision,
          text: 'Contact alex@example.com about Tuesday.',
        },
      ],
    });

    renderSurface(store);
    const initialInstance = screen.getByTestId('side-thread').getAttribute('data-instance');

    await act(async () => {
      store.push([ordinaryMessage, firstProtected]);
    });

    expect(await screen.findByText('Contact alex@example.com about Tuesday.')).toBeInTheDocument();
    expect(screen.getByTestId('side-thread').getAttribute('data-instance')).toBe(initialInstance);
  });
});
