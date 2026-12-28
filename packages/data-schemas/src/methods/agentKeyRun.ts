import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { AgentKeyRunEntry, AgentKeyRunState, IAgentKeyRun } from '~/schema/agentKeyRun';
import { createAgentKeyRunModel } from '~/models/agentKeyRun';

/** Who started the run, written once when it is first recorded. */
export interface AgentKeyRunIdentity {
  runId: string;
  keyId: string;
  user: string;
  agentId?: string;
  entry: AgentKeyRunEntry;
  background: boolean;
  startedAt: Date;
  /** The process that runs it now. Kept only while the run is `running`. */
  processId?: string;
}

/** A run that was running in one process. */
export interface ProcessKeyRun {
  id: string;
  runId: string;
  user: string;
  tenantId?: string;
  entry: AgentKeyRunEntry;
}

export interface AgentKeyRunEnd {
  state: 'paused' | 'succeeded' | 'failed' | 'cancelled';
  reason?: string;
  endedAt: Date;
  /** MCP servers this turn's agents selected that did not load. A turn that loaded every
   *  server clears what an earlier turn recorded. */
  mcp?: ScheduleMCPOutcome[];
  /** Tokens this turn used, added to what earlier turns of the run recorded. */
  inputTokens?: number;
  outputTokens?: number;
}

export interface AgentKeyRunMethods {
  /**
   * Records a run as running: a new one, a paused one resuming or a failed one retried. One
   * that succeeded or was cancelled stays as it ended. `expiresAt` bounds a run that never reports its end.
   */
  startAgentKeyRun: (run: AgentKeyRunIdentity, expiresAt: Date) => Promise<void>;
  /**
   * Records how a turn of the run ended. Creates the record when no start was recorded, so a
   * run whose start write failed, or an event run recorded only at its end, still has one.
   */
  endAgentKeyRun: (run: AgentKeyRunIdentity, end: AgentKeyRunEnd, expiresAt: Date) => Promise<void>;
  /** Runs one key started, newest first. */
  listAgentKeyRuns: (
    query: { keyId: string; user?: string },
    limit?: number,
  ) => Promise<IAgentKeyRun[]>;
  /** SYSTEM scan only: runs still recorded as running in `processId`, after the run `after`. */
  listProcessKeyRuns: (
    processId: string,
    after: string | undefined,
    limit: number,
  ) => Promise<ProcessKeyRun[]>;
  /** Ends a run whose process is gone. Leaves a run alone that another process took up since. */
  closeProcessKeyRun: (
    id: string,
    processId: string,
    end: Pick<AgentKeyRunEnd, 'state' | 'reason' | 'endedAt'>,
  ) => Promise<void>;
  /** Records a paused run as running in `processId`, which accepted the answer it waited for. */
  claimPausedKeyRun: (user: string, runId: string, processId: string) => Promise<void>;
  /** Removes the records of every run the user's keys started, for account deletion. */
  deleteAllAgentKeyRuns: (user: string) => Promise<void>;
}

/** A failed attempt may be retried under the same id, so only these two stay as they ended. */
const FINAL: AgentKeyRunState[] = ['succeeded', 'cancelled'];

function isDuplicateKey(error: unknown): boolean {
  return error != null && typeof error === 'object' && 'code' in error && error.code === 11000;
}

export function createAgentKeyRunMethods(mongoose: typeof import('mongoose')): AgentKeyRunMethods {
  const model = () => createAgentKeyRunModel(mongoose);

  /** Updates the run while it is not final; a final record makes the upsert collide and stay. */
  const write = async (
    run: AgentKeyRunIdentity,
    update: {
      $set: Partial<IAgentKeyRun>;
      $unset?: Record<string, 1>;
      $inc?: Record<string, number>;
    },
  ): Promise<void> => {
    const { runId, user, processId: _processId, ...identity } = run;
    try {
      await model().updateOne(
        { runId, user, state: { $nin: FINAL } },
        {
          ...update,
          $setOnInsert: {
            ...identity,
            ...(update.$inc ? {} : { inputTokens: 0, outputTokens: 0 }),
          },
        },
        { upsert: true },
      );
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
    }
  };

  return {
    async startAgentKeyRun(run, expiresAt) {
      const { processId } = run;
      await write(run, {
        $set: { state: 'running', expiresAt, ...(processId && { processId }) },
        $unset: { endedAt: 1, reason: 1, ...(!processId && { processId: 1 as const }) },
      });
    },
    async endAgentKeyRun(run, end, expiresAt) {
      await write(run, {
        $set: {
          state: end.state,
          endedAt: end.endedAt,
          expiresAt,
          ...(end.reason ? { reason: end.reason } : {}),
          ...(end.mcp?.length ? { mcp: end.mcp } : {}),
        },
        // A retried attempt that ends without a reason must not keep an earlier attempt's.
        $unset: {
          processId: 1,
          ...(end.reason ? {} : { reason: 1 as const }),
          ...(end.mcp?.length ? {} : { mcp: 1 as const }),
        },
        $inc: {
          inputTokens: Math.max(0, end.inputTokens ?? 0),
          outputTokens: Math.max(0, end.outputTokens ?? 0),
        },
      });
    },
    async listAgentKeyRuns({ keyId, user }, limit = 50) {
      return model()
        .find({ keyId, ...(user ? { user } : {}) })
        .sort({ startedAt: -1 })
        .limit(Math.min(Math.max(limit, 1), 500))
        .lean<IAgentKeyRun[]>();
    },
    async listProcessKeyRuns(processId, after, limit) {
      const rows = await model()
        .find({ processId, state: 'running', ...(after ? { _id: { $gt: after } } : {}) })
        .select('runId user tenantId entry')
        .sort({ _id: 1 })
        .limit(limit)
        .read('primary')
        .lean();
      return rows.map((row) => ({
        id: String(row._id),
        runId: row.runId,
        user: String(row.user),
        ...(row.tenantId ? { tenantId: row.tenantId } : {}),
        entry: row.entry,
      }));
    },
    async closeProcessKeyRun(id, processId, end) {
      await model().updateOne(
        { _id: id, processId, state: 'running' },
        { $set: end, $unset: { processId: 1 } },
      );
    },
    async claimPausedKeyRun(user, runId, processId) {
      await model().updateOne(
        { user, runId, state: 'paused' },
        { $set: { state: 'running', processId } },
      );
    },
    async deleteAllAgentKeyRuns(user) {
      await model().deleteMany({ user });
    },
  };
}
