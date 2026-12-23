import { randomUUID } from 'node:crypto';
import type { QueryFilter, Model, UpdateQuery } from 'mongoose';
import type { IConversation, PlaygroundPublication } from '~/types';
import { withoutMeiliIndexing } from '~/models/plugins/mongoMeili';
import { activeExpirationFilter } from '~/utils/retention';
import { tenantStorage } from '~/config/tenantContext';
import { noFixedScheduleHold } from './fixedSchedule';
import { LEASE_TTL_MS } from '~/utils/lease';

type Scope = { user: string; conversationId: string };
type Ticket = Pick<PlaygroundPublication, 'operation' | 'owner'> & { sequence: number };

type Receipt = NonNullable<IConversation['playgroundReceipt']>;
type Recover = (scope: Scope, ticket: Ticket, published: boolean) => Promise<void>;

interface Publication {
  repair(limit: number, recover: Recover): Promise<number>;
  claim(scope: Scope, base: string | null, operation: string): Promise<Ticket | null>;
  takeover(scope: Scope, operation: string, published?: boolean): Promise<Ticket | null>;
  renew(scope: Scope, ticket: Ticket, published?: boolean): Promise<boolean>;
  publish(scope: Scope, ticket: Ticket, base: string | null, receipt?: Receipt): Promise<boolean>;
  release(scope: Scope, ticket: Ticket, published: boolean): Promise<boolean>;
}

/** Only the conversation document can publish a staged operation. Owners can
 * change during recovery, but the operation ID used by staged records is stable. */
export function playgroundPublication(
  Conversation: Model<IConversation>,
  now: () => Date = () => new Date(),
  guardFixedSchedule = false,
): Publication {
  const update = (filter: QueryFilter<IConversation>, changes: UpdateQuery<IConversation>) =>
    withoutMeiliIndexing(Conversation.updateOne(filter, changes, { timestamps: false }));
  const expires = (date: Date) => new Date(date.getTime() + LEASE_TTL_MS);
  const held = (scope: Scope, ticket: Ticket, date: Date) => ({
    ...scope,
    'playgroundPublication.operation': ticket.operation,
    'playgroundPublication.owner': ticket.owner,
    'playgroundPublication.until': { $gt: date },
  });

  async function claim(
    scope: Scope,
    base: string | null,
    operation: string,
  ): Promise<Ticket | null> {
    const date = now();
    if (operation === base) return null;
    const ticket = { operation, owner: randomUUID() };
    const result = await withoutMeiliIndexing(
      Conversation.findOneAndUpdate(
        {
          ...scope,
          ...activeExpirationFilter<IConversation>(),
          messageHistoryRevision: base,
          messageDeletionInProgress: null,
          playgroundPublication: null,
          ...(guardFixedSchedule && noFixedScheduleHold),
        },
        {
          $set: { playgroundPublication: { ...ticket, until: expires(date), published: false } },
          $inc: { playgroundSequence: 1 },
        },
        { returnDocument: 'after', timestamps: false },
      ),
    )
      .select('+playgroundSequence')
      .lean();
    return result?.playgroundSequence ? { ...ticket, sequence: result.playgroundSequence } : null;
  }

  async function takeover(
    scope: Scope,
    operation: string,
    published?: boolean,
  ): Promise<Ticket | null> {
    const date = now();
    const owner = randomUUID();
    const result = await withoutMeiliIndexing(
      Conversation.findOneAndUpdate(
        {
          ...scope,
          'playgroundPublication.operation': operation,
          'playgroundPublication.until': { $lte: date },
          ...(published !== undefined && { 'playgroundPublication.published': published }),
        },
        {
          $inc: { playgroundSequence: 1 },
          $set: {
            'playgroundPublication.owner': owner,
            'playgroundPublication.until': expires(date),
          },
        },
        { returnDocument: 'after', timestamps: false },
      ),
    )
      .select('+playgroundSequence')
      .lean();
    return result?.playgroundSequence
      ? { operation, owner, sequence: result.playgroundSequence }
      : null;
  }

  async function renew(scope: Scope, ticket: Ticket, published?: boolean) {
    const date = now();
    return (
      (
        await update(
          {
            ...held(scope, ticket, date),
            ...(published !== undefined && { 'playgroundPublication.published': published }),
          },
          {
            $set: { 'playgroundPublication.until': expires(date) },
          },
        )
      ).matchedCount === 1
    );
  }

  async function publish(scope: Scope, ticket: Ticket, base: string | null, receipt?: Receipt) {
    const date = now();
    return (
      (
        await update(
          {
            ...held(scope, ticket, date),
            ...activeExpirationFilter<IConversation>(),
            messageHistoryRevision: base,
            messageDeletionInProgress: null,
            'playgroundPublication.published': false,
            ...(guardFixedSchedule && noFixedScheduleHold),
          },
          {
            $set: {
              messageHistoryRevision: ticket.operation,
              ...(receipt && { playgroundReceipt: receipt }),
              'playgroundPublication.published': true,
            },
            $inc: { agentEventActorEpoch: 1 },
          },
        )
      ).matchedCount === 1
    );
  }

  /** An unpublished stage can be abandoned. A published one can only be
   * released after its records have been materialized at the published revision. */
  async function release(scope: Scope, ticket: Ticket, published: boolean) {
    return (
      (
        await update(
          {
            ...held(scope, ticket, now()),
            'playgroundPublication.published': published,
            ...(published && { messageHistoryRevision: ticket.operation }),
          },
          { $unset: { playgroundPublication: 1 } },
        )
      ).matchedCount === 1
    );
  }

  async function repair(limit: number, recover: Recover) {
    // Mongoose treats limit(0) as unbounded.
    if (!Number.isSafeInteger(limit) || limit < 1) return 0;
    const rows = await Conversation.find({ 'playgroundPublication.until': { $lte: now() } })
      .sort({ 'playgroundPublication.until': 1 })
      .limit(limit)
      .select('user conversationId tenantId +playgroundPublication')
      .lean();
    let repaired = 0;
    for (const row of rows) {
      if (!row.playgroundPublication || !row.user) continue;
      const scope = { user: row.user, conversationId: row.conversationId };
      const { operation, published } = row.playgroundPublication;
      await tenantStorage.run({ tenantId: row.tenantId }, async () => {
        const ticket = await takeover(scope, operation, published);
        if (!ticket) return;
        await recover(scope, ticket, published);
        if (await release(scope, ticket, published)) repaired++;
      });
    }
    return repaired;
  }

  return { claim, takeover, renew, publish, release, repair };
}
