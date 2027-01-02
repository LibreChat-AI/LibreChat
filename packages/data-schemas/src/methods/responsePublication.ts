import type { Model } from 'mongoose';
import type { ResponseTurnWrites, ResponseTurnWriters } from './responseTurn';
import type { StoredResponseRecord } from '~/models/response';
import type { FixedScheduleClaim } from './fixedSchedule';
import type { IConversation, IMessage } from '~/types';
import type { ResponseTicket } from './responseTicket';
import {
  recheckTime,
  removeTicket,
  retractTicket,
  chatPlaceholder,
  responseTickets,
  isFreshlyStaged,
  placeholderExpiry,
  placeholderTenant,
  ensureTicketIndexes,
  discardPlaceholders,
} from './responseTicket';
import { createTurnWriters, isRetainedTurn } from './responseTurn';
import { settleTicket, shortenTurn } from './responseRepair';
import { deletionJournal } from './deletionJournal';
import { durableWrite } from '~/utils/durability';
import logger from '~/config/winston';

/** A missed attempt means that another writer got through, so it is worth reading again. */
const ATTEMPTS = 8;
type StoredResponseRow = StoredResponseRecord & { _id: unknown };
type Parent = Pick<IConversation, 'chatMembershipRevision' | 'updatedAt'> & {
  _id: unknown;
  /** Only the reply this ticket added, if the chat lists it. */
  messages?: unknown[];
};

export interface ResponsePublicationInput {
  record: StoredResponseRow;
  writes: ResponseTurnWrites;
  getMCPAppMessageBudget: () => Promise<number | undefined>;
  claimFixedScheduleWrite?: FixedScheduleClaim;
  /** Whether the response still waits for exactly this result, in an open scope. */
  isCurrent: () => Promise<boolean>;
}

type StoredRow = Pick<IMessage, 'messageId' | 'conversationId' | 'unfinished'> & {
  _id: unknown;
  __v?: number;
};

/** What the database holds before an attempt. */
interface StoredTurn {
  parent: Parent | null;
  rows: Map<string, StoredRow>;
}

interface PublicationRun extends ResponsePublicationInput {
  ticket: ResponseTicket;
  writers: ResponseTurnWriters;
}

function isDuplicateInsert(mongoose: typeof import('mongoose'), error: unknown): boolean {
  if (error instanceof mongoose.mongo.MongoBulkWriteError) {
    const errors = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
    return errors.length > 0 && errors.every((entry) => entry.code === 11000);
  }
  return error instanceof mongoose.mongo.MongoServerError && error.code === 11000;
}

async function ignoreDuplicates(
  mongoose: typeof import('mongoose'),
  insert: () => Promise<unknown>,
): Promise<void> {
  try {
    await insert();
  } catch (error) {
    if (!isDuplicateInsert(mongoose, error)) throw error;
  }
}

/** One ticket for each response. Whoever comes second continues with the stored ids. */
async function openTicket(
  mongoose: typeof import('mongoose'),
  { record, writes }: ResponsePublicationInput,
): Promise<{ ticket: ResponseTicket; reused: boolean }> {
  await ensureTicketIndexes(mongoose);
  const id = () => new mongoose.Types.ObjectId().toHexString();
  const ticket: ResponseTicket = {
    _id: String(record._id),
    response: { responseId: record.responseId },
    user: record.userId,
    tenantId: record.tenantId || null,
    conversationId: record.conversationId,
    target: id(),
    messageRefs: writes.messages.map(id),
    recheckAt: recheckTime(),
  };
  const tickets = responseTickets(mongoose);
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      await tickets.insertOne(ticket);
      return { ticket, reused: false };
    } catch (error) {
      if (!isDuplicateInsert(mongoose, error)) throw error;
    }
    const stored = await tickets.findOne({ _id: ticket._id }, { readPreference: 'primary' });
    if (!stored) continue;
    if (stored.messageRefs.length !== ticket.messageRefs.length)
      throw new Error('Response publication does not match its recovery record');
    return { ticket: stored, reused: true };
  }
  throw new Error('Response publication recovery record is contended');
}

async function findParent(
  mongoose: typeof import('mongoose'),
  ticket: ResponseTicket,
): Promise<Parent | null> {
  const reply = ticket.messageRefs[ticket.messageRefs.length - 1];
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  return Conversation.findOne({ user: ticket.user, conversationId: ticket.conversationId })
    .select({
      _id: 1,
      updatedAt: 1,
      chatMembershipRevision: 1,
      messages: { $elemMatch: { $eq: new mongoose.Types.ObjectId(reply) } },
    })
    .read('primary')
    .lean<Parent>();
}

/** A model's defaults, which an upsert would add and a filled placeholder would lack. */
function withDefaults(
  model: Model<IMessage> | Model<IConversation>,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const row: Record<string, unknown> = { ...new model(fields).toObject(), ...fields, __v: 0 };
  // A placeholder is told apart from a written row by having no owner at all.
  delete row.user;
  return row;
}

