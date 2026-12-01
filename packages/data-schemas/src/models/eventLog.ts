import { Schema } from 'mongoose';
import type { EventActivityOutcome } from 'librechat-data-provider';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/**
 * What one event did for one subscription. It holds only what names the event, never its
 * text: the event type, the item's key and label, who caused it, and stable codes.
 */
export interface EventLogRecord {
  /** One event for one subscription, whatever it was routed as: unique. */
  key: string;
  /** The event and subscription, shared by every chat the event reaches under it. */
  pair: string;
  user: Types.ObjectId;
  tenantId?: string;
  subscription: string;
  agentId: string;
  connection: string;
  type: string;
  /** The item's stored key, such as `github:pr:<repository id>#<number>`. */
  item?: string;
  label?: string;
  url?: string;
  actor?: string;
  occurredAt?: Date;
  /** When it arrived: the order an owner reads them in. */
  at: Date;
  outcome: EventActivityOutcome;
  mode?: 'start' | 'continue';
  reason?: string;
  rule?: number;
  /** The trigger queue's key for the run it was queued as, which the run's row also holds. */
  delivery?: string;
  /** Read by the TTL index: the server removes the entry once this time has passed. */
  expiresAt: Date;
}

/** Longest label and page address kept, as for a watch. */
export const EVENT_LOG_LABEL_MAX_LENGTH = 256;
export const EVENT_LOG_URL_MAX_LENGTH = 2048;

export function createAgentEventLogModel(
  mongoose: typeof import('mongoose'),
): Model<EventLogRecord> {
  const existing = mongoose.models.AgentEventLog as Model<EventLogRecord> | undefined;
  if (existing) return existing;
  const schema = new Schema<EventLogRecord>(
    {
      key: { type: String, required: true },
      pair: { type: String, required: true },
      user: { type: Schema.Types.ObjectId, required: true },
      tenantId: String,
      subscription: { type: String, required: true },
      agentId: { type: String, required: true },
      connection: { type: String, required: true },
      type: { type: String, required: true, maxlength: 128 },
      item: { type: String, maxlength: 512 },
      label: { type: String, maxlength: EVENT_LOG_LABEL_MAX_LENGTH },
      url: { type: String, maxlength: EVENT_LOG_URL_MAX_LENGTH },
      actor: { type: String, maxlength: 256 },
      occurredAt: Date,
      at: { type: Date, required: true },
      outcome: {
        type: String,
        required: true,
        enum: ['pending', 'queued', 'duplicate', 'skipped', 'failed'],
      },
      mode: { type: String, enum: ['start', 'continue'] },
      reason: { type: String, maxlength: 64 },
      rule: { type: Number, min: 0 },
      delivery: { type: String, maxlength: 512 },
      expiresAt: { type: Date, required: true },
    },
    { versionKey: false },
  );
  schema.index({ key: 1 }, { unique: true });
  // What was queued for an event and subscription before, read once per delivery.
  schema.index({ pair: 1 });
  // An owner's read of one subscription's entries, the latest first, ties in key order.
  schema.index({ subscription: 1, at: -1, key: -1 });
  // An owner's read across their subscriptions, and a manager's across the tenant's.
  schema.index({ user: 1, at: -1, key: -1 });
  schema.index({ tenantId: 1, at: -1, key: -1 });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  return mongoose.model<EventLogRecord>('AgentEventLog', schema, 'agenteventlogs');
}
