import type { ClientSession, Model, Types } from 'mongoose';
import type { IConversationTag } from '~/schema/conversationTag';
import type { IConversation } from '~/types';

/** The tag holds at most one outstanding debit. A retry, including a different
 * chat releasing the same tag, can finish that debit before claiming another. */
export async function releaseRetentionTags(
  mongoose: typeof import('mongoose'),
  user: string,
  chat: Types.ObjectId,
  tags: string[],
  session?: ClientSession,
): Promise<void> {
  const Tag = mongoose.models.ConversationTag as Model<IConversationTag>;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const options = { timestamps: false as const, session };
  for (const tag of new Set(tags)) {
    while (true) {
      const record = await Tag.findOne({ user, tag })
        .select('count +retentionChat +retentionRevision')
        .session(session ?? null)
        .lean();
      if (!record) {
        await Conversation.updateOne({ _id: chat }, { $pull: { retentionTags: tag } }, options);
        break;
      }
      const fence = { _id: record._id, retentionRevision: record.retentionRevision ?? null };
      if (record.retentionChat) {
        await Conversation.updateOne(
          { _id: record.retentionChat, user },
          { $pull: { retentionTags: tag } },
          options,
        );
        await Tag.updateOne(
          fence,
          { $unset: { retentionChat: 1 }, $inc: { retentionRevision: 1 } },
          options,
        );
        if (record.retentionChat.equals(chat)) break;
        continue;
      }
      if (
        !(await Conversation.exists({ _id: chat, user, retentionTags: tag }).session(
          session ?? null,
        ))
      )
        break;
      const positive = (record.count ?? 0) > 0;
      await Tag.updateOne(
        { ...fence, count: record.count ?? null },
        {
          $set: { retentionChat: chat },
          $inc: { retentionRevision: 1, ...(positive && { count: -1 }) },
        },
        options,
      );
    }
  }
}
