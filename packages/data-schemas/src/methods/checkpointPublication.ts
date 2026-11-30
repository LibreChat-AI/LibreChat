import { findCheckpointSummaryPart } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { MessageMethods } from './message';
import type { IConversation } from '~/types';
import { historyLeaseKey, withStoredLease } from '~/utils/lease';
import { createResourceLockMethods } from './resourceLock';
import { tenantStorage } from '~/config/tenantContext';
import logger from '~/config/winston';

export function createCheckpointWriter(
  mongoose: typeof import('mongoose'),
  saveMessage: MessageMethods['saveMessage'],
  session?: ClientSession,
): MessageMethods['saveMessage'] {
  /** Only publication of a usable summary is serialized; ordinary replies still reconcile their edge after insert. */
  return async (ctx, params, metadata) => {
    if (!params.conversationId || (!params.summary && !findCheckpointSummaryPart(params.content))) {
      return saveMessage(ctx, params, metadata);
    }
    const scope = { user: ctx.userId, conversationId: params.conversationId };
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const publish = async (fence: () => Promise<void>) => {
      const conversation = await Conversation.findOne(scope)
        .select('messageHistoryRevision +messageDeletionInProgress')
        .session(session ?? null)
        .lean<IConversation>();
      if (
        conversation?.messageDeletionInProgress ||
        conversation?.messageHistoryRevision !== ctx.messageHistoryRevision
      )
        return null;
      await fence();
      return saveMessage(ctx, params, metadata);
    };
    const key = historyLeaseKey(
      ctx.userId,
      params.conversationId,
      tenantStorage.getStore()?.tenantId,
    );
    const retry = () => new Error('Cannot publish the conversation summary. Retry this turn.');
    return withStoredLease(createResourceLockMethods(mongoose), key, publish, {
      busy: retry,
      unavailable: () => {
        throw retry();
      },
      releaseFailure: () => logger.warn('Could not release the conversation summary lease'),
    });
  };
}