/** The turn's messages that are stored under their final identity already, whoever wrote them. */
async function findRows(
  mongoose: typeof import('mongoose'),
  { ticket, messages }: { ticket: ResponseTicket; messages: ResponseTurnWrites['messages'] },
): Promise<Map<string, StoredRow>> {
  const Message = mongoose.models.Message as Model<IMessage>;
  const rows = await Message.find({
    user: ticket.user,
    messageId: { $in: messages.map(({ messageId }) => messageId) },
  })
    .select('_id messageId conversationId unfinished __v')
    .read('primary')
    .lean<StoredRow[]>();
  if (rows.some((row) => row.conversationId !== ticket.conversationId))
    throw new Error('Response message belongs to another conversation');
  return new Map(rows.map((row) => [row.messageId, row]));
}

/** Inserts the placeholders that a publisher still has to fill, and only those. */
async function stage(
  mongoose: typeof import('mongoose'),
  { ticket, writes, record }: PublicationRun,
  { parent, rows }: StoredTurn,
): Promise<void> {
  const tenant = placeholderTenant(record);
  const expiredAt = placeholderExpiry();
  let missing = isFreshlyStaged(ticket)
    ? []
    : writes.messages
        .map(({ messageId }, index) => ({ messageId, ref: ticket.messageRefs[index] }))
        .filter(({ messageId }) => !rows.has(messageId));
  if (ticket.stagedAt && missing.length) {
    // The placeholders expired, or the person deleted the message: only the first may return.
    const journal = deletionJournal(mongoose, ticket);
    const deleted = await Promise.all(missing.map(({ messageId }) => journal.read(messageId)));
    missing = missing.filter((_, index) => deleted[index] == null);
  }
  if (missing.length) {
    const Message = mongoose.models.Message as Model<IMessage>;
    await ignoreDuplicates(mongoose, () =>
      mongoose.connection.collection('messages').insertMany(
        missing.map(({ ref }) => ({
          ...withDefaults(Message, { messageId: ref, expiredAt, ...tenant }),
          _id: new mongoose.Types.ObjectId(ref),
        })),
        { ordered: false },
      ),
    );
  }
  if (parent) return;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  await ignoreDuplicates(mongoose, () =>
    mongoose.connection.collection('conversations').insertOne({
      ...withDefaults(Conversation, {
        conversationId: chatPlaceholder(ticket._id),
        expiredAt,
        ...tenant,
      }),
      _id: new mongoose.Types.ObjectId(ticket.target),
    }),
  );
}

/** Add first, then check. An eraser closes the scope and then sweeps tickets, so either it finds
 * this one or this check finds the scope closed. From here on, writes only update. */
async function admit(
  mongoose: typeof import('mongoose'),
  { ticket, isCurrent }: PublicationRun,
): Promise<boolean> {
  const keep = isFreshlyStaged(ticket) ? {} : { stagedAt: new Date() };
  const stored = await responseTickets(mongoose).findOneAndUpdate(
    { _id: ticket._id, target: ticket.target },
    { $set: { recheckAt: recheckTime(), ...keep } },
    { returnDocument: 'after' },
  );
  if (!stored) return false;
  ticket.stagedAt = stored.stagedAt;
  return isCurrent();
}

/** The stored ids of the turn's messages, or null when the stored rows have to be read again. */
async function fill(
  mongoose: typeof import('mongoose'),
  { ticket, writes, writers }: PublicationRun,
  { rows }: StoredTurn,
): Promise<string[] | null> {
  const refs: string[] = [];
  for (const [index, message] of writes.messages.entries()) {
    const row = rows.get(message.messageId);
    // Written by an earlier attempt, or by another server under an id of its own.
    if (row && !row.unfinished) {
      refs.push(String(row._id));
      continue;
    }
    const { createdAt, contextUpdates, namedFiles, providerBlock, ...fields } = message;
    const saved = await writers.saveMessage(writes.context, fields, {
      context: 'Responses API - commit canonical turn',
      ...(createdAt && { createdAtOnInsert: createdAt }),
      ...(contextUpdates && { contextUpdates }),
      ...(providerBlock && { providerBlock }),
      ...(message.responseFileReplay && { responseFileReplay: message.responseFileReplay }),
      ...(namedFiles && { namedFiles }),
      // A pause stored an unfinished reply: complete exactly that row, never a later version.
      ...(row
        ? { snapshot: { id: String(row._id), version: row.__v ?? 0 } }
        : {
            insertOnly: true,
            omitEmptyExpiry: true,
            chatPublicationRow: ticket.messageRefs[index],
          }),
    });
    if (saved?.messageId === message.messageId && saved._id) {
      refs.push(String(saved._id));
      continue;
    }
    if (row || (await findRows(mongoose, { ticket, messages: [message] })).size) return null;
    const stored = await responseTickets(mongoose).findOne(
      { _id: ticket._id },
      { readPreference: 'primary' },
    );
    if (!stored || !isFreshlyStaged(stored)) {
      ticket.stagedAt = undefined;
      return null;
    }
    const open = await mongoose.connection
      .collection('messages')
      .findOne(
        { _id: new mongoose.Types.ObjectId(ticket.messageRefs[index]) },
        { projection: { _id: 1 }, readPreference: 'primary' },
      );
    if (open) throw new Error('Response message materialization failed');
    // Its placeholder existed a moment ago, so the person deleted the message: it stays deleted.
  }
  return refs;
}

