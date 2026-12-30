/**
 * @jest-environment jsdom
 */
import { memo, createContext, useContext } from 'react';
import { render, screen, within } from '@testing-library/react';
import { Constants, ContentTypes, ErrorTypes } from 'librechat-data-provider';
import type { Agent, TConversation, TMessage, TMessageContentParts } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { MessagePartsHost, ContentPartsSlotProps } from '../../../react/host';
import type { TMessageChatContext } from '../../../react/messages/types';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import ContentRender from '../ContentRender';

beforeAll(initEnglish);

const mockRenders = { parts: 0 };

/**
 * Memoized like the real parts tree with its default comparator, and rendering the
 * resume header it is handed where a steer would place it.
 */
const MockContentParts = memo(function MockContentParts({
  authorHeader,
}: Pick<ContentPartsSlotProps, 'authorHeader'>) {
  mockRenders.parts += 1;
  return <div data-testid="parts">{authorHeader}</div>;
});

/**
 * Stands in for the agents list: the parts host resolves the agent through context, so the
 * agents list landing re-renders the memoized row without any new props.
 */
const mockAgentContext = createContext<Agent | undefined>(undefined);

const partsHost = {
  useAgent: () => useContext(mockAgentContext),
  useUser: () => undefined,
  useUserTextPreferences: () => ({
    usernameDisplay: false,
    enableUserMsgMarkdown: false,
    collapseLongUserMessages: false,
  }),
  useShowThinking: () => true,
  useAutoExpandTools: () => false,
  renderContentParts: (props: ContentPartsSlotProps) => (
    <MockContentParts authorHeader={props.authorHeader} />
  ),
} as unknown as MessagePartsHost;

const messagesHost = createMessagesHost({
  renderMessageIcon: ({ agent }) => (
    <span data-testid="message-icon" data-agent={agent?.name ?? ''} />
  ),
});

jest.mock('../HoverButtons', () => ({ __esModule: true, default: () => null }));

const conversation = {
  conversationId: 'convo-1',
  endpoint: 'agents',
  agent_id: 'agent_lia',
} as TConversation;

const chatContext: TMessageChatContext = {
  ask: jest.fn(),
  index: 0,
  regenerate: jest.fn(),
  conversation,
  latestMessageId: 'user-1',
  latestMessageDepth: 1,
  handleContinue: jest.fn(),
  feedbackEnabled: false,
  isSubmitting: false,
};

const assistantMessage = {
  messageId: 'assistant-1',
  parentMessageId: 'user-1',
  conversationId: conversation.conversationId,
  sender: 'agent_lia',
  isCreatedByUser: false,
  text: '',
  content: [{ type: 'text', text: 'Done.' }],
  createdAt: '2026-09-17T00:00:00.000Z',
} as TMessage;

const lia = { id: 'agent_lia', name: 'Lia' } as Agent;
const setSiblingIdx = jest.fn();
const setCurrentEditId = jest.fn();

/** Renders one row with no agent resolved yet, and lets the test land the agents list. */
const renderRow = (
  message: TMessage,
  options: { isSubmitting?: boolean; isResuming?: boolean; currentEditId?: string | null } = {},
) => {
  const view = (agent?: Agent): ReactNode => (
    <MessagesHostProvider host={messagesHost}>
      <MessagePartsHostProvider host={partsHost}>
        <mockAgentContext.Provider value={agent}>
          <ContentRender
            message={message}
            chatContext={chatContext}
            isSubmitting={options.isSubmitting}
            isResuming={options.isResuming}
            siblingIdx={0}
            siblingCount={1}
            setSiblingIdx={setSiblingIdx}
            currentEditId={options.currentEditId ?? null}
            setCurrentEditId={setCurrentEditId}
          />
        </mockAgentContext.Provider>
      </MessagePartsHostProvider>
    </MessagesHostProvider>
  );
  const result = render(view());
  return { ...result, resolveAgent: (agent: Agent) => result.rerender(view(agent)) };
};

describe('ContentRender resume author header', () => {
  beforeEach(() => {
    mockRenders.parts = 0;
  });

  it('keeps the parts tree from re-rendering when the agent resolves after paint', () => {
    const { resolveAgent } = renderRow(assistantMessage);
    const partsRendersAtPaint = mockRenders.parts;

    resolveAgent(lia);

    // The row itself did re-render: its own header now names the agent.
    expect(screen.getAllByTestId('message-icon')[0]).toHaveAttribute('data-agent', 'Lia');
    expect(mockRenders.parts).toBe(partsRendersAtPaint);
  });

  it('still restates the resolved author inside the message', () => {
    const { resolveAgent } = renderRow(assistantMessage);
    const parts = screen.getByTestId('parts');
    expect(within(parts).getByRole('heading', { level: 2 })).toHaveTextContent('agent_lia');

    resolveAgent(lia);

    expect(within(parts).getByRole('heading', { level: 2 })).toHaveTextContent('Lia');
    expect(within(parts).getByTestId('message-icon')).toHaveAttribute('data-agent', 'Lia');
  });

  it('hands a user message no resume header', () => {
    renderRow({ ...assistantMessage, messageId: 'user-2', isCreatedByUser: true });

    expect(screen.getByTestId('parts')).toBeEmptyDOMElement();
  });

  it('shows one content-filter notice under a filtered assistant reply', () => {
    renderRow({ ...assistantMessage, finish_reason: 'content_filter' });

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent('This response was stopped by a content filter.');
  });
});

