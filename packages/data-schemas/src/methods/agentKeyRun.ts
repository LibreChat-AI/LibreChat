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
    const { runId, user, ...identity } = run;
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
      await write(run, {
        $set: { state: 'running', expiresAt },
        $unset: { endedAt: 1, reason: 1 },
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
        ...(!end.reason || !end.mcp?.length
          ? {
              $unset: {
                ...(end.reason ? {} : { reason: 1 as const }),
                ...(end.mcp?.length ? {} : { mcp: 1 as const }),
              },
            }
          : {}),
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
    async deleteAllAgentKeyRuns(user) {
      await model().deleteMany({ user });
    },
  };
}
