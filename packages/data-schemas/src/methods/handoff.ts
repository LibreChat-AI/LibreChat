import { randomUUID } from 'node:crypto';
import type { Db, Filter } from 'mongodb';
import {
  getTenantId,
  getUserId,
  isReservedTenantId,
  SYSTEM_TENANT_ID,
} from '~/config/tenantContext';
import { buildIndexWithRetry } from '~/utils/retry';

export interface HandoffScope {
  userId: string;
  tenantId?: string;
}

export interface HandoffSelection {
  conversationId: string;
  anchor: string;
  /** Ordered source IDs, root through anchor inclusive. */
  lineage: readonly string[];
  transcript: string;
}

export interface HandoffIntent {
  selection: HandoffSelection;
  targetAgent: string;
  inputDigest: string;
  expiresAt: Date;
}

export interface HandoffForkFact {
  status: 'copied';
  conversationId: string;
  anchor: { sourceMessageId: string; messageId: string };
}

export interface HandoffTurn {
  agentId: string;
  conversationId: string;
  parentMessageId: string;
  clientRequestId: string;
  userMessageId: string;
  responseMessageId: string;
  generationId: string;
  generationCreatedAt: number;
}

interface Admission {
  turn: HandoffTurn;
  status: 'bound' | 'settled';
}

interface Entry {
  intent: HandoffIntent;
  /** The fork fact says nothing about execution admission. */
  fact?: HandoffForkFact;
  admission?: Admission;
}

interface Row extends Entry {
  _id: string;
  userId: string;
  tenantId: string | null;
  claim?: string;
}

export interface HandoffStore {
  issue(scope: HandoffScope, intent: HandoffIntent): Promise<{ id: string }>;
  read(scope: HandoffScope, id: string): Promise<Entry | null>;
  claim(scope: HandoffScope, id: string): Promise<string | null>;
  record(scope: HandoffScope, id: string, claim: string, fact: HandoffForkFact): Promise<boolean>;
  /** Only this call's acknowledged write grants admission; a read never grants it. */
  bind(scope: HandoffScope, id: string, inputDigest: string, turn: HandoffTurn): Promise<boolean>;
  /** Record confirmed completion of the exact bound turn, not registration or HTTP acknowledgment. */
  settle(scope: HandoffScope, id: string, turn: HandoffTurn): Promise<boolean>;
}

const writeConcern = { w: 'majority' as const };

function owns({ userId, tenantId }: HandoffScope): boolean {
  return (
    typeof userId === 'string' &&
    userId.length > 0 &&
    (tenantId === undefined || (typeof tenantId === 'string' && tenantId.length > 0)) &&
    tenantId !== SYSTEM_TENANT_ID &&
    !isReservedTenantId(tenantId) &&
    getUserId() === userId &&
    getTenantId() === tenantId
  );
}

function scoped({ userId, tenantId }: HandoffScope, id: string): Filter<Row> {
  return { _id: id, userId, tenantId: tenantId ?? null };
}

function live(scope: HandoffScope, id: string): Filter<Row> {
  return { ...scoped(scope, id), 'intent.expiresAt': { $gt: new Date(Date.now()) } };
}

/** Canonical field order for exact Mongo subdocument matching, with no runtime state. */
function snapshot({
  agentId,
  conversationId,
  parentMessageId,
  clientRequestId,
  userMessageId,
  responseMessageId,
  generationId,
  generationCreatedAt,
}: HandoffTurn): HandoffTurn | null {
  const ids = {
    agentId,
    conversationId,
    parentMessageId,
    clientRequestId,
    userMessageId,
    responseMessageId,
    generationId,
  };
  if (
    !Object.values(ids).every((id) => typeof id === 'string' && id.length > 0) ||
    !Number.isSafeInteger(generationCreatedAt) ||
    generationCreatedAt < 0
  ) {
    return null;
  }
  return { ...ids, generationCreatedAt };
}

/** Dark store. Expiry removes the row, never makes an existing ID claimable again. */
export async function createHandoffStore(db: Db): Promise<HandoffStore> {
  const rows = db.collection<Row>('session_handoffs');
  await buildIndexWithRetry(
    () => rows.createIndex({ 'intent.expiresAt': 1 }, { expireAfterSeconds: 0 }),
    'session_handoffs.intent.expiresAt_1',
  );

  return {
    async issue(scope, intent) {
      if (!owns(scope)) throw new TypeError('Invalid handoff scope');
      const id = randomUUID();
      await rows.insertOne(
        { _id: id, userId: scope.userId, tenantId: scope.tenantId ?? null, intent },
        { writeConcern },
      );
      return { id };
    },
    async read(scope, id) {
      if (!owns(scope) || typeof id !== 'string') return null;
      return rows.findOne<Entry>(live(scope, id), {
        projection: { _id: 0, intent: 1, fact: 1, admission: 1 },
        readConcern: { level: 'majority' },
        readPreference: 'primary',
      });
    },
    async claim(scope, id) {
      if (!owns(scope) || typeof id !== 'string') return null;
      const claim = randomUUID();
      const result = await rows.updateOne(
        { ...live(scope, id), claim: { $exists: false } },
        { $set: { claim } },
        { writeConcern },
      );
      return result.modifiedCount === 1 ? claim : null;
    },
    async record(scope, id, claim, fact) {
      if (!owns(scope) || typeof id !== 'string' || typeof claim !== 'string') return false;
      const result = await rows.updateOne(
        {
          ...scoped(scope, id),
          claim,
          'intent.selection.anchor': fact.anchor.sourceMessageId,
          fact: { $exists: false },
        },
        { $set: { fact } },
        { writeConcern },
      );
      return result.modifiedCount === 1;
    },
    async bind(scope, id, inputDigest, resolved) {
      if (!owns(scope) || typeof id !== 'string' || typeof inputDigest !== 'string') return false;
      const turn = snapshot(resolved);
      if (turn == null) return false;
      const result = await rows.updateOne(
        {
          ...live(scope, id),
          'intent.inputDigest': inputDigest,
          'intent.targetAgent': turn.agentId,
          'fact.status': 'copied',
          'fact.conversationId': turn.conversationId,
          'fact.anchor.messageId': turn.parentMessageId,
          admission: { $exists: false },
        },
        { $set: { admission: { turn, status: 'bound' } } },
        { writeConcern },
      );
      return result.modifiedCount === 1;
    },
    async settle(scope, id, completed) {
      if (!owns(scope) || typeof id !== 'string') return false;
      const turn = snapshot(completed);
      if (turn == null) return false;
      const result = await rows.updateOne(
        { ...scoped(scope, id), 'admission.turn': turn, 'admission.status': 'bound' },
        { $set: { 'admission.status': 'settled' } },
        { writeConcern },
      );
      return result.modifiedCount === 1;
    },
  };
}
