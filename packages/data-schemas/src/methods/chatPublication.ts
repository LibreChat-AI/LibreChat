import type { Types } from 'mongoose';
import type { IndexedModel } from '~/utils/retry';
import { getTenantId, tenantStorage } from '~/config/tenantContext';
import { GENERATION_PLACEHOLDER_TTL_MS } from './generationFence';
import { repairResponsePublications } from './responseRepair';
import { startStorageRepair } from '~/utils/storageRepair';
import { createOptionalIndexGate } from '~/utils/gate';
import { collectionIndex } from '~/utils/retry';
import logger from '~/config/winston';

export interface ChatPublication {
  target: string;
  token: string;
  fresh: boolean;
  messageRefs: string[];
  /** Set when it holds the messages of a request, and no answer to them. */
  question?: true;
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
  published?: boolean;
  messageRefs: string[];
  question?: true;
}
type TerminalIdentity = Pick<
  PendingChat,
  '_id' | 'target' | 'messageRefs' | 'user' | 'tenantId' | 'question'
>;
const REPAIR_AFTER_MS = 10 * 60 * 1000;

export interface ChatPublicationMethods {
  reserveChatPublication(
    user: string,
    conversationId: string,
    existing: boolean,
    inputCount: number,
    options?: {
      /** Reserves the rows of a question whose answer gets a publication of its own. */
      question?: true;
      /** The `target` of an earlier publication in the same, existing conversation. */
      target?: string;
    },
  ): Promise<ChatPublication | null>;
  reconcileChatPublication(
    user: string,
    conversationId: string,
    publication: ChatPublication,
  ): Promise<boolean>;
  /** Call only when `saveConvo` returned the conversation: its write is the proof. */
  acknowledgeChatPublication(user: string, publication: ChatPublication): Promise<void>;
  renewChatPublication(token: string): Promise<boolean>;
  repairChatPublications(limit: number): Promise<void>;
  startChatPublicationRecovery(): () => Promise<void>;
}
const pendingChats = (mongoose: typeof import('mongoose')) =>
  mongoose.connection.collection<PendingChat>('chatpublicationrepairs');

