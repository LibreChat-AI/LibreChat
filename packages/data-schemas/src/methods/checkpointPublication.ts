import { findCheckpointSummaryPart } from 'librechat-data-provider';
import type { ClientSession, Model, Types } from 'mongoose';
import type { IConversation, IMessage } from '~/types';
import { createGenerationFenceStorage, getGenerationWrites } from './generationFence';
import { historyLeaseKey, withStoredLease, LEASE_TTL_MS } from '~/utils/lease';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { createResourceLockMethods } from './resourceLock';
import logger from '~/config/winston';

export type CheckpointReservation = { id: Types.ObjectId; token: string; fresh: boolean };

export function createCheckpointWriter<
  Context extends { userId: string; messageHistoryRevision?: string },
  Params extends Pick<Partial<IMessage>, 'conversationId' | 'messageId' | 'content' | 'summary'>,
  Metadata,
  Result,
>(
  mongoose: typeof import('mongoose'),
  saveMessage: (
    ctx: Context,
    params: Params,
    metadata?: Metadata,
    reservation?: CheckpointReservation,
  ) => Promise<Result>,
  session?: ClientSession,
): (ctx: Context, params: Params, metadata?: Metadata) => Promise<Result | null> {
  const locks = createResourceLockMethods(mongoose);
  /** Only publication of a usable summary is serialized; ordinary replies still reconcile their edge after insert. */
  return async (ctx: Context, params: Params, metadata?: Metadata) => {
    if (!params.conversationId || (!params.summary && !findCheckpointSummaryPart(params.content))) {
      return saveMessage(ctx, params, metadata);
    }
    if (session?.inTransaction()) {
      throw new Error(
        'Cannot publish the conversation summary inside an existing transaction. Retry this turn.',
      );
    }
    const scope = { user: ctx.userId, conversationId: params.conversationId };
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const publish = async (fence: () => Promise<void>) => {
      if (!params.messageId) return null;
      const Message = mongoose.models.Message as Model<IMessage>;
      const generation = getGenerationWrites();
      const active =
        generation?.user === scope.user && generation.conversationId === scope.conversationId
          ? generation
          : undefined;
      const reserved = active
        ? await createGenerationFenceStorage(mongoose).reserveMessage(
            active,
            active.epoch,
            params.messageId,
          )
        : undefined;
      if (reserved === null) return null;
      const target = reserved?.id;
      const epoch = target && active ? { generationWriteEpoch: active.epoch } : {};
      const token = new mongoose.Types.ObjectId().toHexString();
      const until = new Date(Date.now() + LEASE_TTL_MS);
      const reservation = { token, until, scope: key };
      // The conversation lease serializes reservations. Taking over a crashed holder
      // replaces its token before a delayed publication can use it.
      const existing = await withoutMeiliIndexing(
        Message.findOneAndUpdate(
          target ? { _id: target, ...epoch } : { ...scope, messageId: params.messageId },
          { $set: { checkpointReservation: reservation } },
          { timestamps: false },
        ),
      )
        .select('_id messageId')
        .lean();
      if (target && !existing) return null;
      const id = existing?._id ?? new mongoose.Types.ObjectId();
      const fresh =
        !existing || (target != null && existing.messageId === `generation-reservation:${target}`);
      if (!existing) {
        // Omit user and conversation identity until the conditional publication. The
        // TTL applies only to this private, content-free row if the writer crashes.
        await withoutMeiliIndexing(
          Message.updateOne(
            { _id: id },
            {
              $setOnInsert: {
                messageId: id.toHexString(),
                __v: -1,
                createdAt: new Date(),
                checkpointReservation: reservation,
                expiredAt: until,
              },
            },
            { upsert: true, setDefaultsOnInsert: true, timestamps: false },
          ),
        );
      }
      const owned = { _id: id, ...epoch, 'checkpointReservation.token': token };
      try {
        const conversation = await Conversation.findOne(scope)
          .select('messageHistoryRevision +messageDeletionInProgress +playgroundPublication')
          .lean<IConversation>();
        if (
          conversation?.messageDeletionInProgress ||
          conversation?.playgroundPublication ||
          conversation?.messageHistoryRevision !== ctx.messageHistoryRevision
        )
          return null;
        await fence();
        return await saveMessage(ctx, params, metadata, { id, token, fresh });
      } finally {
        try {
          if (!existing)
            await withoutMeiliIndexing(
              Message.deleteOne({ ...owned, messageId: id.toHexString() }),
            );
          await withoutMeiliIndexing(
            Message.updateOne(
              owned,
              { $unset: { checkpointReservation: 1 } },
              { timestamps: false },
            ),
          );
        } catch {
          // A fresh placeholder expires. An existing row's next publisher replaces the token.
          logger.warn('Could not clear the expired conversation summary reservation');
        }
      }
    };
    const key = historyLeaseKey(ctx.userId, params.conversationId);
    const retry = () => new Error('Cannot publish the conversation summary. Retry this turn.');
    return withStoredLease(locks, key, publish, {
      busy: retry,
      unavailable: () => {
        throw retry();
      },
      releaseFailure: () => logger.warn('Could not release the conversation summary lease'),
    });
  };
}
