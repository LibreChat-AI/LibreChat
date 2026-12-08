import { Constants } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';

type Conversation = NonNullable<ServerRequest['resolvedConversation']>;

export async function resolveDeniedChatConversation(
  req: Pick<ServerRequest, 'body' | 'user' | 'resolvedConversation'>,
  find: (id: string, fields: string) => Promise<Conversation | null>,
  persist: boolean,
): Promise<Conversation | null> {
  const user = req.user?.id;
  const { conversationId, parentMessageId } = req.body;
  if (
    !persist ||
    !user ||
    typeof conversationId !== 'string' ||
    !conversationId ||
    conversationId === Constants.NEW_CONVO ||
    typeof parentMessageId !== 'string' ||
    !parentMessageId ||
    parentMessageId === Constants.NO_PARENT
  ) {
    return null;
  }

  const conversation =
    req.resolvedConversation === undefined
      ? await find(conversationId, 'conversationId user isTemporary expiredAt')
      : req.resolvedConversation;
  if (conversation?.conversationId !== conversationId || conversation.user !== user) {
    return null;
  }

  // The user-message and error-message saves must use the same retention data.
  req.resolvedConversation = conversation;
  return conversation;
}
