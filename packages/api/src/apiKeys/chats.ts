type KeyRequest = { apiKeyId?: string; apiKeyBound?: boolean; apiKeyOwnChatsOnly?: boolean };

/** Finds an answer that a key received, by its message id or by its conversation's id. */
export type FindKeyAnswer = (query: {
  user: string;
  keyId: string;
  id: string;
}) => Promise<{ messageId: string; conversationId: string } | null>;

/**
 * The key of a request that may only reach chats in which this key received an answer, and those
 * only up to that answer. Undefined for every other request: a key then acts for its owner.
 */
export function getLimitedKeyId(req: object): string | undefined {
  const { apiKeyId, apiKeyOwnChatsOnly }: KeyRequest = req;
  return apiKeyOwnChatsOnly === true ? apiKeyId : undefined;
}
