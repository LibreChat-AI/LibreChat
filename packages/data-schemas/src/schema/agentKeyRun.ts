import { Schema } from 'mongoose';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type { Types } from 'mongoose';
import { mcpOutcomeSchema } from './mcpOutcome';

/** Where an API key started the run. */
export type AgentKeyRunEntry = 'chat_completions' | 'responses' | 'events';
export const AGENT_KEY_RUN_ENTRIES: readonly AgentKeyRunEntry[] = [
  'chat_completions',
  'responses',
  'events',
];

/** `paused` waits for a person's decision; `failed` may still be retried under the same id. */
export type AgentKeyRunState = 'running' | 'paused' | 'succeeded' | 'failed' | 'cancelled';
export const AGENT_KEY_RUN_STATES: readonly AgentKeyRunState[] = [
  'running',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
];

/**
 * One run an API key started: who, which key and agent, where it entered, when it started and
 * ended, how it ended and the tokens it used. Never prompt or output content, never a secret.
 */
export interface IAgentKeyRun {
  runId: string;
  keyId: string;
  user: Types.ObjectId;
  tenantId?: string;
  agentId?: string;
  entry: AgentKeyRunEntry;
  background: boolean;
  state: AgentKeyRunState;
  /** The process executing the run while it is `running`. */
  processId?: string;
  /** A stable code for a failed run, never provider text. */
  reason?: string;
  /** MCP servers the run's agents selected that did not load: why, and whether it went on
   *  without them (`skipped`) or was refused. Absent when every server loaded. */
  mcp?: ScheduleMCPOutcome[];
  startedAt: Date;
  endedAt?: Date;
  inputTokens: number;
  outputTokens: number;
  /** Removed by MongoDB once passed; set from the configured retention. */
  expiresAt: Date;
}

const agentKeyRunSchema: Schema<IAgentKeyRun> = new Schema<IAgentKeyRun>(
  {
    runId: { type: String, required: true },
    keyId: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    tenantId: { type: String },
    agentId: { type: String },
    entry: { type: String, enum: AGENT_KEY_RUN_ENTRIES, required: true },
    background: { type: Boolean, default: false },
    state: { type: String, enum: AGENT_KEY_RUN_STATES, required: true },
    processId: { type: String },
    reason: { type: String, maxlength: 128 },
    mcp: { type: [mcpOutcomeSchema], default: undefined },
    startedAt: { type: Date, required: true },
    endedAt: { type: Date },
    inputTokens: { type: Number, default: 0 },
    outputTokens: { type: Number, default: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

/** One record per run: a worker's re-entry and a resumed turn reuse it. */
agentKeyRunSchema.index({ tenantId: 1, user: 1, runId: 1 }, { unique: true });
agentKeyRunSchema.index({ tenantId: 1, keyId: 1, startedAt: -1 });
agentKeyRunSchema.index({ tenantId: 1, user: 1, startedAt: -1 });
agentKeyRunSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
agentKeyRunSchema.index({ processId: 1 }, { sparse: true });

export default agentKeyRunSchema;