describe('ContentRender unfinished notice', () => {
  const incompleteCopy =
    'This response stopped before it finished. Regenerate it or send a new message.';

  it.each([
    ['before the first word', []],
    ['after only a thinking part', [{ type: ContentTypes.THINK, think: 'Weighing options' }]],
    [
      'during a tool call',
      [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: { id: 'tc-1', name: 'search', args: '{}', runStepStatus: 'cancelled' },
        },
      ],
    ],
    ['after some text', [{ type: ContentTypes.TEXT, text: 'Partial answer' }]],
  ])('shows one unfinished notice when stopped %s', (_label, content) => {
    renderRow({
      ...assistantMessage,
      unfinished: true,
      error: false,
      content: content as TMessageContentParts[],
    });

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(incompleteCopy);
  });

  it('reads "Stopped" in place of the notice when a person stopped it before the first word', () => {
    renderRow({ ...assistantMessage, unfinished: true, finish_reason: 'cancelled', content: [] });

    expect(screen.getByRole('status')).toHaveTextContent('Stopped');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('never shows the unfinished notice while running, resuming after reload, or editing', () => {
    const stopped = { ...assistantMessage, unfinished: true, content: [] };

    const { unmount: unmountSubmitting } = renderRow(stopped, { isSubmitting: true });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountSubmitting();

    const { unmount: unmountResuming } = renderRow(stopped, { isResuming: true });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountResuming();

    renderRow(stopped, { currentEditId: stopped.messageId });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows only one notice for step limit, content filter, error, or waiting question', () => {
    const { unmount: unmountLimit } = renderRow({
      ...assistantMessage,
      unfinished: true,
      finish_reason: String(Constants.TOOL_CALL_LIMIT_FINISH_REASON),
    });
    expect(screen.getByText('Reached the tool call limit for this turn')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountLimit();

    const { unmount: unmountFiltered } = renderRow({
      ...assistantMessage,
      unfinished: true,
      finish_reason: 'content_filter',
    });
    const filterAlerts = screen.getAllByRole('alert');
    expect(filterAlerts).toHaveLength(1);
    expect(filterAlerts[0]).toHaveTextContent('This response was stopped by a content filter.');
    unmountFiltered();

    const { unmount: unmountErrorPart } = renderRow({
      ...assistantMessage,
      unfinished: true,
      error: false,
      content: [
        {
          type: ContentTypes.ERROR,
          error: 'Approval expired before a decision was made',
        } as TMessageContentParts,
      ],
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountErrorPart();

    const { unmount: unmountErrorFlag } = renderRow({
      ...assistantMessage,
      unfinished: true,
      error: true,
      content: [],
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountErrorFlag();

    const { unmount: unmountQuestion } = renderRow({
      ...assistantMessage,
      unfinished: true,
      content: [
        {
          type: 'ask_user_question',
          ask_user_question: { actionId: 'act-1', question: 'Proceed?' },
        } as unknown as TMessageContentParts,
      ],
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmountQuestion();

    renderRow({
      ...assistantMessage,
      unfinished: true,
      content: [
        {
          type: ContentTypes.TOOL_CALL,
          tool_call: {
            id: 'tc-2',
            name: 'write_file',
            args: '{}',
            approval: { actionId: 'act-2', allowed_decisions: ['approve', 'reject'] },
          },
        } as unknown as TMessageContentParts,
      ],
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('still shows the unfinished notice when a stopped remote reply carries only a revision note', () => {
    renderRow({
      ...assistantMessage,
      unfinished: true,
      content: [
        {
          type: ContentTypes.ERROR,
          error: JSON.stringify({ type: ErrorTypes.A2A_ANSWER_REVISED }),
        } as TMessageContentParts,
      ],
    });

    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(incompleteCopy);
  });

  it('never shows an unfinished notice on a user message', () => {
    renderRow({
      ...assistantMessage,
      messageId: 'user-unfinished',
      isCreatedByUser: true,
      unfinished: true,
      content: [],
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
