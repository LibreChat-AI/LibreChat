/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { EModelEndpoint } from 'librechat-data-provider';
import type { TConversation, TMessage } from 'librechat-data-provider';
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

function show({
  answering = true,
  isSubmitting = false,
  messages = [QUESTION],
}: { answering?: boolean; isSubmitting?: boolean; messages?: TMessage[] } = {}) {
  const useIsAnswering = jest.fn((id?: string | null) => answering && id === CHAT);
  const chat = {
    index: 0,
    isSubmitting,
    latestMessageId: messages[messages.length - 1].messageId,
    conversation: {
      conversationId: CHAT,
      endpoint: EModelEndpoint.agents,
      agent_id: 'agent_1',
    } as TConversation,
  } as ChatContract;
  return render(
    <MessagePartsHostProvider
      host={createMessagePartsHost({
        useAgent: () => ({
          id: 'agent_1',
          name: 'Ada',
          avatar: null,
          provider: 'openAI',
          model: '',
        }),
      })}
    >
      <MessagesHostProvider host={createMessagesHost({ useIsAnswering })}>
        <ChatContext.Provider value={chat}>
          <Answering messages={messages} fullWidth={false} />
        </ChatContext.Provider>
      </MessagesHostProvider>
    </MessagePartsHostProvider>,
  );
}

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
