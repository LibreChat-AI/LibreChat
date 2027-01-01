import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** What the request key of every response starts with that an A2A client asked for. */
export const A2A_TASK_PREFIX = 'a2a:';

export interface ResponseOwner {
  userId: string;
  tenantId?: string;
}

export type StoredResponseStatus =
  | 'queued'
  | 'in_progress'
  | 'requires_action'
  /** Private preparation/publication phase; output is not yet materialized. */
  | 'materializing'
  | 'completed'
  | 'failed'
  | 'incomplete'
  | 'cancelled';

/** A handoff as a run left it. It holds no name: saving one never waits for a name. */
export interface ResponseHandoff {
  id: string;
  status: 'complete' | 'error';
  target?: string;
}

export interface ResponseReviewCheckpoint {
  actionId: string;
  providerExecutionId: string;
  expiresAt: number;
  /** Private seed for the resumed output; never part of the public response view. */
  partialResponseJSON: string;
  /** Optional private reasoning and tool-round state for the same checkpoint. */
  projectionJSON?: string;
  /** The turn as it is saved if the run is stopped while it waits; its questions are stored. */
  stoppedTurnJSON?: string;
  /** Handoffs confirmed before the pause, for an end written without the run that made them. */
  channelHandoffs?: ResponseHandoff[];
  /** Visible assistant token counter, separate from billed multi-model usage. */
  visibleOutputTokens?: number;
  /** Private reviewed graph/tool/checkpoint bindings retained after the job consumes its action. */
  pendingActionJSON?: string;
  /** Exact checkpointer settings captured by the paused run, independent of later config changes. */
  checkpointConfigJSON?: string;
  checkpointId?: string;
  checkpointNs?: string;
}

export interface ResponseResumeIntent {
  intentId: string;
  actionId: string;
  previousProviderExecutionId: string;
  providerExecutionId: string;
  fingerprint: string;
  /** Validated, owner-submitted SDK resolution; not a credential or executable request. */
  resolutionJSON: string;
  /** Original validated browser decision, including edited arguments and remembered-approval scope. */
  decisionJSON?: string;
  state: 'reserved' | 'admitted';
  reservedAt: number;
  admittedAt?: number;
}

/** Server-written proposed or confirmed terminal result, bound to one provider attempt. */
export interface ResponseTerminalReceipt {
  generationCreatedAt: number;
  providerExecutionId: string;
  ownerId?: string;
  status: 'completed' | 'failed' | 'incomplete' | 'cancelled';
  responseJSON: string;
  /** Private handoff outcomes. Never part of the Responses wire output. */
  channelHandoffs?: ResponseHandoff[];
  /** Private immutable projection facts for canonical history recovery. */
  turnJSON?: string;
  checkpointNamespace?: string;
  /** Server-pinned saver settings, including initial failures before a review exists. */
  checkpointConfigJSON?: string;
}

/** Durable identity and dispatch/result journal for a background Responses request. */
export interface ResponseDispatchOutbox {
  kind: 'create' | 'resume';
  id: string;
  /** `reserved` until the run is admitted and gets its delivery key. Servers that do not know this
   * state leave such a row alone, so they cannot start a run that is then refused. */
  state: 'reserved' | 'pending' | 'settled';
}

export interface StoredResponseRecord {
  /** Atomic source outbox; settlement never authorizes execution. */
  dispatchOutbox?: ResponseDispatchOutbox;
  expiredAt?: Date;
  isTemporary?: boolean;
  tenantId?: string;
  userId: string;
  responseId: string;
  requestKey: string;
  /** An A2A client asked for it. Set from the request key when it is stored, for the index below. */
  a2a?: true;
  fingerprint: string;
  agentId: string;
  sourceKeyId?: string;
  /** The server made that key for an integration, so it is nobody's personal key. */
  sourceKeyBound?: true;
  requestJSON: string;
  conversationId: string;
  parentMessageId: string;
  /** The run goes on from its parent's own branch, whatever kind of id the caller gave. */
  ownBranch?: true;
  status: StoredResponseStatus;
  revision: number;
  deliveryKey?: string;
  generationCreatedAt?: number;
  /** The process executing the run; `ProcessPresence` says whether it still lives. */
  processId?: string;
  responseJSON?: string;
  channelHandoffs?: ResponseHandoff[];
  cancellationRequestedAt?: number;
  review?: ResponseReviewCheckpoint;
  resume?: ResponseResumeIntent;
  pendingTerminal?: ResponseTerminalReceipt;
  /** Durable candidate only; independent provider drain proof is required before promotion. */
  preparedTerminal?: ResponseTerminalReceipt;
  createdAt: Date;
  updatedAt: Date;
}

