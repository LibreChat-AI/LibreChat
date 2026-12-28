import type { Collection, Filter } from 'mongodb';
import type { ResponseOwner, StoredResponseRecord } from '~/models/response';
import type { IndexedModel } from '~/utils/retry';
import { getTenantId, SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { GENERATION_PLACEHOLDER_TTL_MS } from './generationFence';
import { createOptionalIndexGate } from '~/utils/gate';
import { collectionIndex } from '~/utils/retry';

/**
 * Recovery record of one background response whose chat turn is being written. It shares the
 * collection of `chatPublication.ts`. Repair there selects by `checkAfter`, which these rows do
 * not have, so a server that does not know them leaves them alone.
 */
export interface ResponseTicket {
  /** The `_id` of the stored response: one ticket for each. */
  _id: string;
  response: { responseId: string };
  user: string;
  tenantId: string | null;
  conversationId: string;
  /** The `_id` a new chat gets. An existing chat has another one and keeps it. */
  target: string;
  messageRefs: string[];
  recheckAt: Date;
  /** All placeholders existed at this time, so one that is missing soon after was deleted. */
  stagedAt?: Date;
}

const RECHECK_AFTER_MS = 2 * 60 * 1000;
const indexes = new WeakMap<object, () => Promise<void>>();

export const recheckTime = (): Date => new Date(Date.now() + RECHECK_AFTER_MS);
export const chatPlaceholder = (token: string): string => 'chat-reservation:' + token;
export const placeholderExpiry = (): Date => new Date(Date.now() + GENERATION_PLACEHOLDER_TTL_MS);

/** True while a placeholder written with this ticket cannot have expired yet. */
export function isFreshlyStaged(ticket: ResponseTicket): boolean {
  return (
    ticket.stagedAt != null &&
    ticket.stagedAt.getTime() + GENERATION_PLACEHOLDER_TTL_MS > Date.now()
  );
}

export function responseTickets(mongoose: typeof import('mongoose')): Collection<ResponseTicket> {
  return mongoose.connection.collection<ResponseTicket>('chatpublicationrepairs');
}

/** A ticket is unique by its `_id`; these indexes only speed up repair and erasure. */
export function ticketIndexes(mongoose: typeof import('mongoose')): IndexedModel[] {
  const tickets = () => responseTickets(mongoose);
  return [
    collectionIndex('chatpublicationrepairs.recheckAt', tickets, { recheckAt: 1 }),
    collectionIndex('chatpublicationrepairs.user', tickets, { user: 1, conversationId: 1 }),
  ];
}

export async function ensureTicketIndexes(mongoose: typeof import('mongoose')): Promise<void> {
  const database = mongoose.connection.db;
  if (!database) throw new Error('Response ticket storage unavailable');
  let ready = indexes.get(database);
  if (!ready) {
    const gates = ticketIndexes(mongoose).map((index) => createOptionalIndexGate(() => index));
    ready = async () => {
      await Promise.all(gates.map((gate) => gate()));
    };
    indexes.set(database, ready);
  }
  await ready();
}

/** A later publisher may have opened the same ticket with other ids: that one stays. */
export async function removeTicket(
  mongoose: typeof import('mongoose'),
  { _id, target }: ResponseTicket,
): Promise<void> {
  await responseTickets(mongoose).deleteOne({ _id, target });
}

/** Takes back a ticket before anything is written under it. A publisher that shares it and is
 * past its admission check keeps it; one that is not finds it gone there and stops. */
export async function retractTicket(
  mongoose: typeof import('mongoose'),
  { _id, target }: ResponseTicket,
): Promise<void> {
  await responseTickets(mongoose).deleteOne({ _id, target, stagedAt: { $exists: false } });
}

function inOwnerScope<T>(ticket: ResponseTicket, work: () => Promise<T>): Promise<T> {
  return tenantStorage.run({ userId: ticket.user, tenantId: ticket.tenantId ?? undefined }, work);
}

/** A placeholder has no user, so these filters never match a written row. */
export async function discardPlaceholders(
  mongoose: typeof import('mongoose'),
  ticket: ResponseTicket,
): Promise<void> {
  const id = (value: string) => new mongoose.Types.ObjectId(value);
  await mongoose.connection.collection('messages').deleteMany({
    _id: { $in: ticket.messageRefs.map(id) },
    messageId: { $in: ticket.messageRefs },
    user: { $exists: false },
  });
  await mongoose.connection.collection('conversations').deleteOne({
    _id: id(ticket.target),
    conversationId: chatPlaceholder(ticket._id),
    user: { $exists: false },
  });
}

/** Removes everything the ticket ever wrote. Only for an erased or expired owner or chat. */
export async function rollBackTicket(
  mongoose: typeof import('mongoose'),
  ticket: ResponseTicket,
): Promise<void> {
  await inOwnerScope(ticket, async () => {
    const owned = { $or: [{ user: ticket.user }, { user: { $exists: false } }] };
    const scope = { tenantId: ticket.tenantId, ...owned };
    await mongoose.models.Message.deleteMany({ _id: { $in: ticket.messageRefs }, ...scope });
    await mongoose.models.Conversation.deleteMany({ _id: ticket.target, ...scope });
  });
  await removeTicket(mongoose, ticket);
}

/** Runs after the scopes are closed: no publisher can pass its admission check any more. */
export async function eraseResponseTickets(
  mongoose: typeof import('mongoose'),
  owner: ResponseOwner,
  conversationIds?: readonly string[],
): Promise<void> {
  const filter: Filter<ResponseTicket> = {
    user: owner.userId,
    tenantId: owner.tenantId || null,
    response: { $exists: true },
    ...(conversationIds ? { conversationId: { $in: [...conversationIds] } } : {}),
  };
  const tickets = responseTickets(mongoose).find(filter, { readPreference: 'primary' });
  for await (const ticket of tickets) await rollBackTicket(mongoose, ticket);
}

/** The tenant a raw placeholder is stored with; absent, as in any row without a tenant. */
export function placeholderTenant(
  record: Pick<StoredResponseRecord, 'tenantId'>,
): { tenantId: string } | Record<string, never> {
  const active = getTenantId();
  const tenantId = active && active !== SYSTEM_TENANT_ID ? active : record.tenantId;
  return tenantId ? { tenantId } : {};
}
