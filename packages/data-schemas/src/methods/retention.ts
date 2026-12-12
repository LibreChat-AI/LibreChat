import { isForcedTemporaryRetention } from 'librechat-data-provider';
import type { ClientSession, QueryFilter, Model, Types } from 'mongoose';
import type { SchemaWithMeiliMethods } from '~/models/plugins/mongoMeili';
import type { AppConfig, IConversation, IMessage } from '~/types';
import type { FixedScheduleWrites } from './fixedSchedule';
import {
  confirmExclusion,
  includeInInsights,
  excludeFromInsights,
  syncInsightsAttribution,
} from './insightsAttribution';
import { createTempChatExpirationDate } from '~/utils/tempChatRetention';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { createFallbackRetentionDate } from '~/utils/retention';
import { refreshChatProjectStatsForUser } from './chatProject';
import { retainConversationFiles } from './retentionFiles';
import { createResponseRetention } from './responseScope';
import { runAfterTransaction } from '~/utils/postCommit';
import { releaseRetentionTags } from './retentionTags';
import { decrementTagCounts } from './conversationTag';
import { fixedScheduleClaim } from './fixedSchedule';
import { deletionJournal } from './deletionJournal';
import logger from '~/config/winston';

type Context = { userId: string; interfaceConfig?: AppConfig['interfaceConfig'] };
type Target = { conversationId: string; messageIds?: string[] };
type Conversion = {
  chat: { conversationId: string; tenantId?: string };
  recoverable?: boolean;
  filter?: QueryFilter<IConversation>;
  set?: Pick<IConversation, 'isArchived' | 'archivedAt'>;
  prepare?: () => Promise<void>;
};

