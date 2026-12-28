/**
 * @jest-environment jsdom
 */
import { useMemo, useState } from 'react';
import { act, render } from '@testing-library/react';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { Dispatch, SetStateAction } from 'react';
import type { ChatContract } from '../../../react/chat/contract';
import { ChatContext, ResumePendingContext } from '../../../react/chat/context';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import MessageContent from '../MessageContent';

const mockRowRenders = new Map<string, number>();

jest.mock('../HoverButtons', () => ({ __esModule: true, default: () => null }));

jest.mock('../ContentRow', () => ({
  __esModule: true,
  default: ({ message }: { message: { messageId: string } }) => {
    const id = message.messageId;
    mockRowRenders.set(id, (mockRowRenders.get(id) ?? 0) + 1);
    return <div data-testid={`row-${id}`} />;
  },
}));

jest.mock('../useAttachments', () => ({
  __esModule: true,
  default: () => ({ attachments: undefined, searchResults: undefined }),
}));

jest.mock('../useMessageActions', () => ({
  __esModule: true,
  default: ({ chatContext }: { chatContext: { conversation: TConversation } }) => ({
    edit: false,
    index: 0,
    agent: undefined,
    assistant: undefined,
    conversation: chatContext.conversation,
    messageLabel: 'Assistant',
    enterEdit: mockNoop,
    handleContinue: mockNoop,
    handleFeedback: undefined,
    copyToClipboard: mockNoop,
    getCanCopy: () => true,
    regenerateMessage: mockNoop,
    hasConfiguredSender: false,
  }),
}));

const messagesHost = createMessagesHost();

function mockNoop() {}

const conversation = {
  conversationId: 'convo-tail',
  endpoint: 'openAI',
  model: 'gpt-4',
} as TConversation;

function row(messageId: string, parentMessageId: string, depth: number, isCreatedByUser: boolean) {
  return {
    messageId,
    parentMessageId,
    depth,
    isCreatedByUser,
    conversationId: conversation.conversationId,
    sender: isCreatedByUser ? 'User' : 'Assistant',
    text: messageId,
    content: [{ type: 'text', text: messageId }],
    createdAt: '2026-09-30T12:00:00.000Z',
    children: [],
  } as unknown as TMessage;
}

/** Links each row to the next, as the thread index does for the visible path. */
function thread(rows: TMessage[]): TMessage[] {
  return rows.map((message, index) => ({
    ...message,
    children: rows[index + 1] ? [rows[index + 1]] : [],
  }));
}

const settled = [
  row('user-1', '00000000-0000-0000-0000-000000000000', 0, true),
  row('assistant-1', 'user-1', 1, false),
  row('user-2', 'assistant-1', 2, true),
  row('assistant-2', 'user-2', 3, false),
];

type ThreadState = {
  messages: TMessage[];
  latestMessageId: string;
  isSubmitting: boolean;
  isResuming?: boolean;
};

let setThreadState: Dispatch<SetStateAction<ThreadState>> = () => undefined;
const setCurrentEditId = () => undefined;
const setSiblingIdx = () => undefined;
const stableHelpers = {
  ask: jest.fn(),
  regenerate: jest.fn(),
  handleContinue: jest.fn(),
  setAbortScroll: jest.fn(),
  getMessages: jest.fn(),
  setMessages: jest.fn(),
};

function Thread() {
  const [state, setState] = useState<ThreadState>({
    messages: thread(settled),
    latestMessageId: 'assistant-2',
    isSubmitting: false,
  });
  setThreadState = setState;
  const latestMessageDepth = state.messages.find(
    (message) => message.messageId === state.latestMessageId,
  )?.depth;

  const chatHelpers = useMemo(
    () =>
      ({
        ...stableHelpers,
        index: 0,
        conversation,
        abortScroll: false,
        feedbackEnabled: true,
        isSubmitting: state.isSubmitting,
        latestMessageId: state.latestMessageId,
        latestMessageDepth,
      }) as unknown as ChatContract,
    [state.isSubmitting, state.latestMessageId, latestMessageDepth],
  );

  return (
    <MessagesHostProvider host={messagesHost}>
      <ResumePendingContext.Provider value={state.isResuming === true}>
        <ChatContext.Provider value={chatHelpers}>
          {state.messages.map((message) => (
            <MessageContent
              key={message.depth}
              message={message}
              currentEditId={null}
              setCurrentEditId={setCurrentEditId}
              siblingIdx={0}
              siblingCount={1}
              setSiblingIdx={setSiblingIdx}
            />
          ))}
        </ChatContext.Provider>
      </ResumePendingContext.Provider>
    </MessagesHostProvider>
  );
}

function rendersOf(...ids: string[]) {
  return ids.map((id) => mockRowRenders.get(id) ?? 0);
}

describe('message rows across a send', () => {
  beforeEach(() => {
    mockRowRenders.clear();
    render(<Thread />);
    mockRowRenders.clear();
  });

  it('re-renders only the rows entering or leaving the tail when a message is sent', () => {
    act(() => {
      setThreadState(() => ({
        messages: thread([
          ...settled,
          row('user-3', 'assistant-2', 4, true),
          row('assistant-3_', 'user-3', 5, false),
        ]),
        latestMessageId: 'assistant-3_',
        isSubmitting: true,
      }));
    });

    expect(rendersOf('user-1', 'assistant-1', 'user-2')).toEqual([0, 0, 0]);
    expect(rendersOf('assistant-2', 'user-3', 'assistant-3_')).toEqual([1, 1, 1]);
  });

  it('leaves settled rows alone when the streaming id hydrates and the run settles', () => {
    const sent = [
      ...settled,
      row('user-3', 'assistant-2', 4, true),
      row('assistant-3_', 'user-3', 5, false),
    ];
    act(() => {
      setThreadState({
        messages: thread(sent),
        latestMessageId: 'assistant-3_',
        isSubmitting: true,
      });
    });
    mockRowRenders.clear();

    const hydrated = [...sent.slice(0, 5), row('assistant-3', 'user-3', 5, false)];
    act(() => {
      setThreadState({
        messages: thread(hydrated),
        latestMessageId: 'assistant-3',
        isSubmitting: true,
      });
    });
    act(() => {
      setThreadState((current) => ({ ...current, isSubmitting: false }));
    });

    expect(rendersOf('user-1', 'assistant-1', 'user-2', 'assistant-2', 'user-3')).toEqual([
      0, 0, 0, 0, 0,
    ]);
    expect(mockRowRenders.get('assistant-3')).toBeGreaterThan(0);
  });

  it('re-renders only the tail row when a reload resume check settles', () => {
    act(() => {
      setThreadState((current) => ({ ...current, isResuming: true }));
    });
    mockRowRenders.clear();

    act(() => {
      setThreadState((current) => ({ ...current, isResuming: false }));
    });

    expect(rendersOf('user-1', 'assistant-1', 'user-2')).toEqual([0, 0, 0]);
    expect(mockRowRenders.get('assistant-2')).toBe(1);
  });
});
