import type { Types } from 'mongoose';
import { getTenantId, tenantStorage } from '~/config/tenantContext';
import { GENERATION_PLACEHOLDER_TTL_MS } from './generationFence';
import { startStorageRepair } from '~/utils/storageRepair';
import { buildIndexWithRetry } from '~/utils/retry';
import logger from '~/config/winston';

export interface ChatPublication {
  target: string;
  token: string;
  fresh: boolean;
  messageRefs: string[];
}

interface PendingChat {
  _id: string;
  target: string;
  fresh: boolean;
  user: string;
  tenantId: string | null;
  conversationId: string;
  checkAfter: Date;
  repairOwner?: string;
  messageRefs: string[];
}
const REPAIR_AFTER_MS = 10 * 60 * 1000;

export interface ChatPublicationMethods {
  reserveChatPublication(
    user: string,
    conversationId: string,
    existing: boolean,
    inputCount: number,
  ): Promise<ChatPublication | null>;
  reconcileChatPublication(
    user: string,
    conversationId: string,
    publication: ChatPublication,
  ): Promise<boolean>;
  acknowledgeChatPublication(token: string): Promise<void>;
  renewChatPublication(token: string): Promise<boolean>;
  repairChatPublications(limit: number): Promise<void>;
  startChatPublicationRecovery(): () => Promise<void>;
}
export function createChatPublicationMethods(
  mongoose: typeof import('mongoose'),
): ChatPublicationMethods {
  const collection = () =>
    mongoose.connection.collection<{
      _id: Types.ObjectId;
      user?: string;
      tenantId?: string | null;
      conversationId: string;
      messages?: Types.ObjectId[];
      chatWriteReservations?: string[];
    }>('conversations');
  const pending = () => mongoose.connection.collection<PendingChat>('chatpublicationrepairs');
  let ready: Promise<unknown> | undefined;
  function ensureIndex() {
    ready ??= buildIndexWithRetry(
      () => pending().createIndex({ checkAfter: 1 }),
      'chatpublicationrepairs.checkAfter',
    ).catch((error) => {
      ready = undefined;
      throw error;
    });
    return ready;
  }
  async function revoke(
    user: string,
    conversationId: string,
    publication: ChatPublication,
    tenantId: string | null,
  ) {
    const scope = {
      _id: new mongoose.Types.ObjectId(publication.target),
      tenantId,
      chatWriteReservations: publication.token,
    };
    if (publication.fresh) {
      await collection().deleteOne({
        ...scope,
        conversationId: 'chat-reservation:' + publication.token,
        user: { $exists: false },
      });
    } else {
      await collection().updateOne(
        { ...scope, user, conversationId },
        { $pull: { chatWriteReservations: publication.token } },
      );
    }
  }
  async function reconcile(ticket: PendingChat) {
    const publication = {
      target: ticket.target,
      token: ticket._id,
      fresh: ticket.fresh,
      messageRefs: ticket.messageRefs,
    };
    await revoke(ticket.user, ticket.conversationId, publication, ticket.tenantId);
    const scope = {
      user: ticket.user,
      tenantId: ticket.tenantId,
      conversationId: ticket.conversationId,
    };
    // One surviving reference proves that the entire atomic append committed,
    // including when later native edits or deletion changed the terminal row.
    const committed =
      ticket.messageRefs?.length &&
      (await collection().findOne(
        {
          ...scope,
          _id: new mongoose.Types.ObjectId(ticket.target),
          messages: { $in: ticket.messageRefs.map((ref) => new mongoose.Types.ObjectId(ref)) },
        },
        { projection: { _id: 1 } },
      ));
    if (!committed) {
      await tenantStorage.run(
        { userId: ticket.user, tenantId: ticket.tenantId ?? undefined },
        async () => {
          await mongoose.models.Message.deleteMany({
            tenantId: ticket.tenantId,
            _id: { $in: ticket.messageRefs.map((ref) => new mongoose.Types.ObjectId(ref)) },
            $or: [
              { user: ticket.user, conversationId: ticket.conversationId },
              { user: { $exists: false }, messageId: { $in: ticket.messageRefs } },
            ],
          });
        },
      );
    }
    await pending().deleteOne({ _id: ticket._id });
    return Boolean(committed);
  }
  async function repairChatPublications(limit: number): Promise<void> {
    await ensureIndex();
    const tickets = await pending()
      .find({ checkAfter: { $lte: new Date() } })
      .sort({ checkAfter: 1 })
      .limit(limit)
      .toArray();
    for (const ticket of tickets) {
      const claimed = await pending().findOneAndUpdate(
        { _id: ticket._id, checkAfter: { $lte: new Date() } },
        {
          $set: {
            repairOwner: new mongoose.Types.ObjectId().toHexString(),
            checkAfter: new Date(Date.now() + REPAIR_AFTER_MS),
          },
        },
        { returnDocument: 'after' },
      );
      if (claimed) await reconcile(claimed);
    }
  }
  return {
    async reserveChatPublication(
      user: string,
      conversationId: string,
      existing: boolean,
      inputCount: number,
    ): Promise<ChatPublication | null> {
      const token = new mongoose.Types.ObjectId().toHexString();
      const tenantId = getTenantId() ?? null;
      await ensureIndex();
      const parent = existing
        ? await collection().findOne({ user, conversationId, tenantId }, { projection: { _id: 1 } })
        : null;
      if (existing && !parent) return null;
      const target = parent?._id ?? new mongoose.Types.ObjectId();
      const messageRefs = Array.from(
        { length: inputCount + 1 },
        () => new mongoose.Types.ObjectId(),
      );
      const publication = {
        target: String(target),
        token,
        fresh: !existing,
        messageRefs: messageRefs.map(String),
      };
      // Insert the recovery ticket before any native row can be staged. It stores
      // only identifiers and remains durable until completion or confirmed cleanup.
      await pending().insertOne({
        _id: token,
        target: publication.target,
        fresh: publication.fresh,
        user,
        tenantId,
        conversationId,
        messageRefs: publication.messageRefs,
        checkAfter: new Date(Date.now() + REPAIR_AFTER_MS),
      });
      if (existing) {
        const claimed = await collection().updateOne(
          { _id: target, user, conversationId, tenantId },
          { $addToSet: { chatWriteReservations: token } },
        );
        if (!claimed.matchedCount) {
          await pending().deleteOne({ _id: token });
          return null;
        }
      } else {
        await mongoose.connection.collection('conversations').insertOne({
          _id: target,
          conversationId: 'chat-reservation:' + token,
          tenantId,
          chatWriteReservations: [token],
          expiredAt: new Date(Date.now() + GENERATION_PLACEHOLDER_TTL_MS),
        });
      }
      // Filled by update-only native writes. Repair deletes the same ObjectIds,
      // so a disconnected writer cannot recreate a row after losing its ticket.
      await mongoose.connection.collection('messages').insertMany(
        messageRefs.map((_id) => ({
          _id,
          messageId: _id.toHexString(),
          tenantId,
          __v: 0,
          expiredAt: new Date(Date.now() + GENERATION_PLACEHOLDER_TTL_MS),
        })),
      );
      return publication;
    },
    /** A failed housekeeping delete is recoverable from the durable ticket. */
    async acknowledgeChatPublication(token: string): Promise<void> {
      try {
        await pending().deleteOne({ _id: token });
      } catch {
        logger.warn('[stored Chat] Completion receipt cleanup deferred');
      }
    },
    repairChatPublications,
    startChatPublicationRecovery() {
      return startStorageRepair(
        repairChatPublications,
        () => logger.warn('[stored Chat] Recovery will retry'),
        60_000,
        32,
      );
    },
    async renewChatPublication(token: string): Promise<boolean> {
      const result = await pending().updateOne(
        { _id: token, repairOwner: { $exists: false } },
        {
          $set: {
            checkAfter: new Date(Date.now() + REPAIR_AFTER_MS),
          },
        },
      );
      return result.matchedCount === 1;
    },
    async reconcileChatPublication(user, conversationId, publication) {
      const ticket = await pending().findOne({
        _id: publication.token,
        user,
        conversationId,
        tenantId: getTenantId() ?? null,
      });
      if (!ticket) {
        await revoke(user, conversationId, publication, getTenantId() ?? null);
        return false;
      }
      return reconcile(ticket);
    },
  };
}