export function createConversationRetention(
  mongoose: typeof import('mongoose'),
  session?: ClientSession,
  deps?: FixedScheduleWrites,
): {
  stampForcedRetention: (
    ctx: Context,
    target: Target,
    proposed?: Date,
  ) => Promise<Date | undefined>;
  convertToTemporary: (
    user: string,
    id: Types.ObjectId,
    deadline: Date,
    options: Conversion,
  ) => Promise<boolean>;
} {
  const retainResponses = createResponseRetention(mongoose, session);
  /**
   * Makes a stored chat temporary. A temporary chat is in no bookmark-filtered list and TTL removes
   * it without a decrement, so it gives up its bookmarks. Conditional on the transition, so
   * concurrent writers release the counts once; the tags are cleared in the same write and
   * released from the document it replaced, so a later delete cannot release them again. Inside a
   * transaction the counts are released on commit. Resolves whether this call converted the chat.
   *
   * A caller's own `filter` and `set` join the same write, so its change lands with the
   * conversion or not at all.
   */
  async function convertToTemporary(
    userId: string,
    _id: Types.ObjectId,
    expiredAt: Date,
    { chat, filter, set, recoverable, prepare }: Conversion,
  ): Promise<boolean> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const identity = { ...chat, user: userId };
    await excludeFromInsights(mongoose, identity, session);
    const restore = async () => {
      if (!session) await includeInInsights(mongoose, identity);
    };
    let replaced: Pick<IConversation, 'tags'> | null;
    try {
      await prepare?.();
      replaced = await withoutMeiliIndexing(
        Conversation.findOneAndUpdate(
          { ...filter, _id, isTemporary: { $ne: true } },
          recoverable
            ? { $set: { ...set, isTemporary: true, expiredAt }, $rename: { tags: 'retentionTags' } }
            : { $set: { ...set, isTemporary: true, expiredAt, tags: [] } },
          { new: false, timestamps: false, session },
        ),
      )
        .select('tags')
        .lean<Pick<IConversation, 'tags'> | null>();
    } catch (error) {
      await restore();
      throw error;
    }
    if (replaced == null) {
      await includeInInsights(mongoose, identity, session);
      return false;
    }
    await confirmExclusion(mongoose, identity, session);
    const tags = [...new Set(replaced.tags ?? [])];
    if (recoverable) {
      await Conversation.updateOne(
        { _id, tags: null },
        { $set: { tags: [] } },
        { timestamps: false, session },
      );
      await releaseRetentionTags(mongoose, userId, _id, tags, session);
    } else if (tags.length > 0) {
      await runAfterTransaction(session, () => decrementTagCounts(mongoose, userId, tags));
    }
    await syncInsightsAttribution(
      mongoose,
      { ...identity, isTemporary: true },
      { converted: true, session },
    );
    return true;
  }

  async function stampForcedRetention(
    { userId, interfaceConfig }: Context,
    { conversationId, messageIds = [] }: Target,
    proposed?: Date,
  ): Promise<Date | undefined> {
    if (!userId || !isForcedTemporaryRetention(interfaceConfig?.retentionMode)) {
      return;
    }

    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const stored = await Conversation.findOne({ conversationId, user: userId })
      .session(session ?? null)
      .select(
        '_id isTemporary expiredAt tenantId chatProjectId +retentionAligned +retentionTags +retentionDeadline',
      )
      .lean<{
        retentionAligned?: boolean;
        retentionTags?: string[];
        retentionDeadline?: Date;
        chatProjectId?: string;
        _id: Types.ObjectId;
        isTemporary?: boolean;
        expiredAt?: Date | null;
        tenantId?: string;
      } | null>();
    if (!stored) {
      return;
    }

    let expiredAt = stored.expiredAt ?? stored.retentionDeadline ?? proposed;
    if (expiredAt == null) {
      try {
        expiredAt = createTempChatExpirationDate(interfaceConfig);
      } catch (err) {
        logger.error('[stampForcedRetention] Error creating temporary chat expiration date:', err);
        expiredAt = createFallbackRetentionDate();
      }
    }

    const claim = fixedScheduleClaim(deps);
    if (claim) await claim({ user: userId, conversationId }, { retention: true, session });
    if (stored.expiredAt == null && stored.retentionDeadline == null) {
      // Reserve the deadline before touching children, but leave a legacy parent
      // outside Mongo's TTL index until its dependent records are aligned.
      const claimed = await withoutMeiliIndexing(
        Conversation.findOneAndUpdate(
          { _id: stored._id, expiredAt: null, retentionDeadline: null },
          { $set: { retentionDeadline: expiredAt } },
          { new: true, timestamps: false, session },
        ),
      )
        .select('_id')
        .lean();
      if (!claimed) {
        const current = await Conversation.findById(stored._id)
          .select('expiredAt +retentionDeadline')
          .session(session ?? null)
          .lean<Pick<IConversation, 'expiredAt' | 'retentionDeadline'>>();
        const winner = current?.expiredAt ?? current?.retentionDeadline;
        if (!winner) return;
        expiredAt = winner;
      }
    }
    if (stored.retentionTags?.length) {
      await releaseRetentionTags(mongoose, userId, stored._id, stored.retentionTags, session);
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    const scope = { user: userId, conversationId, tenantId: stored.tenantId ?? null };
    const options = { timestamps: false as const, session };
    const retention = { expiredAt, isTemporary: true };
    if (!stored.retentionAligned || stored.isTemporary !== true) {
      const deadline = expiredAt;
      const expireContent = async () => {
        await retainResponses({ userId, tenantId: stored.tenantId }, conversationId, deadline);
        // The first write repairs imported and pre-policy siblings. Later writes touch
        // only the named messages. A failed repair leaves the marker unset for retry.
        await Message.updateMany(
          { ...scope, $or: [{ isTemporary: { $ne: true } }, { expiredAt: { $ne: deadline } }] },
          { $set: retention },
          options,
        );
        await deletionJournal(mongoose, scope, scope.tenantId || null).expire(deadline, session);
        await retainConversationFiles(mongoose, scope, deadline, session);
        await mongoose.models.SharedLink.updateMany(
          { ...scope, expiredAt: { $ne: deadline } },
          { $set: { expiredAt: deadline } },
          options,
        );
      };
      if (stored.isTemporary !== true) {
        await convertToTemporary(userId, stored._id, expiredAt, {
          recoverable: true,
          chat: { conversationId, tenantId: stored.tenantId },
          prepare: expireContent,
        });
      } else {
        await expireContent();
        if (stored.expiredAt == null) {
          await Conversation.updateOne(
            { _id: stored._id, expiredAt: null },
            { $set: { expiredAt } },
            options,
          );
        }
      }
      await runAfterTransaction(session, async () => {
        const convoIndex = mongoose.models.Conversation as Model<IConversation> &
          Partial<Pick<SchemaWithMeiliMethods, 'cleanupExcludedMeiliIndex'>>;
        const messageIndex = mongoose.models.Message as Model<IMessage> &
          Partial<Pick<SchemaWithMeiliMethods, 'cleanupExcludedMeiliIndex'>>;
        await Promise.all([
          convoIndex.cleanupExcludedMeiliIndex?.(scope),
          messageIndex.cleanupExcludedMeiliIndex?.(scope),
          stored.chatProjectId
            ? refreshChatProjectStatsForUser(mongoose, userId, stored.chatProjectId)
            : undefined,
        ]);
        await Conversation.updateOne(
          { _id: stored._id, expiredAt, isTemporary: true },
          { $set: { retentionAligned: true }, $unset: { retentionDeadline: 1 } },
          { timestamps: false },
        );
      });
    } else if (messageIds.length > 0) {
      await Message.updateMany(
        {
          ...scope,
          messageId: { $in: messageIds },
          $or: [{ isTemporary: { $ne: true } }, { expiredAt: { $ne: expiredAt } }],
        },
        { $set: retention },
        options,
      );
    }
    return expiredAt;
  }

  return { convertToTemporary, stampForcedRetention };
}
