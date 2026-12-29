import { Schema } from 'mongoose';
import type {
  ChannelRunView,
  ChannelRunPrincipal,
  ChannelDeliveryReceipt,
  ChannelIngestedFile,
  ChannelSkippedFile,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface ChannelRunInboundFiles {
  ingested: ChannelIngestedFile[];
  skipped: ChannelSkippedFile[];
}

export interface ChannelRunRecord
  extends Omit<
    ChannelRunView,
    'revision' | 'live' | 'conversationUrl' | 'signInUrl' | 'inboundFiles'
  > {
  inboundFiles?: ChannelRunInboundFiles;
  tenantId: string;
  agentId: string;
  workspaceId?: string;
  laneId: string;
  principal: ChannelRunPrincipal;
  payloadHash: string;
  receivedAt: number;
  leaseOwner?: string;
  leaseEpoch: number;
  leaseExpiresAt: number;
  /** Durable fairness stamp; not execution authority or a retry policy. */
  claimCheckedAt?: number;
  /** Persisted before dispatch; every retry attaches to this exact identity. */
  execution?: {
    protocol?: 'responses';
    responseId?: string;
    apiKeyId?: string;
    encryptedApiKey?: string;
    requestId: string;
    conversationId: string;
    parentMessageId: string;
    generationCreatedAt?: number;
    deliveryKey?: string;
    enqueueAttemptedAt?: number;
    /** Pinned hydrated Slack thread context for deterministic Responses replay across retries. */
    threadContext?: string;
    /** Pinned Slack Assistant viewed channel metadata cue (`null` when a prior channel cue cleared). */
    viewedChannelId?: string | null;
    /** Pinned like the context above, because every retry must send the same request. */
    timezone?: string;
  };
  errorCode?: string;
  deliveredAt?: number;
  /** This server stopped the run because its person may not have it any more. A run with that
   * `errorCode` and without this was stopped by a server from before an update. */
  revokedAt?: number;
  /** How far the person of a run that an update stopped has heard of it. */
  notice?: ChannelRunNotice;
}

export interface ChannelRunNotice {
  /** One gateway works on it until then. */
  leaseUntil?: number;
  /** The person read why the run stopped. */
  toldAt?: number;
  /** Nothing is left to say or to take back. */
  doneAt?: number;
}

export interface ChannelLaneRecord {
  tenantId: string;
  userId: string;
  channelId: string;
  laneId: string;
  nextSequence: number;
  activeRunId?: string;
  conversationId?: string;
  responseId?: string;
  /**
   * Set once a run of this thread was private, and never removed: every later run is private too.
   * It holds where the private answers go on. An older server knows only the two fields above, so
   * it never continues a private answer in public.
   */
  private?: { runId: string; conversationId?: string; responseId?: string };
  /** Latest consumed Slack input message key in this actor lane's completed runs. */
  lastExternalMessageKey?: string;
  /** Confirmed Slack message keys delivered by the last completed run in this actor lane. */
  lastDeliveredMessageKeys?: string[];
  /** Most recent Slack Assistant viewed channel cue surfaced in this actor lane. */
  lastViewedChannelId?: string;
  stopObservation?: {
    scopeId: string;
    eventAt: number;
    before: number;
    runId?: string;
    epoch?: number;
    /** The lane of the run, when a document of its own holds the observation. */
    laneId?: string;
  };
  /** Stored, and not yet compared with the deletion of its account. */
  unchecked?: boolean;
}

export function createChannelRunModel(
  mongoose: typeof import('mongoose'),
): Model<ChannelRunRecord> {
  const receipt = new Schema<ChannelDeliveryReceipt>(
    {
      operationId: { type: String, required: true },
      outcome: {
        type: String,
        required: true,
        enum: ['planned', 'inflight', 'confirmed', 'retryable', 'unknown', 'permanent_failure'],
      },
      attempts: { type: Number, required: true },
      externalMessageKey: String,
      externalFileId: String,
      retryAt: Number,
      errorCode: String,
      upload: {
        type: new Schema(
          {
            fileId: { type: String, required: true },
            stage: {
              type: String,
              required: true,
              enum: ['allocated', 'uploaded'],
            },
          },
          { _id: false },
        ),
      },
    },
    { _id: false },
  );
  const schema = new Schema<ChannelRunRecord>(
    {
      tenantId: { type: String, required: true },
      channelId: { type: String, required: true },
      agentId: { type: String, required: true },
      workspaceId: String,
      laneId: { type: String, required: true },
      runId: { type: String, required: true },
      state: {
        type: String,
        required: true,
        enum: [
          'queued',
          'executing',
          'requires_action',
          'delivering',
          'delivered',
          'failed',
          'cancelled',
          'blocked',
        ],
      },
      admission: { type: Schema.Types.Mixed, required: true },
      principal: { type: Schema.Types.Mixed, required: true },
      payloadHash: { type: String, required: true },
      sequence: { type: Number, required: true },
      receivedAt: { type: Number, required: true },
      leaseOwner: String,
      leaseEpoch: { type: Number, required: true, default: 0 },
      leaseExpiresAt: { type: Number, required: true, default: 0 },
      claimCheckedAt: { type: Number, default: 0 },
      execution: Schema.Types.Mixed,
      snapshot: Schema.Types.Mixed,
      progress: Schema.Types.Mixed,
      preview: Schema.Types.Mixed,
      privacy: Schema.Types.Mixed,
      plan: Schema.Types.Mixed,
      inboundFiles: Schema.Types.Mixed,
      receipts: { type: [receipt], required: true, default: [] },
      cancellationRequested: { type: Boolean, required: true, default: false },
      errorCode: String,
      deliveredAt: Number,
      revokedAt: Number,
      notice: Schema.Types.Mixed,
    },
    { timestamps: true, minimize: false },
  );
  schema.index({ tenantId: 1, runId: 1 }, { unique: true });
  schema.index({ tenantId: 1, 'principal.userId': 1 });
  schema.index({ tenantId: 1, 'principal.userId': 1, receivedAt: -1 });
  schema.index(
    {
      tenantId: 1,
      channelId: 1,
      'admission.actor.teamId': 1,
      'admission.actor.appId': 1,
      'admission.eventId': 1,
    },
    { unique: true, name: 'channel_run_event_v2' },
  );
  schema.index({ tenantId: 1, laneId: 1, sequence: 1 }, { unique: true });
  schema.index(
    { tenantId: 1, laneId: 1, state: 1, sequence: 1 },
    { name: 'channel_run_active_predecessor' },
  );
  schema.index({ tenantId: 1, channelId: 1, state: 1, leaseExpiresAt: 1, receivedAt: 1 });
  schema.index(
    {
      tenantId: 1,
      channelId: 1,
      state: 1,
      claimCheckedAt: 1,
      receivedAt: 1,
      sequence: 1,
      leaseExpiresAt: 1,
    },
    { name: 'channel_run_fair_claim' },
  );
  schema.index({ state: 1, _id: 1 });
  schema.index(
    { state: 1, claimCheckedAt: 1, receivedAt: 1, sequence: 1, leaseExpiresAt: 1 },
    {
      name: 'channel_run_shared_discovery',
      partialFilterExpression: { workspaceId: { $exists: true } },
    },
  );
  schema.index({
    workspaceId: 1,
    'admission.actor.externalUserId': 1,
    'admission.externalThreadKey': 1,
    receivedAt: -1,
  });
  schema.index({ workspaceId: 1, 'receipts.externalMessageKey': 1 });
  schema.index({ workspaceId: 1, 'progress.externalMessageKey': 1 });
  schema.index({ tenantId: 1, channelId: 1, 'receipts.externalMessageKey': 1 });
  /** The newest message of a connection, for its admin page. */
  schema.index({ tenantId: 1, channelId: 1, receivedAt: -1 });
  applyTenantIsolation(schema);
  return mongoose.models.ChannelRun ?? mongoose.model<ChannelRunRecord>('ChannelRun', schema);
}

export function createChannelLaneModel(
  mongoose: typeof import('mongoose'),
): Model<ChannelLaneRecord> {
  const schema = new Schema<ChannelLaneRecord>(
    {
      tenantId: { type: String, required: true },
      userId: { type: String, required: true },
      channelId: { type: String, required: true },
      laneId: { type: String, required: true },
      nextSequence: { type: Number, required: true, default: 0 },
      activeRunId: String,
      conversationId: String,
      responseId: String,
      private: Schema.Types.Mixed,
      lastExternalMessageKey: String,
      lastDeliveredMessageKeys: [String],
      lastViewedChannelId: String,
      stopObservation: {
        type: new Schema(
          {
            scopeId: { type: String, required: true },
            eventAt: Number,
            before: Number,
            runId: String,
            epoch: Number,
            laneId: String,
          },
          { _id: false },
        ),
      },
      unchecked: Boolean,
    },
    { timestamps: true },
  );
  schema.index({ unchecked: 1 }, { sparse: true });
  schema.index({ tenantId: 1, laneId: 1 }, { unique: true });
  schema.index(
    { tenantId: 1, channelId: 1, 'stopObservation.scopeId': 1 },
    { partialFilterExpression: { 'stopObservation.scopeId': { $type: 'string' } } },
  );
  schema.index({ tenantId: 1, userId: 1 });
  applyTenantIsolation(schema);
  return mongoose.models.ChannelLane ?? mongoose.model<ChannelLaneRecord>('ChannelLane', schema);
}