export function createStoredResponseModel(
  mongoose: typeof import('mongoose'),
): Model<StoredResponseRecord> {
  const channelHandoffs = {
    type: [
      new Schema<ResponseHandoff>(
        {
          id: { type: String, required: true, maxlength: 64 },
          status: { type: String, required: true, enum: ['complete', 'error'] },
          target: String,
        },
        { _id: false },
      ),
    ],
    default: undefined,
  };
  const terminalSchema = new Schema<ResponseTerminalReceipt>(
    {
      generationCreatedAt: { type: Number, required: true, min: 1 },
      providerExecutionId: { type: String, required: true, maxlength: 128 },
      ownerId: { type: String, maxlength: 128 },
      status: {
        type: String,
        required: true,
        enum: ['completed', 'failed', 'incomplete', 'cancelled'],
      },
      responseJSON: { type: String, required: true },
      channelHandoffs,
      turnJSON: String,
      checkpointNamespace: String,
      checkpointConfigJSON: String,
    },
    { _id: false },
  );
  const schema = new Schema<StoredResponseRecord>(
    {
      tenantId: String,
      expiredAt: Date,
      isTemporary: Boolean,
      userId: { type: String, required: true },
      responseId: { type: String, required: true },
      requestKey: { type: String, required: true },
      a2a: { type: Boolean },
      fingerprint: { type: String, required: true },
      agentId: { type: String, required: true },
      sourceKeyId: String,
      sourceKeyBound: { type: Boolean },
      requestJSON: { type: String, required: true },
      conversationId: { type: String, required: true },
      parentMessageId: { type: String, required: true },
      ownBranch: { type: Boolean },
      status: {
        type: String,
        required: true,
        enum: [
          'queued',
          'in_progress',
          'requires_action',
          'materializing',
          'completed',
          'failed',
          'incomplete',
          'cancelled',
        ],
      },
      revision: { type: Number, required: true, default: 0 },
      dispatchOutbox: {
        type: new Schema<ResponseDispatchOutbox>(
          {
            kind: { type: String, required: true, enum: ['create', 'resume'] },
            id: { type: String, required: true, maxlength: 256 },
            state: { type: String, required: true, enum: ['reserved', 'pending', 'settled'] },
          },
          { _id: false },
        ),
        required: false,
      },
      deliveryKey: String,
      generationCreatedAt: Number,
      processId: String,
      responseJSON: String,
      channelHandoffs,
      cancellationRequestedAt: Number,
      pendingTerminal: {
        type: terminalSchema,
        required: false,
      },
      preparedTerminal: {
        type: terminalSchema,
        required: false,
      },
      review: {
        type: new Schema<ResponseReviewCheckpoint>(
          {
            actionId: { type: String, required: true, maxlength: 256 },
            providerExecutionId: { type: String, required: true, maxlength: 128 },
            expiresAt: { type: Number, required: true, min: 1 },
            partialResponseJSON: { type: String, required: true },
            projectionJSON: String,
            stoppedTurnJSON: String,
            channelHandoffs,
            visibleOutputTokens: {
              type: Number,
              min: 0,
              max: Number.MAX_SAFE_INTEGER,
              validate: Number.isSafeInteger,
            },
            pendingActionJSON: String,
            checkpointConfigJSON: String,
            checkpointId: String,
            checkpointNs: String,
          },
          { _id: false },
        ),
        required: false,
      },
      resume: {
        type: new Schema<ResponseResumeIntent>(
          {
            intentId: { type: String, required: true, maxlength: 256 },
            actionId: { type: String, required: true, maxlength: 256 },
            previousProviderExecutionId: { type: String, required: true, maxlength: 128 },
            providerExecutionId: { type: String, required: true, maxlength: 128 },
            fingerprint: { type: String, required: true },
            resolutionJSON: { type: String, required: true },
            decisionJSON: String,
            state: { type: String, required: true, enum: ['reserved', 'admitted'] },
            reservedAt: { type: Number, required: true, min: 1 },
            admittedAt: { type: Number, min: 1 },
          },
          { _id: false },
        ),
        required: false,
      },
    },
    // This journal drives admission and recovery; stale replica reads are not authoritative.
    { timestamps: true, minimize: false, read: 'primary' },
  );
  schema.index({ tenantId: 1, userId: 1, responseId: 1 }, { unique: true });
  schema.index({ expiredAt: 1 }, { expireAfterSeconds: 0 });
  schema.index({ 'dispatchOutbox.state': 1, _id: 1 });
  schema.index({ status: 1, _id: 1 });
  schema.index({ processId: 1, status: 1 }, { sparse: true });
  schema.index({ 'resume.state': 1, status: 1, _id: 1 });
  schema.index({ tenantId: 1, userId: 1, requestKey: 1 }, { unique: true });
  schema.index({ tenantId: 1, userId: 1, conversationId: 1, createdAt: 1 });
  schema.index({ userId: 1, conversationId: 1, tenantId: 1 });
  // Holds the tasks of A2A clients only, so no other response pays for it. The filter is an
  // equality because Amazon DocumentDB does not document a range on one field in a partial index,
  // and an index that cannot be built stops every background response.
  schema.index(
    { tenantId: 1, userId: 1, sourceKeyId: 1, agentId: 1, updatedAt: -1, responseId: -1 },
    { partialFilterExpression: { a2a: true } },
  );
  applyTenantIsolation(schema);
  return (
    mongoose.models.StoredResponse ?? mongoose.model<StoredResponseRecord>('StoredResponse', schema)
  );
}
