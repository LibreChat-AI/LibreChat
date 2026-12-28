import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ForcedRetentionStore } from '../conversations/retention';
import type { ServerRequest } from '../types/http';
import { applyForcedRetention } from '../conversations/retention';
import { getSafeErrorMetadata } from '../utils/errors';

const bodySchema = z.object({
  toolCallId: z.string().min(1).max(512),
  stepId: z.string().min(1).max(512).optional(),
});

type AcceptRequest = Request<{ conversationId: string; messageId: string }> & {
  user?: { id?: string };
  config?: ServerRequest['config'];
};

export interface AcceptRatingDeps {
  acceptToolRating: (input: {
    userId: string;
    conversationId: string;
    messageId: string;
    toolCallId: string;
    stepId?: string;
  }) => Promise<boolean>;
  retentionStore: ForcedRetentionStore;
}

/** Keeps with a message that its owner finds the result of one rated tool call fine. */
export function createAcceptRatingHandler({ acceptToolRating, retentionStore }: AcceptRatingDeps) {
  return async (req: AcceptRequest, res: Response): Promise<void> => {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    const body = bodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: 'Invalid tool call' });
      return;
    }
    const { conversationId, messageId } = req.params;
    try {
      const found = await acceptToolRating({ userId, conversationId, messageId, ...body.data });
      if (!found) {
        res.status(404).json({ error: 'Rated tool call not found' });
        return;
      }
      await applyForcedRetention(retentionStore, {
        ctx: { userId, interfaceConfig: req.config?.interfaceConfig },
        conversationId,
        messageId,
      });
      res.status(204).end();
    } catch (error) {
      logger.error('Error accepting a tool call rating:', getSafeErrorMetadata(error));
      res.status(500).json({ error: 'Failed to save' });
    }
  };
}