export const publicationRepairIndex = (mongoose: typeof import('mongoose')): IndexedModel =>
  collectionIndex('chatpublicationrepairs.checkAfter', () => pendingChats(mongoose), {
    checkAfter: 1,
  });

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
      chatPublishedTickets?: string[];
      chatMembershipRevision?: number;
    }>('conversations');
  const pending = () => pendingChats(mongoose);
  /** The index only speeds up the repair scan, so no reservation or repair is refused for it. */
  const ensureIndex = createOptionalIndexGate(() => publicationRepairIndex(mongoose));
  async function revoke(user: string, publication: ChatPublication, tenantId: string | null) {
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
        { ...scope, user },
        { $pull: { chatWriteReservations: publication.token } },
      );
    }
  }
  const parentIdentity = (ticket: Pick<PendingChat, 'target' | 'user' | 'tenantId'>) => ({
    _id: new mongoose.Types.ObjectId(ticket.target),
    user: ticket.user,
    tenantId: ticket.tenantId,
  });
  const terminalIdentity = (ticket: TerminalIdentity) => ({
    _id: new mongoose.Types.ObjectId(ticket.messageRefs[ticket.messageRefs.length - 1]),
    user: ticket.user,
    tenantId: ticket.tenantId,
    'chatCompletionReceipt.publication': ticket._id,
    'chatCompletionReceipt.target': ticket.target,
  });

  // The guarded append created the only commit proof. Save its outcome in the
  // journal before moving it to the terminal, so recovery survives a later
  // native rename or deletion of that terminal at any point during housekeeping.
  async function finishPublished(ticket: TerminalIdentity): Promise<void> {
    await pending().updateOne({ _id: ticket._id }, { $set: { published: true } });
    if (!ticket.question) {
      await mongoose.connection
        .collection('messages')
        .updateOne(terminalIdentity(ticket), { $set: { 'chatCompletionReceipt.sealed': true } });
    }
    await collection().updateOne(
      { ...parentIdentity(ticket), chatPublishedTickets: ticket._id },
      { $pull: { chatPublishedTickets: ticket._id } },
    );
    await pending().deleteOne({ _id: ticket._id, published: true });
  }

  async function hasParentProof(ticket: PendingChat): Promise<boolean> {
    return Boolean(
      await collection().findOne(
        { ...parentIdentity(ticket), chatPublishedTickets: ticket._id },
        { projection: { _id: 1 } },
      ),
    );
  }

  /** Whether a ticket that is gone was published. Its rows left the conversation before it went if
   *  it was not, and only an answer carries a receipt that says so. */
  async function wasPublished(ticket: TerminalIdentity): Promise<boolean> {
    if (ticket.question) {
      const last = ticket.messageRefs[ticket.messageRefs.length - 1];
      return Boolean(
        await collection().findOne(
          { ...parentIdentity(ticket), messages: new mongoose.Types.ObjectId(last) },
          { projection: { _id: 1 } },
        ),
      );
    }
    return Boolean(
      await mongoose.connection
        .collection('messages')
        .findOne(
          { ...terminalIdentity(ticket), 'chatCompletionReceipt.sealed': true },
          { projection: { _id: 1 } },
        ),
    );
  }

  async function reconcile(ticket: PendingChat) {
    await revoke(
      ticket.user,
      {
        target: ticket.target,
        token: ticket._id,
        fresh: ticket.fresh,
        messageRefs: ticket.messageRefs,
      },
      ticket.tenantId,
    );
    const published = ticket.published || (await hasParentProof(ticket));
    // A concurrent acknowledger records its decision before removing the parent
    // proof. Once the journal disappears the winner already finished cleanup.
    const latest = published ? ticket : await pending().findOne({ _id: ticket._id });
    if (!latest) return wasPublished(ticket);
    if (published || latest.published) {
      await finishPublished(ticket);
      return true;
    }

    const refs = ticket.messageRefs.map((ref) => new mongoose.Types.ObjectId(ref));
    await tenantStorage.run({ userId: ticket.user, tenantId: ticket.tenantId ?? undefined }, () =>
      mongoose.models.Message.deleteMany({
        tenantId: ticket.tenantId,
        _id: { $in: refs },
        $or: [
          { user: ticket.user },
          { user: { $exists: false }, messageId: { $in: ticket.messageRefs } },
        ],
      }).exec(),
    );
    // Ordinary native history can reference a staged row. Remove only this
    // ticket's ids, after physical deletion, and invalidate earlier rebuilds.
    await collection().updateOne(parentIdentity(ticket), {
      $pullAll: { messages: refs },
      $inc: { chatMembershipRevision: 1 },
    });
    await pending().deleteOne({ _id: ticket._id });
    return false;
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
    await repairResponsePublications(mongoose, limit);
  }
  return {
    async reserveChatPublication(
      user: string,
      conversationId: string,
      existing: boolean,
      inputCount: number,
      { question, target: known }: { question?: true; target?: string } = {},
    ): Promise<ChatPublication | null> {
      const token = new mongoose.Types.ObjectId().toHexString();
      const tenantId = getTenantId() ?? null;
      await ensureIndex();
      const parent =
        existing && !known
          ? await collection().findOne(
              { user, conversationId, tenantId },
              { projection: { _id: 1 } },
            )
          : null;
      if (existing && !known && !parent) return null;
      const target = parent?._id ?? new mongoose.Types.ObjectId(known);
      const messageRefs = Array.from(
        { length: question ? inputCount : inputCount + 1 },
        () => new mongoose.Types.ObjectId(),
      );
      const publication = {
        target: String(target),
        token,
        fresh: !existing,
        messageRefs: messageRefs.map(String),
        ...(question && { question }),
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
        ...(question && { question }),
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
          trashAware: true,
          tenantId,
          __v: 0,
          expiredAt: new Date(Date.now() + GENERATION_PLACEHOLDER_TTL_MS),
        })),
      );
      // A paused reservation can resume after a worker already reclaimed its
      // journal. Only admit an active ticket after the last placeholder exists.
      // No message writer has received these ids yet, so only placeholders can
      // remain when the reserving process loses this check.
      if (
        !(await pending().findOne(
          { _id: token, repairOwner: { $exists: false } },
          { projection: { _id: 1 } },
        ))
      ) {
        await revoke(user, publication, tenantId);
        await mongoose.connection.collection('messages').deleteMany({
          _id: { $in: messageRefs },
          tenantId,
          user: { $exists: false },
        });
        return null;
      }
      return publication;
    },
    /** A failed housekeeping delete is recoverable from the durable ticket. */
    async acknowledgeChatPublication(user, { token, ...publication }): Promise<void> {
      try {
        await finishPublished({
          ...publication,
          _id: token,
          user,
          tenantId: getTenantId() ?? null,
        });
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
        await revoke(user, publication, getTenantId() ?? null);
        return wasPublished({
          _id: publication.token,
          target: publication.target,
          messageRefs: publication.messageRefs,
          question: publication.question,
          user,
          tenantId: getTenantId() ?? null,
        });
      }
      return reconcile(ticket);
    },
  };
}
