import type { Response } from 'express';
import { getSafeErrorMetadata } from '../utils/errors';

/** The most ids one request may ask about. */
export const SAVED_CONVERSATIONS_MAX = 50;
const ID = /^[\w-]{1,128}$/;

type SavedRequest = {
  query: { ids?: unknown };
  user?: { id: string };
};

interface SavedDependencies {
  /** The caller's conversations among `ids` that a conversation list may show, with
   *  their `isShared` flag. Absent ids are left out. */
  getConvosQueried: (
    user: string,
    ids: Array<{ conversationId: string }>,
    cursor: string | null,
    limit: number,
  ) => Promise<{ conversations: Array<{ conversationId: string; isShared?: boolean }> }>;
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
}

/** Reads `ids` given once or repeated, or as one comma-separated value. */
function readIds(raw: unknown): string[] | null {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (raw != null) {
    values = [raw];
  }
  const ids = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') return null;
    for (const id of value.split(',')) {
      if (id === '') continue;
      if (!ID.test(id)) return null;
      ids.add(id);
    }
  }
  return ids.size === 0 || ids.size > SAVED_CONVERSATIONS_MAX ? null : [...ids];
}

/**
 * Which of the caller's conversations among `ids` have been saved, answered 200 whatever
 * the answer, with each saved conversation's `isShared`. A chat whose run has started but
 * whose record is not written yet is simply absent, so a client following running chats can
 * ask about one without a failed request: `GET /:conversationId` answers that case 404,
 * which a browser logs as a failed resource load.
 */
export function createSavedConversationsHandler(deps: SavedDependencies) {
  return async (req: SavedRequest, res: Response): Promise<Response> => {
    if (!req.user?.id) return res.status(401).json({ error: 'unauthorized' });
    const ids = readIds(req.query.ids);
    if (ids == null) return res.status(400).json({ code: 'invalid_ids' });
    try {
      const { conversations } = await deps.getConvosQueried(
        req.user.id,
        ids.map((conversationId) => ({ conversationId })),
        null,
        ids.length,
      );
      return res.status(200).json({
        conversations: conversations.map(({ conversationId, isShared }) => ({
          conversationId,
          isShared: isShared === true,
        })),
      });
    } catch (error) {
      deps.logger.error('[conversations] Saved lookup failed', getSafeErrorMetadata(error));
      return res.status(500).json({ code: 'saved_lookup_failed' });
    }
  };
}
