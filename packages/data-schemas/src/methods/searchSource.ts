import type { PipelineStage } from 'mongoose';
import { SYSTEM_TENANT_ID, isReservedTenantId, tenantStorage } from '~/config/tenantContext';

type Owner = Readonly<{ tenantId: string; userId: string }>;
type Key = Readonly<{ conversationId: string; messageId: string }>;

export type SearchSourceRow = Key & {
  id: string;
  text: string;
  isCreatedByUser: boolean;
  updatedAt?: Date;
  privacyRevision?: string;
  expiredAt?: Date | null;
  conversationExpiredAt?: Date | null;
  retentionDeadline?: Date | null;
};

export type SearchAccount = {
  _id: { toString(): string };
  tenantId?: string;
  role?: string;
  idOnTheSource?: string | null;
  agentTriggerDeletionStartedAt?: Date | null;
};

export interface SearchSourceStorage {
  read(owner: Owner, keys: readonly Key[]): Promise<SearchSourceRow[]>;
  scan(owner: Owner): AsyncIterable<SearchSourceRow>;
}

function conversationScope({ tenantId, userId }: Owner) {
  return {
    tenantId,
    user: userId,
    isTemporary: false,
    subagentThread: { $exists: false },
    agentEventBinding: { $exists: false },
    chatProjectId: null,
    playgroundPublication: { $exists: false },
    messageDeletionInProgress: { $exists: false },
  };
}

function prefixedConversationScope(owner: Owner) {
  return Object.fromEntries(
    Object.entries(conversationScope(owner)).map(([field, predicate]) => [
      `conversation.${field}`,
      predicate,
    ]),
  );
}

export function createSearchTitleReader(
  mongoose: typeof import('mongoose'),
): (owner: Owner, ids: readonly string[]) => Promise<Map<string, string>> {
  return async (owner, ids) => {
    if (!ids.length) return new Map();
    const now = new Date();
    const rows = await mongoose
      .model('Conversation')
      .find({
        ...conversationScope(owner),
        conversationId: { $in: ids },
        $and: [
          { $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] },
          { $or: [{ retentionDeadline: null }, { retentionDeadline: { $gt: now } }] },
        ],
      })
      .select('conversationId title -_id')
      .read('primary')
      .lean<{ conversationId: string; title?: string }[]>()
      .exec();
    return new Map(rows.map(({ conversationId, title }) => [conversationId, title ?? '']));
  };
}

/** Reads only owner-visible message text and its lifetime, never private originals or content parts. */
export function createSearchSourceStorage(
  mongoose: typeof import('mongoose'),
): SearchSourceStorage {
  function query({ tenantId, userId }: Owner, keys?: readonly Key[]) {
    const scope = { tenantId, user: userId };
    const stages: PipelineStage[] = [
      {
        $match: {
          ...scope,
          isTemporary: false,
          unfinished: { $ne: true },
          error: { $ne: true },
          'subagentTask.parentRunId': { $exists: false },
          playgroundEdge: { $exists: false },
          playgroundTurn: { $exists: false },
          playgroundSequence: { $exists: false },
          checkpointReservation: { $exists: false },
          playgroundOrigin: { $ne: true },
          ...(keys && {
            $or: keys.map(({ conversationId, messageId }) => ({ conversationId, messageId })),
          }),
        },
      },
      {
        // Classic equality `$lookup` (no `pipeline`) so Amazon DocumentDB 5.0 accepts the read;
        // lookup stages bypass Conversation middleware, so the `$match` below scopes the join.
        $lookup: {
          from: 'conversations',
          localField: 'conversationId',
          foreignField: 'conversationId',
          as: 'conversation',
        },
      },
      { $unwind: '$conversation' },
      { $match: prefixedConversationScope({ tenantId, userId }) },
      {
        $project: {
          _id: 0,
          id: { $toString: '$_id' },
          conversationId: 1,
          messageId: 1,
          text: 1,
          isCreatedByUser: 1,
          updatedAt: 1,
          privacyRevision: 1,
          expiredAt: 1,
          conversationExpiredAt: '$conversation.expiredAt',
          retentionDeadline: '$conversation.retentionDeadline',
        },
      },
    ];
    // Matching evidence does not make a lagging replica's row current.
    return mongoose.model('Message').aggregate<SearchSourceRow>(stages).read('primary');
  }

  function assertScope({ tenantId, userId }: Owner): void {
    const ambient = tenantStorage.getStore();
    if (
      !tenantId ||
      !userId ||
      tenantId === SYSTEM_TENANT_ID ||
      isReservedTenantId(tenantId) ||
      (ambient?.tenantId && ambient.tenantId !== tenantId) ||
      (ambient?.userId && ambient.userId !== userId)
    ) {
      throw new Error('Invalid replacement search scope');
    }
  }

  return {
    async read(owner, keys) {
      assertScope(owner);
      if (!keys.length) return [];
      return tenantStorage.run(owner, async () => query(owner, keys).exec());
    },
    async *scan(owner) {
      assertScope(owner);
      const cursor = tenantStorage.run(owner, () => query(owner).cursor<SearchSourceRow>());
      try {
        // Cursor execution can be deferred until the first read.
        for (;;) {
          const row = await tenantStorage.run(owner, () => cursor.next());
          if (row == null) break;
          yield row;
        }
      } finally {
        await cursor.close();
      }
    },
  };
}

export function createSearchOwnerReader(
  mongoose: typeof import('mongoose'),
): (owner: Owner) => Promise<SearchAccount | null> {
  return async ({ tenantId, userId }) =>
    mongoose
      .model('User')
      .findOne({ _id: userId, tenantId })
      .select('role tenantId idOnTheSource +agentTriggerDeletionStartedAt')
      .read('primary')
      .lean<SearchAccount>()
      .exec();
}
