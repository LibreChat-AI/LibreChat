import { randomUUID } from 'node:crypto';
import type { Connection, Types } from 'mongoose';
import { getTenantId, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { buildIndexWithRetry } from '~/utils/retry';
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
  tokenCount: number;
  endpoint?: string;
  isTemporary?: boolean;
  expiredAt?: Date | null;
};
type Record = Scope & {
  _id: string;
  tenant: string | null;
  owner?: string;
  deadline?: Date | null;
  turn: StagedTurn;
};
interface Stage {
  prepare(scope: Scope, turn: StagedTurn): Promise<string>;
  retain(scope: Scope, operation: string, owner: string): Promise<boolean>;
  read(scope: Scope, operation: string): Promise<StagedTurn | null>;
  expire(scope: Scope, operation: string): Promise<void>;
  discard(scope: Scope, operation: string, owner: string): Promise<void>;
}
const indexes = new WeakMap<Connection, Promise<string>>();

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
    let ready = indexes.get(connection);
    if (!ready) {
      ready = buildIndexWithRetry(
        () => records.createIndex({ deadline: 1 }, { expireAfterSeconds: 0 }),
        'playgroundStaging.deadline',
      ).catch((error) => {
        indexes.delete(connection);
        throw error;
      });
      indexes.set(connection, ready);
    }
    await ready;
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
  async function retain(scope: Scope, operation: string, owner: string) {
    const result = await records.updateOne(
      {
        ...scope,
        _id: operation,
        tenant: partition(),
        owner: { $exists: false },
        deadline: { $gt: new Date() },
      },
      [{ $set: { owner: { $literal: owner }, deadline: { $ifNull: ['$turn.expiredAt', null] } } }],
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
  return { prepare, retain, read, discard, expire };
}
