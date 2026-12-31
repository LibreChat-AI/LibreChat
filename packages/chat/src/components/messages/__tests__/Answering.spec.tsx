/**
 * @jest-environment jsdom
 */
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ContentTypes, EModelEndpoint } from 'librechat-data-provider';
import type { TConversation, TMessage } from 'librechat-data-provider';
import type { MessagesHost } from '../../../react/messages/host';
import type { ChatContract } from '../../../react/chat/contract';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { MessagePartsHostProvider } from '../../../react/host';
import { ChatContext } from '../../../react/chat/context';
import { initEnglish } from '../../../__fixtures__/i18n';
import Answering from '../Answering';

beforeAll(initEnglish);

const CHAT = 'chat-1';
const row = (messageId: string, isCreatedByUser: boolean): TMessage => ({
  messageId,
  isCreatedByUser,
  text: messageId,
  conversationId: CHAT,
  parentMessageId: null,
});
const QUESTION = row('question', true);
const ANSWER = row('answer', false);

type Shown = {
  answering?: boolean;
  isSubmitting?: boolean;
  messages?: TMessage[];
  useAnswer?: MessagesHost['useAnswer'];
  /** The chat's messages, where the list leaves some out. */
  stored?: TMessage[];
};

function tree({
  answering = true,
  isSubmitting = false,
  messages = [QUESTION],
  useAnswer,
  stored = messages,
}: Shown = {}) {
  const useIsAnswering = jest.fn((id?: string | null) => answering && id === CHAT);
  const chat = {
    index: 0,
    isSubmitting,
    latestMessageId: stored[stored.length - 1].messageId,
    getMessages: () => stored,
    conversation: {
      conversationId: CHAT,
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_1',
    } as TConversation,
  } as ChatContract;
  return (
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        renderContentParts: ({ content, isSubmitting: isWriting, isLatestMessage }) => (
          <p>{`${JSON.stringify(content)} ${isWriting && isLatestMessage ? 'writing' : 'done'}`}</p>
        ),
        useAgent: () => ({
          id: 'agent_1',
          name: 'Ada',
          avatar: null,
          provider: 'openAI',
          model: '',
        }),
      })}
    >
      <MessagesHostProvider
        host={createMessagesHost({ useIsAnswering, ...(useAnswer && { useAnswer }) })}
      >
        <ChatContext.Provider value={chat}>
          <Answering messages={messages} fullWidth={false} />
        </ChatContext.Provider>
      </MessagesHostProvider>
    </MessagePartsHostProvider>
  );
}

const show = (props?: Shown) => render(tree(props));

it('shows the author and the waiting dot under a question that is being answered', () => {
  show();
  expect(screen.getByRole('status')).toHaveTextContent('Ada');
  expect(screen.getByRole('img', { name: 'Thinking...' })).toBeInTheDocument();
});

it.each([
  ['no run writes into the chat', { answering: false }],
  ['the page receives an answer itself', { isSubmitting: true }],
  ['the answer is there', { messages: [QUESTION, ANSWER] }],
])('shows nothing when %s', (_when, props) => {
  const { container } = show(props);
  expect(container).toBeEmptyDOMElement();
});

it('shows the answer as it is written, with the time since it was begun', () => {
  const useAnswer = jest.fn(() => ({
    messageId: 'resp_1',
    content: [{ type: ContentTypes.TEXT, text: 'May closed well.' }] as TMessage['content'],
    startedAt: Date.now() - 65_000,
  }));
  show({ useAnswer });
  expect(useAnswer).toHaveBeenCalledWith(QUESTION);
  const row = screen.getByTestId('answering');
  expect(row).toHaveTextContent('May closed well.');
  expect(row).toHaveTextContent('writing');
  expect(row).toContainElement(document.getElementById('resp_1'));
  expect(row).toHaveTextContent(/1m 5s/);
  expect(row).toHaveAttribute('aria-busy', 'true');
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  expect(screen.queryByRole('img', { name: 'Thinking...' })).not.toBeInTheDocument();
});

