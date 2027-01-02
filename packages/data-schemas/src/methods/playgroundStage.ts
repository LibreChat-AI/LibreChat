import { randomUUID } from 'node:crypto';
import type { PluginNote } from 'librechat-data-provider';
import type { Connection, Types } from 'mongoose';
import { getTenantId, SYSTEM_TENANT_ID, tenantStorage } from '~/config/tenantContext';
import { createOptionalIndexGate } from '~/utils/gate';
import { collectionIndex } from '~/utils/retry';
import { LEASE_TTL_MS } from '~/utils/lease';

type Scope = { conversationId: string; user: string };
export type StagedTurn = {
  action: 'insert' | 'correct';
  target: string;
  requestId: string;
  base: string | null;
  messageId: string;
  rowId: Types.ObjectId;
  role: 'user' | 'assistant';
  text: string;
  pluginContext?: PluginNote[];
  tokenCount: number;
  endpoint?: string;
  model?: string;
  sender?: string;
  iconURL?: string;
  isTemporary?: boolean;
  expiredAt?: Date | null;
};
type Record = Scope & {
  _id: string;
  tenant: string | null;
  owner?: string;
  deadline?: Date | null;
  checkAt?: Date;
  turn: StagedTurn;
};
interface Stage {
  prepare(scope: Scope, turn: StagedTurn): Promise<string>;
  retain(scope: Scope, operation: string, owner: string, expires?: Date | null): Promise<boolean>;
  read(scope: Scope, operation: string): Promise<StagedTurn | null>;
  expire(scope: Scope, operation: string): Promise<void>;
  visitOrphans(
    limit: number,
    visit: (scope: Scope, operation: string, turn: StagedTurn) => Promise<boolean>,
  ): Promise<void>;
  discard(scope: Scope, operation: string, owner: string): Promise<void>;
}
const indexGates = new WeakMap<object, Array<() => Promise<void>>>();

/** Pending text lives outside conversations, messages and the search plugin. A
 * writer prepares one immutable record before claiming the conversation. An
 * unclaimed record expires; after claim, conversation recovery owns cleanup. */
export function playgroundStage(connection: Connection): Stage {
  const records = connection.collection<Record>('playgroundStaging');
  function partition() {
    const tenant = getTenantId();
    if (tenant === SYSTEM_TENANT_ID) throw new Error('Playground staging requires a tenant scope');
    return tenant || null;
  }
  async function prepare(scope: Scope, turn: StagedTurn) {
    const tenant = partition();
    const gateKey = connection.db ?? connection;
    let gates = indexGates.get(gateKey);
    if (!gates) {
      /** `read` and `retain` compare the deadline themselves, and `checkAt` only orders cleanup. */
      gates = [
        createOptionalIndexGate(() =>
          collectionIndex(
            'playgroundStaging.deadline',
            () => records,
            { deadline: 1 },
            { expireAfterSeconds: 0 },
          ),
        ),
        createOptionalIndexGate(() =>
          collectionIndex(
            'playgroundStaging.checkAt',
            () => records,
            { checkAt: 1 },
            { sparse: true },
          ),
        ),
      ];
      indexGates.set(gateKey, gates);
    }
    await Promise.all(gates.map((ready) => ready()));
    const operation = randomUUID();
    const until = Date.now() + LEASE_TTL_MS;
    await records.insertOne({
      ...scope,
      _id: operation,
      tenant,
      turn,
      deadline: new Date(Math.min(until, turn.expiredAt?.getTime() ?? until)),
    });
    return operation;
  }
  async function retain(scope: Scope, operation: string, owner: string, expires?: Date | null) {
    const result = await records.updateOne(
      {
        ...scope,
        _id: operation,
        tenant: partition(),
        owner: { $exists: false },
        deadline: { $gt: new Date() },
      },
      { $set: { owner, checkAt: new Date(Date.now() + LEASE_TTL_MS), deadline: expires ?? null } },
    );
    return result.matchedCount === 1;
  }
  async function read(scope: Scope, operation: string) {
    const row = await records.findOne({
      ...scope,
      _id: operation,
      tenant: partition(),
      $or: [{ deadline: null }, { deadline: { $gt: new Date() } }],
    });
    return row?.turn ?? null;
  }
  async function discard(scope: Scope, operation: string, owner: string) {
    await records.deleteOne({ ...scope, _id: operation, tenant: partition(), owner });
  }
  async function expire(scope: Scope, operation: string) {
    const deadline = new Date(Date.now() + LEASE_TTL_MS);
    await records.updateOne(
      {
        ...scope,
        _id: operation,
        tenant: partition(),
        $or: [{ deadline: null }, { deadline: { $gt: deadline } }],
      },
      { $set: { deadline } },
    );
  }
  async function visitOrphans(
    limit: number,
    visit: (scope: Scope, operation: string, turn: StagedTurn) => Promise<boolean>,
  ) {
    if (!Number.isSafeInteger(limit) || limit < 1) return;
    const filter = getTenantId() === SYSTEM_TENANT_ID ? {} : { tenant: partition() };
    const batch = await records
      .find({ ...filter, checkAt: { $lte: new Date() } })
      .sort({ checkAt: 1 })
      .limit(limit)
      .toArray();
    for (const row of batch) {
      await tenantStorage.run({ tenantId: row.tenant ?? undefined }, async () => {
        const scope = { user: row.user, conversationId: row.conversationId };
        if (await visit(scope, row._id, row.turn)) {
          await records.deleteOne({ ...scope, _id: row._id, tenant: row.tenant });
        } else {
          await records.updateOne(
            { _id: row._id, tenant: row.tenant, checkAt: row.checkAt },
            { $set: { checkAt: new Date(Date.now() + LEASE_TTL_MS) } },
          );
        }
      });
    }
  }
  return { prepare, retain, read, discard, expire, visitOrphans };
}
