import { createChatBackend } from '@librechat/chat';
import { ChatRoot } from '@librechat/chat/host';
import { Markdown } from '@librechat/chat/markdown';
import type { ChatBackend, ChatBackendOptions } from '@librechat/chat';
import type { ChatRootProps } from '@librechat/chat/host';
import type { MarkdownProps } from '@librechat/chat/markdown';
import '@librechat/chat/standalone.css';

const options: ChatBackendOptions = { baseUrl: '/chat', headers: () => ({}) };
export const backend: ChatBackend = createChatBackend(options);
const theme: ChatRootProps['theme'] = { mode: 'dark' };
const reply: MarkdownProps = { content: 'Hello', isLatestMessage: false };
export const preview = (
  <ChatRoot theme={theme}>
    <Markdown {...reply} />
  </ChatRoot>
);

export async function readSession(signal: AbortSignal) {
  const [history, agents, messages] = await Promise.all([
    backend.listConversations(undefined, signal),
    backend.listAgents(undefined, signal),
    backend.loadMessages('conversation', signal),
  ]);
  return {
    conversation: history.conversations[0]?.conversationId,
    agent: agents.data[0]?.id,
    message: messages[0]?.messageId,
  };
}
