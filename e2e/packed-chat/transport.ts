import { createChatBackend } from '@librechat/chat';
import type { TMessage } from '@librechat/chat';
import { EModelEndpoint } from '@librechat/chat/host';

const chatId = 'fixture-chat';
const endpoint = EModelEndpoint.agents;

export async function cycle(): Promise<Pick<TMessage, 'messageId' | 'conversationId' | 'content'>> {
  const transport = createChatBackend({
    baseUrl: `${window.location.origin}/deployment/`,
    headers: () => ({
      Authorization: 'Bearer fixture-token',
      'X-Tenant': 'fixture-tenant',
      'content-type': 'text/plain',
      'x-librechat-generation-protocol': '1',
    }),
  });
  const [history, agents, messages, models] = await Promise.all([
    transport.listConversations(),
    transport.listAgents(),
    transport.loadMessages(chatId),
    transport.listModels(endpoint),
  ]);
  if (
    history.conversations[0]?.conversationId !== chatId ||
    agents.data[0]?.id !== 'fixture-agent' ||
    messages[0]?.text !== 'Prior reply' ||
    models.agents?.[0] !== 'fixture-model'
  ) {
    throw new Error('Session data missing');
  }
  const result = await transport.sendMessages({
    trigger: 'submit-message',
    chatId,
    payload: {
      endpoint,
      conversationId: chatId,
      text: 'Hello',
      isContinued: false,
      isTemporary: false,
    },
  });
  if (result.status !== 'stream') throw new Error('Start did not open a stream');
  const { stream } = result;
  const first = await stream[Symbol.asyncIterator]().next();
  if (first.value?.type !== 'text' || first.value.data.text !== 'Hello')
    throw new Error('Live payload missing');
  stream.close();
  const resumed = await transport.reconnectToStream({
    chatId,
    generationCreatedAt: stream.generationCreatedAt,
  });
  if (!resumed?.resumed) throw new Error('Resume did not reattach');
  const events = resumed[Symbol.asyncIterator]();
  const replay = await events.next();
  if (replay.value?.type !== 'sync' || replay.value.data.conversationId !== chatId)
    throw new Error('Replay missing');
  const aborted = await transport.abort({
    chatId,
    endpoint,
    streamId: resumed.streamId,
    generationCreatedAt: resumed.generationCreatedAt,
  });
  if (!aborted.success) throw new Error('Abort rejected');
  const final = await events.next();
  resumed.close();
  if (final.value?.type !== 'final' || final.value.data.terminalStatus !== 'aborted')
    throw new Error('Abort frame missing');
  const { responseMessage } = final.value.data;
  if (!responseMessage?.messageId || !responseMessage.conversationId || !responseMessage.content) {
    throw new Error('Backend reply missing');
  }
  return {
    messageId: responseMessage.messageId,
    conversationId: responseMessage.conversationId,
    content: responseMessage.content,
  };
}