/** Writes the chat as it was read before the admission check, or not at all: whoever changed it
 * since may have seen this response finished. */
async function commit(
  mongoose: typeof import('mongoose'),
  { ticket, writes, writers }: PublicationRun,
  { parent, refs }: { parent: Parent | null; refs: string[] },
): Promise<boolean> {
  if (parent?.messages?.length) {
    // Nobody else adds this reply, so an earlier attempt wrote the chat, but perhaps without
    // confirmation. This changes nothing and waits until a majority has every earlier write.
    await mongoose.connection
      .collection('conversations')
      .updateOne(
        { _id: new mongoose.Types.ObjectId(String(parent._id)) },
        { $set: { conversationId: ticket.conversationId } },
        { writeConcern: durableWrite(mongoose) },
      );
    return true;
  }
  const saved = await writers.saveConvo(writes.context, writes.conversation, {
    initialAgentId: writes.initialAgentId,
    ...(writes.createdAtOnInsert && { createdAtOnInsert: writes.createdAtOnInsert }),
    appendMessageIds: refs,
    context: 'Responses API - commit canonical turn',
    titleSource: 'initial',
    responsePublication: parent
      ? {
          token: ticket._id,
          target: String(parent._id),
          fresh: false,
          tracked: parent.chatMembershipRevision != null,
          updatedAt: parent.updatedAt ?? null,
        }
      : { token: ticket._id, target: ticket.target, fresh: true },
  });
  if (!saved) return false;
  if ('conversationId' in saved && saved.conversationId === ticket.conversationId) return true;
  // Another writer created the chat after it was looked up: continue with that one.
  if (!parent && (await findParent(mongoose, ticket))) return false;
  throw new Error('Response conversation materialization failed');
}

export interface PublishedTurn {
  /** The response is final. A failure here is repaired later and must not undo that. */
  close: (record: Pick<StoredResponseRecord, 'expiredAt'>) => Promise<void>;
  /** The response was not made final by this publisher. */
  withdraw: () => Promise<void>;
}

/** Writes the chat turn of one response; null when the response no longer waits for it. */
export async function publishResponseTurn(
  mongoose: typeof import('mongoose'),
  input: ResponsePublicationInput,
): Promise<PublishedTurn | null> {
  const { writes, record } = input;
  const scope = { user: record.userId, conversationId: record.conversationId };
  const { ticket, reused } = await openTicket(mongoose, input);
  try {
    // A finisher removes its ticket only once the response is final. So if one was done before this
    // ticket was opened, it shows here, before its chat is taken for an older one.
    if (!reused && !(await input.isCurrent())) {
      await retractTicket(mongoose, ticket);
      return null;
    }
    await input.claimFixedScheduleWrite?.(scope, {
      retention: isRetainedTurn(writes),
      stamp: true,
      created: ticket.target,
    });
  } catch (error) {
    if (!reused) await retractTicket(mongoose, ticket);
    throw error;
  }
  const withdraw = async () => {
    if ((await settleTicket(mongoose, ticket)) === 'waiting') {
      // The recovery record is gone while the response still waits, so start over later.
      const stored = await responseTickets(mongoose).findOne(
        { _id: ticket._id, target: ticket.target },
        { readPreference: 'primary' },
      );
      if (!stored) await discardPlaceholders(mongoose, ticket);
    }
  };
  const run: PublicationRun = {
    ...input,
    ticket,
    writers: createTurnWriters(mongoose, input.getMCPAppMessageBudget),
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const [parent, rows] = await Promise.all([
      findParent(mongoose, ticket),
      findRows(mongoose, { ticket, messages: writes.messages }),
    ]);
    const stored = { parent, rows };
    await stage(mongoose, run, stored);
    if (!(await admit(mongoose, run))) {
      await withdraw();
      return null;
    }
    const refs = await fill(mongoose, run, stored);
    if (refs && (await commit(mongoose, run, { parent, refs }))) {
      const repeated = reused || attempt > 0;
      const spare = repeated || ticket.messageRefs.some((ref, index) => ref !== refs[index]);
      const close: PublishedTurn['close'] = async ({ expiredAt }) => {
        try {
          const used = writes.context.expiredAt;
          // An earlier attempt may have written rows with a deadline that has changed since.
          if (expiredAt && (repeated || !used || expiredAt < used))
            await shortenTurn(mongoose, ticket, expiredAt);
          if (spare) await discardPlaceholders(mongoose, ticket);
          await removeTicket(mongoose, ticket);
        } catch {
          logger.warn('[background Responses] Recovery record cleanup deferred');
        }
      };
      return { close, withdraw };
    }
  }
  throw new Error('Response turn publication is contended');
}
