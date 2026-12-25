import { historyLeaseKey } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { LeaseDeps } from '../admin/lease';
import {
  ResourcePermissionsBusyError,
  ResourcePermissionsUnavailableError,
} from '../acl/accessControlService';
import { CHILD_THREAD_READ_ONLY_ERROR } from '../agents/guard';
import { getSafeErrorMetadata } from '../utils/errors';
import { withLease } from '../admin/lease';

type DeleteRequest = {
  params: { conversationId: string; messageId: string };
  user: { id: string; tenantId?: string };
};

type Dependencies = {
  lease: LeaseDeps;
  rejectSubagentThreadWrite: (
    req: DeleteRequest,
    res: Response,
    conversation: string,
    reason: { error: string; code: string },
  ) => Promise<boolean>;
  jobs: {
    getCleanupBlockingJobIdsForConversations: (
      user: string,
      conversations: readonly string[],
      tenant?: string,
    ) => Promise<string[]>;
  };
  remove: (
    scope: {
      user: string;
      conversationId: string;
      messageId: string;
    },
    fence: () => Promise<void>,
  ) => Promise<
    | 'agent_history_locked'
    | 'assistants_history_locked'
    | 'compaction_history_locked'
    | 'conversation_busy'
    | undefined
  >;
  logger: { error: (message: string, metadata: ReturnType<typeof getSafeErrorMetadata>) => void };
};

/** Link publication and tree edits consume the same conversation history. */
export function withConversationHistory<T>(
  lease: LeaseDeps,
  user: DeleteRequest['user'],
  conversationId: string | undefined,
  action: (fence: () => Promise<void>) => Promise<T>,
): Promise<T> {
  if (!conversationId) {
    throw Object.assign(new Error('Share not found'), { code: 'SHARE_NOT_FOUND' });
  }
  return withLease(lease, historyLeaseKey(user.id, conversationId), action);
}

export async function handleDeleteMessage(
  req: DeleteRequest,
  res: Response,
  deps: Dependencies,
): Promise<Response | undefined> {
  const { conversationId, messageId } = req.params;
  try {
    if (
      await deps.rejectSubagentThreadWrite(req, res, conversationId, {
        error: CHILD_THREAD_READ_ONLY_ERROR,
        code: 'agent_history_locked',
      })
    )
      return;
    const reason = await withConversationHistory(
      deps.lease,
      req.user,
      conversationId,
      async (fence) => {
        const active = await deps.jobs.getCleanupBlockingJobIdsForConversations(
          req.user.id,
          [conversationId],
          req.user.tenantId,
        );
        if (active.length) return 'conversation_busy';
        return deps.remove({ user: req.user.id, conversationId, messageId }, fence);
      },
    );
    if (
      reason === 'agent_history_locked' ||
      reason === 'assistants_history_locked' ||
      reason === 'compaction_history_locked' ||
      reason === 'conversation_busy'
    ) {
      return res.status(409).json({ error: reason, code: reason });
    }
    return res.status(204).end();
  } catch (error) {
    if (error instanceof ResourcePermissionsBusyError)
      return res.status(409).json({ error: 'conversation_busy', code: 'conversation_busy' });
    if (error instanceof ResourcePermissionsUnavailableError)
      return res.status(503).json({ error: 'Service unavailable' });
    deps.logger.error('Message deletion failed', getSafeErrorMetadata(error));
    return res.status(500).json({ error: 'Internal server error' });
  }
}
