import { MongoServerError } from 'mongodb';
import type { Db } from 'mongodb';

export interface AgentDispatchAttempt {
  readonly runId: string;
  readonly createdAt: number;
  readonly providerExecutionId: string;
}

export type AgentDispatchReceipt =
  | { phase: 'admitted' | 'rejected' }
  | { phase: 'started'; attempt: AgentDispatchAttempt }
  | {
      phase: 'terminal';
      attempt: AgentDispatchAttempt;
      outcome: 'complete' | 'error' | 'aborted';
    };

export interface AgentDispatchKey {
  runId: string;
  /** Keyed fingerprint of the trusted deployment, dispatch nonce, deadline and envelope. */
  binding: string;
  expiresAt: Date;
}

interface AgentDispatchRow {
  _id: string;
  binding: string;
  expiresAt: Date;
  receipt: AgentDispatchReceipt;
}

export interface AgentDispatchReceipts {
  ready(): Promise<void>;
  insert(key: AgentDispatchKey, phase: 'admitted' | 'rejected'): Promise<boolean>;
  read(key: AgentDispatchKey): Promise<AgentDispatchReceipt | undefined>;
  advance(
    key: AgentDispatchKey,
    from: 'admitted' | AgentDispatchAttempt,
    to: AgentDispatchReceipt,
  ): Promise<boolean>;
}

/** Use a private collection shared by the ingress and admitted host. No payloads or grants are stored. */
export function createAgentDispatchReceipts(db: Db): AgentDispatchReceipts {
  const collection = db.collection<AgentDispatchRow>('agentDispatchReceipts');
  const writeConcern = { w: 'majority' as const };
  const unavailable = () => {
    throw new Error('Agent dispatch receipt unavailable');
  };
  let indexReady: Promise<unknown> | undefined;
  function ensureIndex() {
    indexReady ??= collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }).catch(() => {
      indexReady = undefined;
      return unavailable();
    });
    return indexReady;
  }
  return {
    async ready(): Promise<void> {
      await ensureIndex();
      await collection
        .findOne({ _id: '' }, { projection: { _id: 1 }, readPreference: 'primary' })
        .catch(unavailable);
    },
    async insert(key: AgentDispatchKey, phase: 'admitted' | 'rejected'): Promise<boolean> {
      await ensureIndex();
      try {
        await collection.insertOne(
          { _id: key.runId, binding: key.binding, expiresAt: key.expiresAt, receipt: { phase } },
          { writeConcern },
        );
        return true;
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) return false;
        throw new Error('Agent dispatch receipt unavailable');
      }
    },
    async read(key: AgentDispatchKey): Promise<AgentDispatchReceipt | undefined> {
      const row = await collection
        .findOne(
          { _id: key.runId, binding: key.binding },
          {
            projection: { receipt: 1 },
            readConcern: { level: 'majority' },
            readPreference: 'primary',
          },
        )
        .catch(unavailable);
      return row?.receipt;
    },
    async advance(
      key: AgentDispatchKey,
      from: 'admitted' | AgentDispatchAttempt,
      to: AgentDispatchReceipt,
    ): Promise<boolean> {
      if (from === 'admitted') {
        if (to.phase !== 'rejected' && (to.phase !== 'started' || to.attempt.runId !== key.runId)) {
          return false;
        }
      } else if (
        to.phase !== 'terminal' ||
        from.runId !== key.runId ||
        to.attempt.runId !== from.runId ||
        to.attempt.createdAt !== from.createdAt ||
        to.attempt.providerExecutionId !== from.providerExecutionId
      ) {
        return false;
      }
      const expected =
        from === 'admitted'
          ? { 'receipt.phase': 'admitted' }
          : {
              'receipt.phase': 'started',
              'receipt.attempt.createdAt': from.createdAt,
              'receipt.attempt.providerExecutionId': from.providerExecutionId,
            };
      const result = await collection
        .updateOne(
          { _id: key.runId, binding: key.binding, ...expected },
          { $set: { receipt: to } },
          { writeConcern },
        )
        .catch(unavailable);
      return result.matchedCount === 1;
    },
  };
}
