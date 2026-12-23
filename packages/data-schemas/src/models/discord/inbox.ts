import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

export interface DiscordOccurrence {
  tenantId?: string;
  applicationId: string;
  eventId: string;
  fingerprint: string;
  publicReply?: boolean;
  direct?: true;
  directAuthority?: string;
  encryptedPayload?: string;
  actorKey?: string;
  channelKey?: string;
  applicationSlot?: number;
  actorSlot?: number;
  channelSlot?: number;
  reservation?: {
    replay?: true;
    attempt: string;
    pending: string[];
    rates: string[];
    backend?: 'mongo' | 'redis';
    deadline: Date;
    chargedAt?: Date;
  };
  state:
    | 'admitting'
    | 'refused'
    | 'direct'
    | 'queued'
    | 'processing'
    | 'reply'
    | 'completed'
    | 'expired';
  createdAt: Date;
  leaseId?: string;
  leaseUntil?: Date;
  availableAt?: Date;
  ackReadyAt?: Date;
  replyReadyAt?: Date;
  ackDeadline?: Date;
  attempts?: number;
  /** Failed processing steps; delivery retries count only in `attempts`. */
  failures?: number;
  encryptedReply?: string;
  expiresAt: Date;
  purgeAt: Date;
}

export function createDiscordInboxModel(db: typeof import('mongoose')): Model<DiscordOccurrence> {
  const existing = db.models.DiscordInbox;
  if (existing) return existing;
  const schema = new Schema<DiscordOccurrence>(
    {
      tenantId: { type: String, immutable: true },
      applicationId: { type: String, required: true, immutable: true },
      eventId: { type: String, required: true, immutable: true },
      fingerprint: { type: String, required: true, immutable: true, select: false },
      direct: Boolean,
      directAuthority: { type: String, immutable: true, select: false },
      publicReply: { type: Boolean, immutable: true },
      encryptedPayload: { type: String, select: false },
      actorKey: String,
      channelKey: String,
      applicationSlot: Number,
      actorSlot: Number,
      channelSlot: Number,
      reservation: {
        type: new Schema(
          {
            replay: Boolean,
            attempt: { type: String, required: true },
            pending: [String],
            rates: [String],
            backend: { type: String, enum: ['mongo', 'redis'] },
            deadline: { type: Date, required: true },
            chargedAt: Date,
          },
          { _id: false },
        ),
      },
      leaseId: { type: String, select: false },
      leaseUntil: Date,
      availableAt: Date,
      ackReadyAt: Date,
      replyReadyAt: Date,
      ackDeadline: Date,
      attempts: Number,
      failures: Number,
      encryptedReply: { type: String, select: false },
      state: {
        type: String,
        enum: [
          'admitting',
          'refused',
          'direct',
          'queued',
          'processing',
          'reply',
          'completed',
          'expired',
        ],
        required: true,
      },
      expiresAt: { type: Date, required: true, immutable: true },
      purgeAt: { type: Date, required: true, immutable: true },
    },
    { timestamps: true, writeConcern: { w: 'majority', j: true } },
  );
  schema.index({ applicationId: 1, eventId: 1 }, { unique: true });
  schema.index({ state: 1, applicationId: 1, expiresAt: 1 });
  schema.index(
    { tenantId: 1, applicationId: 1, state: 1, 'reservation.deadline': 1 },
    { partialFilterExpression: { 'reservation.attempt': { $exists: true } } },
  );
  schema.index({ purgeAt: 1 }, { expireAfterSeconds: 0 });
  schema.index(
    { tenantId: 1, applicationId: 1, applicationSlot: 1 },
    { unique: true, partialFilterExpression: { applicationSlot: { $exists: true } } },
  );
  schema.index(
    { tenantId: 1, applicationId: 1, actorKey: 1, actorSlot: 1 },
    { unique: true, partialFilterExpression: { actorSlot: { $exists: true } } },
  );
  schema.index(
    { tenantId: 1, applicationId: 1, channelKey: 1, channelSlot: 1 },
    { unique: true, partialFilterExpression: { channelSlot: { $exists: true } } },
  );
  schema.index(
    { tenantId: 1, applicationId: 1, expiresAt: 1 },
    { partialFilterExpression: { applicationSlot: { $exists: true } } },
  );
  schema.index({ tenantId: 1, applicationId: 1, state: 1, createdAt: 1, _id: 1 });
  schema.index({ tenantId: 1, applicationId: 1, actorKey: 1, channelKey: 1, createdAt: 1, _id: 1 });
  schema.index(
    { tenantId: 1, applicationId: 1, actorKey: 1, channelKey: 1 },
    { unique: true, partialFilterExpression: { state: 'processing' } },
  );
  applyTenantIsolation(schema);
  return db.model<DiscordOccurrence>('DiscordInbox', schema);
}
