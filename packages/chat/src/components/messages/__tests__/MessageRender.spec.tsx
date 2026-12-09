/**
 * @jest-environment jsdom
 */
import { createContext, useContext } from 'react';
import { render, screen } from '@testing-library/react';
import type { Agent, TConversation, TMessage } from 'librechat-data-provider';
import type { TMessageChatContext } from '../../../react/messages/types';
import { createMessagesHost } from '../../../__fixtures__/messagesHost';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagesHostProvider } from '../../../react/messages/host';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import MessageRender from '../MessageRender';

jest.mock('../HoverButtons', () => ({ __esModule: true, default: () => null }));
jest.mock('../MessageFooter', () => ({ __esModule: true, default: () => null }));

beforeAll(initEnglish);

const agentContext = createContext<Agent | undefined>(undefined);
const partsHost = createMessagePartsHost({
  useAgent: () => useContext(agentContext),
});
const messagesHost = createMessagesHost({
  renderOfficialAgentAdornment: () => <span role="img" aria-label="Official" />,
  renderMessageBody: () => null,
});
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
  latestMessageId: 'assistant-1',
  latestMessageDepth: 0,
  handleContinue: jest.fn(),
  feedbackEnabled: false,
  isSubmitting: false,
};
const message = {
  messageId: 'assistant-1',
  conversationId: conversation.conversationId,
  sender: 'agent_lia',
  isCreatedByUser: false,
  text: 'Done.',
  content: [{ type: 'text', text: 'Done.' }],
  depth: 0,
} as TMessage;
const lia = { id: 'agent_lia', name: 'Lia', is_official: true } as Agent;

describe('MessageRender official agent adornment', () => {
  it('shows the badge for an official agent with a configured sender', () => {
    render(
      <MessagesHostProvider host={messagesHost}>
        <MessagePartsHostProvider host={partsHost}>
          <agentContext.Provider value={lia}>
            <MessageRender
              message={message}
              chatContext={chatContext}
              siblingIdx={0}
              siblingCount={1}
              setSiblingIdx={jest.fn()}
              currentEditId={null}
              setCurrentEditId={jest.fn()}
            />
          </agentContext.Provider>
        </MessagePartsHostProvider>
      </MessagesHostProvider>,
    );

    expect(screen.getByRole('img', { name: 'Official' })).toBeInTheDocument();
  });
});
