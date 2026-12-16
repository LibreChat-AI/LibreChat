import { logger } from '@librechat/data-schemas';
import { CODE_APPROVAL_MODES } from 'librechat-data-provider';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { CodeApprovalMode } from 'librechat-data-provider';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';

type CodeApprovalModeHandlerDependencies = Pick<ConversationMethods, 'changeConvoCodeApprovalMode'>;

function parseMode(body: unknown): CodeApprovalMode | undefined {
  const { mode } = (body ?? {}) as { mode?: unknown };
  return CODE_APPROVAL_MODES.find((known) => known === mode);
}

/**
 * Stores the code approval mode the owner picks for a saved conversation. A run in that
 * conversation reads it before each call it gates, so the pick reaches the run in progress
 * without a new turn; a reload opens on it too.
 *
 * Only the mode's name is checked here. A stored mode grants nothing by itself: every run that
 * uses it validates it against its own attached machines first. The conversation must be the
 * caller's own, which the write itself enforces, so another user's reads as not found.
 */
export function createCodeApprovalModeHandler(
  deps: CodeApprovalModeHandlerDependencies,
): (req: ServerRequest, res: Response) => Promise<Response> {
  return async function codeApprovalModeHandler(req: ServerRequest, res: Response) {
    const { conversationId } = req.params as { conversationId?: string };
    const mode = parseMode(req.body);
    if (!conversationId || mode == null) {
      return res.status(400).json({ error: 'A known code approval mode is required' });
    }

    try {
      const changed = await deps.changeConvoCodeApprovalMode(req.user!.id, conversationId, mode);
      if (!changed) {
        return res.status(404).json({ error: 'Conversation not found', code: 'not_found' });
      }
      return res.status(200).json({ conversationId, codeApprovalMode: mode });
    } catch (error) {
      logger.error('Error updating the code approval mode', error);
      return res.status(500).json({ error: 'Error updating the code approval mode' });
    }
  };
}
