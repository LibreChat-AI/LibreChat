import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Types } from 'mongoose';

type Scope = { user: string; conversationId: string; tenantId?: string };
type Lane = {
  _id: string;
  epoch: number;
  ready: boolean;
  targets: Types.ObjectId[];
  conversationTargets?: Types.ObjectId[];
  bindings?: Record<string, Types.ObjectId>;
};
type Target = {
  _id: Types.ObjectId;
  generationWriteEpoch?: number;
  messageId?: string;
  user?: string;
  conversationId?: string;
  tenantId?: string | null;
};

export interface GenerationFenceStorage {
  /** Retry the same epoch after partial revocation. Older epochs never reopen a lane. */
  advance(scope: Scope, epoch: number): Promise<boolean>;
  /** Call before allowing a writer to address this physical row. */
  reserve(scope: Scope, epoch: number, target: string): Promise<boolean>;
  reserveConversation(scope: Scope, epoch: number): Promise<string | null>;
  reserveMessage(scope: Scope, epoch: number, messageId: string): Promise<string | null>;
}

function duplicate(error: unknown): boolean {
  return typeof error === 'object' && error != null && 'code' in error && error.code === 11000;
}

/** No transaction: enrollment closes first, then each target is fenced, then admission opens. */
export function createGenerationFenceStorage(
  mongoose: typeof import('mongoose'),
): GenerationFenceStorage {
  const key = ({ user, conversationId, tenantId }: Scope) =>
    JSON.stringify([tenantId ?? null, user, conversationId]);
  const lanes = () => mongoose.connection.collection<Lane>('generationWriteFences');
  const targets = (kind: 'messages' | 'conversations' = 'messages') =>
    mongoose.connection.collection<Target>(kind);

  async function stamp(
    _id: Types.ObjectId,
    epoch: number,
    tenantId?: string,
    kind: 'messages' | 'conversations' = 'messages',
  ): Promise<boolean> {
    const write = (upsert: boolean) =>
      targets(kind).findOneAndUpdate(
        { _id },
        {
          $max: { generationWriteEpoch: epoch },
          $setOnInsert: {
            [kind === 'messages' ? 'messageId' : 'conversationId']:
              `generation-reservation:${_id.toHexString()}`,
            tenantId: tenantId ?? null,
          },
        },
        { upsert, returnDocument: 'after', projection: { generationWriteEpoch: 1 } },
      );
    const target = await write(true).catch((error: unknown) => {
      if (!duplicate(error)) throw error;
      return write(false);
    });
    if (!target) throw new Error('Generation write target disappeared');
    return target.generationWriteEpoch === epoch;
  }

  return {
    async advance(scope, epoch) {
      if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid generation epoch');
      const _id = key(scope);
      const collection = lanes();
      // Do not clear the old targets when moving the epoch: a second takeover can
      // interrupt this one and must inherit anything that has not been revoked.
      const advance = (upsert: boolean) =>
        collection.findOneAndUpdate(
          { _id, epoch: { $lt: epoch } },
          { $set: { epoch, ready: false }, $setOnInsert: { targets: [] } },
          { upsert, returnDocument: 'after' },
        );
      const lane = await advance(true).catch(async (error: unknown) => {
        if (!duplicate(error)) throw error;
        return (await advance(false)) ?? collection.findOne({ _id, epoch });
      });
      if (!lane) return false;
      if (lane.ready) return true;
      // Missing rows get content-free tombstones at their reserved _ids. A
      // delayed reservation cannot recreate one below the revoked epoch.
      for (const target of lane.targets) {
        if (!(await stamp(target, epoch, scope.tenantId))) return false;
      }
      for (const target of lane.conversationTargets ?? []) {
        if (!(await stamp(target, epoch, scope.tenantId, 'conversations'))) return false;
      }
      const result = await collection.updateOne(
        { _id, epoch, ready: false },
        { $set: { ready: true, targets: [], conversationTargets: [], bindings: {} } },
      );
      return (
        result.matchedCount === 1 || (await collection.findOne({ _id, epoch, ready: true })) != null
      );
    },
    reserveConversation: (scope, epoch) => reserveDocument(scope, epoch, 'conversations'),
    reserveMessage: (scope, epoch, messageId) =>
      reserveDocument(scope, epoch, 'messages', messageId),
    async reserve(scope, epoch, target) {
      const id = new mongoose.Types.ObjectId(target);
      const result = await lanes().updateOne(
        { _id: key(scope), epoch, ready: true },
        { $addToSet: { targets: id } },
      );
      return result.matchedCount === 1 && (await stamp(id, epoch, scope.tenantId));
    },
  };

  async function reserveDocument(
    scope: Scope,
    epoch: number,
    kind: 'messages' | 'conversations',
    messageId?: string,
  ): Promise<string | null> {
    const _id = key(scope);
    const name =
      messageId == null ? 'conversation' : createHash('sha256').update(messageId).digest('hex');
    const path = `bindings.${name}`;
    const collection = lanes();
    const filter = { _id, epoch, ready: true };
    let lane = await collection.findOne(filter, { projection: { [path]: 1 } });
    if (!lane) return null;
    let id = lane.bindings?.[name];
    if (!id) {
      const existing = await targets(kind).findOne(
        {
          user: scope.user,
          conversationId: scope.conversationId,
          ...(messageId != null && { messageId }),
          tenantId: scope.tenantId ?? null,
        },
        { projection: { _id: 1 } },
      );
      const candidate = existing?._id ?? new mongoose.Types.ObjectId();
      lane =
        (await collection.findOneAndUpdate(
          { ...filter, [path]: { $exists: false } },
          {
            $set: { [path]: candidate },
            $addToSet: { [kind === 'messages' ? 'targets' : 'conversationTargets']: candidate },
          },
          { returnDocument: 'after', projection: { [path]: 1 } },
        )) ?? (await collection.findOne(filter, { projection: { [path]: 1 } }));
      id = lane?.bindings?.[name];
    }
    return id && (await stamp(id, epoch, scope.tenantId, kind)) ? id.toHexString() : null;
  }
}

/** A route gets its own mutable cell; detached saves inherit it, not another request's epoch. */
const writes = new AsyncLocalStorage<{ fence?: Scope & { epoch: number } }>();

export function withGenerationWrites<T>(operation: () => T): T {
  return writes.run({}, operation);
}

export function bindGenerationWrites(scope: Scope, epoch: number): void {
  const current = writes.getStore();
  if (!current) throw new Error('Generation write context is unavailable');
  current.fence = { ...scope, epoch };
}

export function getGenerationWrites(): (Scope & { epoch: number }) | undefined {
  return writes.getStore()?.fence;
}
