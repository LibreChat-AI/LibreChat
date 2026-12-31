import { Schema } from 'mongoose';
import {
  Constants,
  CODE_APPROVAL_MODES,
  MAX_FILE_TEXT_PREVIEW_LENGTH,
} from 'librechat-data-provider';
import type { IAgentQueuedTurnDocument } from '~/types/queuedTurn';

const fileRefSchema = new Schema(
  {
    file_id: { type: String, required: true, maxlength: 256 },
    type: { type: String, maxlength: 256 },
    filepath: { type: String, maxlength: 2048 },
    filename: { type: String, maxlength: 1024 },
    textPreview: { type: String, maxlength: MAX_FILE_TEXT_PREVIEW_LENGTH },
    llmDeliveryPath: { type: String, enum: ['provider', 'text', 'none'] },
    height: { type: Number, min: 0 },
    width: { type: Number, min: 0 },
    bytes: { type: Number, min: 0 },
  },
  { _id: false },
);

const failureSchema = new Schema(
  {
    code: { type: String, required: true, maxlength: 128 },
    message: { type: String, required: true, maxlength: 2048 },
  },
  { _id: false },
);

const reasoningOverrideSchema = new Schema(
  {
    key: {
      type: String,
      enum: ['reasoning_effort', 'effort', 'thinkingLevel', 'thinkingBudget'],
      required: true,
    },
    value: { type: Schema.Types.Mixed, required: true },
  },
  { _id: false },
);

const terminalReceiptSchema = new Schema(
  {
    outcome: {
      type: String,
      enum: ['admitted', 'cancelled', 'dead'],
      required: true,
    },
    settledAt: { type: Date, required: true },
    admissionId: { type: String, maxlength: 128 },
    admissionMode: { type: String, enum: ['warm', 'ordinary'] },
    generationId: { type: String, maxlength: 256 },
    generationCreatedAt: { type: Number, min: 0 },
    userMessageId: String,
    responseMessageId: String,
    effectivePredecessorCreatedAt: { type: Number, min: 0 },
    lineagePredecessorId: { type: String, maxlength: 128 },
    rootPredecessor: { type: Boolean, enum: [true] },
    resend: { type: Boolean, enum: [true] },
    failure: { type: failureSchema },
  },
  { _id: false },
);

const steerSourceSchema = new Schema(
  {
    steerId: { type: String, required: true, maxlength: 128 },
    clientSteerId: { type: String, required: true, maxlength: 128 },
    generationCreatedAt: { type: Number, required: true, min: 0 },
    handoffAt: { type: Date },
  },
  { _id: false },
);

const ephemeralRunSchema = new Schema(
  {
    endpoint: { type: String, required: true, maxlength: 256 },
    endpointType: { type: String, maxlength: 256 },
    spec: { type: String, maxlength: 256 },
    settings: { type: Schema.Types.Mixed },
    ephemeralAgent: { type: Schema.Types.Mixed },
    tools: { type: [{ type: String, maxlength: 256 }], default: undefined },
  },
  { _id: false },
);

const queuedTurnSchema: Schema<IAgentQueuedTurnDocument> = new Schema(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    tenantId: { type: String, index: true },
    conversationId: { type: String, required: true, maxlength: 256 },
    agentId: { type: String, required: true, maxlength: 256 },
    parentMessageId: {
      type: String,
      required: true,
      maxlength: Number(Constants.MAX_RESPONSE_MESSAGE_ID_LENGTH),
    },
    clientRequestId: { type: String, required: true, maxlength: 128 },
    fingerprint: { type: String, required: true, minlength: 43, maxlength: 64 },
    laneId: { type: String, required: true, maxlength: 128 },
    sequence: { type: Number, min: 1 },
    reservationWriterId: { type: String, maxlength: 128 },
    activeSlot: { type: Number, min: 0, max: 99 },
    admissionSlot: { type: Boolean },
    status: {
      type: String,
      enum: ['reserving', 'queued', 'claimed', 'admitted', 'cancelled', 'dead'],
      required: true,
      default: 'reserving',
    },
    priority: { type: Boolean, required: true, default: false },
    text: { type: String, required: true, maxlength: 32_768 },
    files: { type: [fileRefSchema], default: undefined },
    quotes: { type: [String], default: undefined },
    /** Set, if only to an empty list, once plugins have read the message. */
    pluginContext: {
      type: [{ _id: false, plugin: String, text: String }],
      default: undefined,
    },
    manualSkills: { type: [String], default: undefined },
    codeApprovalMode: { type: String, enum: [...CODE_APPROVAL_MODES] },
    codeApprovalModeSentAt: { type: Date },
    reasoningOverride: { type: reasoningOverrideSchema },
    openidSession: { type: String, select: false },
    sessionTarget: {
      type: new Schema(
        {
          document: { type: String, required: true },
          revision: { type: String, default: null },
          ceiling: { type: Number, min: 1, max: Number.MAX_SAFE_INTEGER },
        },
        { _id: false },
      ),
      default: undefined,
    },
    expectedPredecessorCreatedAt: { type: Number, min: 0 },
    afterStop: { type: Boolean },
    attempts: { type: Number, required: true, default: 0, min: 0 },
    availableAt: { type: Date, required: true },
    deliveryKey: { type: String, maxlength: 128 },
    deliveryState: {
      type: String,
      enum: ['pending', 'publishing', 'published', 'retiring', 'retired'],
      required: true,
      default: 'pending',
    },
    scheduledAt: { type: Date },
    steerSource: { type: steerSourceSchema },
    ephemeralRun: { type: ephemeralRunSchema },
    claimId: { type: String, maxlength: 128 },
    claimBy: { type: String, maxlength: 256 },
    claimUntil: { type: Date },
    admissionStartedAt: { type: Date },
    admissionId: { type: String, maxlength: 128 },
    admissionEffectivePredecessorCreatedAt: { type: Number, min: 0 },
    admissionLineagePredecessorId: { type: String, maxlength: 128 },
    admissionProtocolVersion: { type: Number, enum: [2] },
    reconciliationAvailableAt: { type: Date },
    reconciliationClaimId: { type: String, maxlength: 128 },
    reconciliationClaimBy: { type: String, maxlength: 256 },
    reconciliationClaimUntil: { type: Date },
    reconciliationAttempts: { type: Number, min: 0 },
    terminalReceipt: { type: terminalReceiptSchema },
    waiting: { type: Boolean },
  },
  { timestamps: true },
);

queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, clientRequestId: 1 },
  { unique: true },
);
queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, sequence: 1 },
  {
    name: 'agent_queued_turn_sequence',
    unique: true,
    partialFilterExpression: { sequence: { $exists: true } },
  },
);
queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, activeSlot: 1 },
  {
    name: 'agent_queued_turn_active_capacity',
    unique: true,
    partialFilterExpression: { activeSlot: { $exists: true } },
  },
);
queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, laneId: 1, status: 1 },
  {
    name: 'agent_queued_turn_claim_lane',
    unique: true,
    partialFilterExpression: { status: 'claimed' },
  },
);
queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, laneId: 1 },
  {
    name: 'agent_queued_turn_admission_started_lane',
    unique: true,
    /** `admissionStartedAt` is written by both legacy and current workers and
     * survives legacy `dead/ADMISSION_INDETERMINATE` quarantine. This is the
     * cross-version fence after a claim crosses the provider boundary. */
    partialFilterExpression: { admissionStartedAt: { $exists: true } },
  },
);
queuedTurnSchema.index(
  { tenantId: 1, user: 1, conversationId: 1, laneId: 1, admissionSlot: 1 },
  {
    name: 'agent_queued_turn_admission_slot',
    unique: true,
    partialFilterExpression: { admissionSlot: true },
  },
);
queuedTurnSchema.index(
  {
    tenantId: 1,
    user: 1,
    conversationId: 1,
    status: 1,
    priority: -1,
    availableAt: 1,
    sequence: 1,
  },
  { name: 'agent_queued_turn_claim' },
);
queuedTurnSchema.index(
  {
    tenantId: 1,
    user: 1,
    conversationId: 1,
    status: 1,
    priority: -1,
    sequence: 1,
  },
  { name: 'agent_queued_turn_active' },
);
/** Delivery retirement looks turns up by `deliveryKey` alone; most turns never carry one. */
queuedTurnSchema.index(
  { deliveryKey: 1 },
  {
    name: 'agent_queued_turn_delivery_key',
    partialFilterExpression: { deliveryKey: { $exists: true } },
  },
);
/** Re-fetches the rows a reconciliation sweep just claimed. */
queuedTurnSchema.index(
  { reconciliationClaimId: 1 },
  {
    name: 'agent_queued_turn_reconciliation_claim',
    partialFilterExpression: { reconciliationClaimId: { $exists: true } },
  },
);
/** Retention release and conversion check whether any waiting turn still references a file.
 *  Partial on rows that carry a file, so file-less turns never write to it; the scan query
 *  names the same `files.0` predicate. */
queuedTurnSchema.index(
  { tenantId: 1, 'files.file_id': 1, status: 1 },
  {
    name: 'agent_queued_turn_files',
    partialFilterExpression: { 'files.0': { $exists: true } },
  },
);
queuedTurnSchema.index({ tenantId: 1, user: 1, status: 1, claimUntil: 1 });
queuedTurnSchema.index({ status: 1, createdAt: 1, _id: 1 });
queuedTurnSchema.index({
  status: 1,
  reconciliationAvailableAt: 1,
  reconciliationClaimUntil: 1,
  _id: 1,
});
queuedTurnSchema.index({
  status: 1,
  scheduledAt: 1,
  availableAt: 1,
  sequence: 1,
});

export default queuedTurnSchema;
