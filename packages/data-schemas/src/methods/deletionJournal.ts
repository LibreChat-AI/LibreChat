import { Constants } from 'librechat-data-provider';
import type { ClientSession, Types } from 'mongoose';
import type { IndexedModel } from '~/utils/retry';
import { tenantStorage, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { createOptionalIndexGate } from '~/utils/gate';
import { collectionIndex } from '~/utils/retry';

type Scope = { user: string; conversationId: string };
type Entry = {
  _id: string;
  user: string;
  conversationId: string;
  source?: Types.ObjectId;
  shares?: string[];
  expiredAt?: Date;
  done?: boolean;
  parent?: string;
};
type Journal = {
  ensureExpiration(): Promise<void>;
  expire(deadline: Date, session?: ClientSession): Promise<void>;
  mark(id: string, parent: string, source: Types.ObjectId, expiredAt?: Date | null): Promise<void>;
  rememberShares(id: string, shares: string[]): Promise<void>;
  read(id: string): Promise<Entry | null>;
  finish(id: string): Promise<void>;
  resolve(
    id: string,
    parent?: string | null,
    session?: ClientSession,
  ): Promise<{ deleted: true } | { deleted: false; parent?: string | null }>;
};
type Store = typeof import('mongoose');
const expiryGates = new WeakMap<object, () => Promise<void>>();

const entries = (mongoose: Store) =>
  mongoose.connection.collection<Entry>('messageDeletionJournal');
export const deletionJournalIndex = (mongoose: Store): IndexedModel =>
  collectionIndex(
    'messageDeletionJournal.expiredAt',
    () => entries(mongoose),
    { expiredAt: 1 },
    { expireAfterSeconds: 0 },
  );

/** Only identifiers are persisted. The collection's unique primary key scopes every entry. */
export function deletionJournal(
  mongoose: Store,
  scope: Scope,
  tenant: string | null = tenantStorage.getStore()?.tenantId ?? null,
): Journal {
  const records = entries(mongoose);
  const partition = [tenant, scope.user, scope.conversationId];
  const key = (id?: string) => JSON.stringify(id == null ? partition : [...partition, id]);
  return {
    async ensureExpiration() {
      const database = mongoose.connection.db;
      if (!database) throw new Error('Message deletion journal unavailable');
      let ready = expiryGates.get(database);
      if (!ready) {
        /** An entry kept past its date only keeps refusing late writes, so nothing waits on it. */
        ready = createOptionalIndexGate(() => deletionJournalIndex(mongoose));
        expiryGates.set(database, ready);
      }
      await ready();
    },
    async expire(deadline, session) {
      const prefix = JSON.stringify(partition).slice(0, -1) + ',';
      const filter = {
        _id: { $gte: prefix, $lt: prefix + '\uffff' },
        $or: [{ expiredAt: { $exists: false } }, { expiredAt: { $gt: deadline } }],
      };
      if (!(await records.findOne(filter, { projection: { _id: 1 } }))) return;
      await this.ensureExpiration();
      await records.updateMany(filter, { $set: { expiredAt: deadline } }, { session });
    },
    async mark(
      id: string,
      parent: string,
      source: Types.ObjectId,
      expiredAt?: Date | null,
    ): Promise<void> {
      await records.updateOne(
        { _id: key(id) },
        {
          $setOnInsert: {
            user: scope.user,
            conversationId: scope.conversationId,
            parent,
            source,
            ...(expiredAt && { expiredAt }),
          },
        },
        { upsert: true },
      );
    },
    async rememberShares(id, shares) {
      await records.updateOne({ _id: key(id) }, { $addToSet: { shares: { $each: shares } } });
    },
    read: (id: string) => records.findOne({ _id: key(id) }),
    async finish(id: string) {
      await records.updateOne({ _id: key(id) }, { $set: { done: true }, $unset: { shares: 1 } });
    },
    async resolve(id: string, parent?: string | null, session?: ClientSession) {
      const ids = [key(id)];
      if (parent && parent !== Constants.NO_PARENT) ids.push(key(parent));
      const entries = await records.find({ _id: { $in: ids } }, { session }).toArray();
      if (entries.some((entry) => entry._id === ids[0])) return { deleted: true } as const;
      let edge = entries.find((entry) => entry._id === ids[1]);
      if (!edge) return { deleted: false, parent } as const;
      const seen = new Set([id]);
      while (edge?.parent && edge.parent !== Constants.NO_PARENT && !seen.has(edge.parent)) {
        seen.add(edge.parent);
        parent = edge.parent;
        edge = (await records.findOne({ _id: key(parent) }, { session })) ?? undefined;
      }
      return { deleted: false, parent: edge ? String(Constants.NO_PARENT) : parent } as const;
    },
  };
}

/** Exact JSON-array prefixes keep account and conversation cleanup on the primary index. */
export async function clearDeletionJournal(
  mongoose: Store,
  user: string,
  conversation: string | { $in: string[] } | undefined,
  tenant: string | null = tenantStorage.getStore()?.tenantId ?? null,
): Promise<void> {
  if (tenant === SYSTEM_TENANT_ID) {
    await mongoose.connection.collection<Entry>('messageDeletionJournal').deleteMany({
      user,
      ...(conversation !== undefined && { conversationId: conversation }),
    });
    return;
  }
  const conversations = typeof conversation === 'string' ? [conversation] : conversation?.$in;
  const groups = conversations?.map((id) => [tenant, user, id]) ?? [[tenant, user]];
  const ranges = groups.map((parts) => {
    const prefix = JSON.stringify(parts).slice(0, -1) + ',';
    return { _id: { $gte: prefix, $lt: prefix + '\uffff' } };
  });
  if (ranges.length) {
    await mongoose.connection
      .collection<Entry>('messageDeletionJournal')
      .deleteMany({ $or: ranges });
  }
}
