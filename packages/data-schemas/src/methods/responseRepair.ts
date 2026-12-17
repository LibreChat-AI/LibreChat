import type { Model } from 'mongoose';
import type { ResponseOwner, StoredResponseRecord } from '~/models/response';
import type { IConversation, IMessage } from '~/types';
import type { ResponseTicket } from './responseTicket';
import {
  removeTicket,
  rollBackTicket,
  responseTickets,
  discardPlaceholders,
  ensureTicketIndexes,
} from './responseTicket';
import { isResponseScopeClosed, readResponseDeadline } from './responseScope';
import { createStoredResponseModel } from '~/models/response';

const DEFER_MS = 10 * 60 * 1000;
const finished: StoredResponseRecord['status'][] = [
  'completed',
  'failed',
  'incomplete',
  'cancelled',
];

const ticketOwner = (ticket: ResponseTicket): ResponseOwner => ({
  userId: ticket.user,
  ...(ticket.tenantId ? { tenantId: ticket.tenantId } : {}),
});

/** A deadline that was shortened while the turn was written holds for that turn too. Whoever
 * shortens one updates the response before the rows, so the final response shows it. */
export async function shortenTurn(
  mongoose: typeof import('mongoose'),
  ticket: ResponseTicket,
  expiredAt: Date,
): Promise<void> {
  const later = {
    tenantId: ticket.tenantId,
    user: ticket.user,
    conversationId: ticket.conversationId,
    expiredAt: { $not: { $lte: expiredAt } },
  };
  const messageId = ticket.response.responseId;
  await (mongoose.models.Message as Model<IMessage>).updateMany(
    { ...later, $or: [{ _id: { $in: ticket.messageRefs } }, { messageId }] },
    { $set: { expiredAt } },
    { timestamps: false },
  );
  await (mongoose.models.Conversation as Model<IConversation>).updateMany(
    later,
    { $set: { expiredAt } },
    { timestamps: false },
  );
}

/**
 * Decides what an open ticket still needs. A closed or expired scope removes all it wrote. A
 * finished response needs nothing but the removal of unused placeholders: the rows that were
 * written are its turn, whoever finished it. A waiting one is left to its publisher.
 */
export async function settleTicket(
  mongoose: typeof import('mongoose'),
  ticket: ResponseTicket,
): Promise<'settled' | 'waiting'> {
  const owner = ticketOwner(ticket);
  if (await isResponseScopeClosed(mongoose, owner, ticket.conversationId)) {
    // A reply from a pause and a stored chat are not the ticket's own: they expire as rows do.
    const deadline = await readResponseDeadline(mongoose, owner, ticket.conversationId);
    if (deadline) await shortenTurn(mongoose, ticket, deadline);
    await rollBackTicket(mongoose, ticket);
    return 'settled';
  }
  const record = await createStoredResponseModel(mongoose)
    .findById(ticket._id)
    .select('status expiredAt')
    .read('primary')
    .lean<Pick<StoredResponseRecord, 'status' | 'expiredAt'>>();
  if (record && !finished.includes(record.status)) return 'waiting';
  if (record?.expiredAt) await shortenTurn(mongoose, ticket, record.expiredAt);
  await discardPlaceholders(mongoose, ticket);
  await removeTicket(mongoose, ticket);
  return 'settled';
}

/** Settles tickets a stopped server left behind. A response that still waits for its result is
 * rolled forward by its own recovery scan, never here. */
export async function repairResponsePublications(
  mongoose: typeof import('mongoose'),
  limit: number,
): Promise<void> {
  await ensureTicketIndexes(mongoose);
  const tickets = responseTickets(mongoose);
  const due = await tickets
    .find({ recheckAt: { $lte: new Date() } }, { readPreference: 'primary' })
    .sort({ recheckAt: 1 })
    .limit(limit)
    .toArray();
  for (const ticket of due) {
    const claimed = await tickets.findOneAndUpdate(
      { _id: ticket._id, recheckAt: ticket.recheckAt },
      { $set: { recheckAt: new Date(Date.now() + DEFER_MS) } },
      { returnDocument: 'after' },
    );
    if (claimed) await settleTicket(mongoose, claimed);
  }
}