it('waits as before until the first words come', () => {
  show({ useAnswer: () => ({ messageId: 'resp_1', content: [], startedAt: 1 }) });
  expect(screen.getByRole('status')).toHaveTextContent('Ada');
  expect(screen.getByRole('img', { name: 'Thinking...' })).toBeInTheDocument();
});

it.each([
  ['no run writes into the chat', { answering: false }],
  ['the page receives an answer itself', { isSubmitting: true }],
])('follows nothing when %s', (_when, props) => {
  const useAnswer = jest.fn(() => undefined);
  show({ ...props, useAnswer });
  expect(useAnswer).not.toHaveBeenCalled();
});

const call = (id: string, name: string, output?: string) => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: { id, name, args: '{}', type: 'tool_call', ...(output && { output }) },
});
const approval = (...names: string[]) => ({
  href: '/responses/resp_1/review',
  payload: {
    type: 'tool_approval' as const,
    action_requests: names.map((name, i) => ({ name, arguments: {}, tool_call_id: `call_${i}` })),
    review_configs: [],
  },
});

it('says what the run waits for in place of the calls it waits at, with the page to answer on', () => {
  const content = [
    { type: ContentTypes.TEXT, text: 'I will look.' },
    call('done', 'search', 'found'),
    call('call_0', 'send_mail'),
  ] as TMessage['content'];
  show({ useAnswer: () => ({ messageId: 'resp_1', content, waiting: approval('send_mail') }) });
  const row = screen.getByTestId('answering');
  expect(row).toHaveTextContent('I will look.');
  expect(row).toHaveTextContent('found');
  expect(row).not.toHaveTextContent('call_0');
  expect(row).toHaveTextContent('done');
  expect(screen.getByRole('status')).toHaveTextContent(/Waiting for your approval\s*send_mail/);
  expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute(
    'href',
    '/responses/resp_1/review',
  );
});

it('says that a run waits for an answer, also before it wrote anything', () => {
  const payload = { type: 'ask_user_question' as const, question: { question: 'Which one?' } };
  show({ useAnswer: () => ({ messageId: 'resp_1', waiting: { payload, href: '/review' } }) });
  expect(screen.getByTestId('answering')).toHaveTextContent('Waiting for your answer');
  expect(screen.queryByRole('img', { name: 'Thinking...' })).not.toBeInTheDocument();
});

it('stands under the question when the list leaves out what the run stored so far', () => {
  const partial = { ...ANSWER, parentMessageId: QUESTION.messageId, unfinished: true };
  const useAnswer = jest.fn(() => undefined);
  show({ messages: [QUESTION], stored: [QUESTION, partial], useAnswer });
  expect(useAnswer).toHaveBeenCalledWith(QUESTION);
});

it('stops the run where the host can, and offers another try after a failure', () => {
  const run = jest.fn();
  const useAnswer = (stop: { isPending: boolean; isError: boolean }) => () => ({
    messageId: 'resp_1',
    content: [{ type: ContentTypes.TEXT, text: 'May' }] as TMessage['content'],
    stop: { run, ...stop },
  });
  const first = show({ useAnswer: useAnswer({ isPending: false, isError: false }) });
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(run).toHaveBeenCalledTimes(1);
  first.unmount();
  const second = show({ useAnswer: useAnswer({ isPending: true, isError: false }) });
  expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled();
  second.unmount();
  show({ useAnswer: useAnswer({ isPending: false, isError: true }) });
  expect(screen.getByRole('button', { name: 'Retry stop' })).toBeEnabled();
});

it('begins anew for the next question, so nothing of a stopped run stays with it', () => {
  const useAnswer = (question: TMessage) => {
    const [first] = useState(question.messageId);
    return {
      messageId: 'resp',
      content: [{ type: ContentTypes.TEXT, text: `to ${first}` }] as TMessage['content'],
    };
  };
  const { rerender } = show({ useAnswer });
  expect(screen.getByTestId('answering')).toHaveTextContent('to question');
  const next = { ...QUESTION, messageId: 'next' };
  rerender(tree({ messages: [QUESTION, ANSWER, next], useAnswer }));
  expect(screen.getByTestId('answering')).toHaveTextContent('to next');
});
