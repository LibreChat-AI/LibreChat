import { logger } from '@librechat/data-schemas';
import type { IContextEntry } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

/** An anchor this turn opened, stored once its conversation or summary message exists. */
export interface PendingContextAnchor {
  /** The message carrying the summary the segment starts after; null for the conversation. */
  messageId: string | null;
  conversationId: string;
  anchor: IContextEntry[];
}

/** Database methods that store segment anchors. */
export interface AnchorStoreDb {
  setConvoContextAnchor: (input: {
    user: string;
    conversationId: string;
    anchor: IContextEntry[];
  }) => Promise<boolean>;
  setMessageContextAnchor: (input: {
    user: string;
    messageId: string;
    anchor: IContextEntry[];
  }) => Promise<boolean>;
}

/**
 * Stores the anchor a turn opened, once the conversation (or the summary message) it belongs
 * to exists.
 * @returns the anchor still pending: undefined once stored, unchanged while it cannot be yet
 */
export async function storePendingContextAnchor({
  pending,
  userId,
  db,
}: {
  pending: PendingContextAnchor | undefined;
  userId: string | null | undefined;
  db: AnchorStoreDb;
}): Promise<PendingContextAnchor | undefined> {
  if (pending == null || !userId) {
    return pending;
  }
  try {
    const stored =
      pending.messageId == null
        ? await db.setConvoContextAnchor({
            user: userId,
            conversationId: pending.conversationId,
            anchor: pending.anchor,
          })
        : await db.setMessageContextAnchor({
            user: userId,
            messageId: pending.messageId,
            anchor: pending.anchor,
          });
    return stored ? undefined : pending;
  } catch (error) {
    logger.error('[turnContext] Failed to store the context anchor', getSafeErrorMetadata(error));
    return pending;
  }
}
