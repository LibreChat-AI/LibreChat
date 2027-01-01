import { Schema } from 'mongoose';
import { watchHolds, SUBSCRIBE_INSTRUCTIONS_MAX } from 'librechat-data-provider';
import type { Watch } from 'librechat-data-provider';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface WatchRecord extends Omit<Watch, 'user' | 'createdAt' | 'expiresAt'> {
  user: Types.ObjectId;
  /**
   * The watch's place among its conversation's, below the per-conversation limit. Unique per
   * conversation, so two servers adding at once cannot both take the last place.
   */
  slot: number;
  createdAt: Date;
  /** Read by the TTL index: the server removes the watch once this time has passed. */
  expiresAt: Date;
}

/** Longest display label kept for a watched item, such as `owner/repo#123`. */
export const WATCH_LABEL_MAX_LENGTH = 256;
/** Longest stored page address of a watched item. */
export const WATCH_URL_MAX_LENGTH = 2048;
/** Longest stored id of the delivery that started a claimed conversation. */
export const WATCH_ORIGIN_MAX_LENGTH = 256;

export function createAgentEventWatchModel(
  mongoose: typeof import('mongoose'),
): Model<WatchRecord> {
  const existing = mongoose.models.AgentEventWatch as Model<WatchRecord> | undefined;
  if (existing) return existing;
  const schema = new Schema<WatchRecord>(
    {
      id: { type: String, required: true },
      user: { type: Schema.Types.ObjectId, required: true },
      tenantId: String,
      conversationId: { type: String, required: true },
      agentId: { type: String, required: true },
      subscription: { type: String, required: true },
      connection: { type: String, required: true },
      item: { type: String, required: true },
      slot: { type: Number, required: true, min: 0 },
      label: { type: String, required: true, maxlength: WATCH_LABEL_MAX_LENGTH },
      url: { type: String, maxlength: WATCH_URL_MAX_LENGTH },
      origin: { type: String, maxlength: WATCH_ORIGIN_MAX_LENGTH },
      pending: Boolean,
      madeBy: { type: String, enum: ['agent'] },
      instructions: { type: String, maxlength: SUBSCRIBE_INSTRUCTIONS_MAX },
      events: { type: [String], default: undefined },
      tools: Boolean,
      bots: Boolean,
      needs: {
        type: new Schema(
          { tools: { type: [String], required: true }, why: String },
          { _id: false },
        ),
        default: undefined,
      },
      held: { type: String, enum: watchHolds },
      expiresAt: { type: Date, required: true },
    },
    { timestamps: { createdAt: true, updatedAt: false } },
  );
  schema.index({ id: 1 }, { unique: true });
  // Routing: the watches on a connection that follow one item. Read for every routed event.
  schema.index({ connection: 1, item: 1 });
  // One watch per item in a conversation, and a conversation's watches for its owner.
  schema.index({ user: 1, conversationId: 1, item: 1 }, { unique: true });
  // The limit: a conversation's watches each hold one of its places.
  schema.index({ user: 1, conversationId: 1, slot: 1 }, { unique: true });
  // A subscription's watches, removed with it.
  schema.index({ subscription: 1 });
  // One conversation per group key for a subscription that groups its runs: the watch its
  // first event with a key made is the claim, and a second event with the key cannot claim it
  // again. Watches the agent made from a chat hold no origin and are not held to it.
  schema.index(
    { subscription: 1, item: 1 },
    { unique: true, partialFilterExpression: { origin: { $type: 'string' } } },
  );
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  return mongoose.model<WatchRecord>('AgentEventWatch', schema, 'agenteventwatches');
}
