import { z } from 'zod';
import type { MessageMethods } from '@librechat/data-schemas';
import type { RequestHandler, Request } from 'express';
import type { UserTextKeyOptions } from './keys';
import { createPrivateTextCipher, createUserTextCipher, isUserText } from './crypto';
import { privateTextBinding } from './submission';
import { createUserTextKeys } from './keys';

/** Defense in depth for search hits and mutation responses that bypass normal Mongo projections. */
type PrivateField =
  | 'privateText'
  | 'contextMeta'
  | 'providerItems'
  | 'playgroundEdge'
  | 'playgroundTurn'
  | 'playgroundSequence';
export function stripPrivateMessageFields<T extends Partial<Record<PrivateField, unknown>>>(
  message: T,
): Omit<T, PrivateField> {
  const {
    privateText: _privateText,
    contextMeta: _contextMeta,
    providerItems: _providerItems,
    playgroundEdge: _playgroundEdge,
    playgroundTurn: _playgroundTurn,
    playgroundSequence: _playgroundSequence,
    ...publicMessage
  } = message;
  return publicMessage;
}

const inputSchema = z
  .object({
    messageIds: z.array(z.string().min(1).max(256)).min(1).max(50),
  })
  .strict();

export function createPrivateTextView(
  options: UserTextKeyOptions & { read: MessageMethods['getPrivateMessageTexts'] },
): RequestHandler {
  const keys = createUserTextKeys(options);
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const request = req as Request & { user?: { id?: string; tenantId?: string | null } };
    const userId = request.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const input = inputSchema.safeParse(req.body);
    const conversationId = req.params.conversationId;
    if (!input.success || typeof conversationId !== 'string') {
      res.status(400).json({ error: 'Invalid private message request' });
      return;
    }
    try {
      const tenantId = request.user?.tenantId ?? '';
      const rows = await options.read({
        userId,
        tenantId: tenantId || undefined,
        conversationId,
        messageIds: input.data.messageIds,
      });
      const shared = createPrivateTextCipher(options.getKey());
      const key = rows.some((row) => isUserText(row.privateText))
        ? await keys.find(userId)
        : undefined;
      const own = key && createUserTextCipher(key);
      const messages = rows.map((row) => {
        try {
          const cipher = isUserText(row.privateText) ? own : shared;
          if (!cipher) throw new Error('Private message text is unavailable.');
          const text = cipher.open(
            row.privateText,
            privateTextBinding(cipher, { userId, tenantId }, { ...row, conversationId }),
          );
          return {
            messageId: row.messageId,
            revision: row.privacyRevision,
            canonicalText: row.text,
            text,
          };
        } catch {
          return {
            messageId: row.messageId,
            revision: row.privacyRevision,
            canonicalText: row.text,
          };
        }
      });
      res.status(200).json({ messages });
    } catch {
      res.status(503).json({ error: 'Private message text is unavailable.' });
    }
  };
}
