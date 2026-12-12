import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

/** One-use state of a Discord identity proof; codes, verifiers and tokens are never persisted. */
export interface DiscordProofRecord {
  tenantId?: string;
  stateHash: string;
  nonceHash: string;
  userId: string;
  sessionId: string;
  applicationId: string;
  ticketHash: string;
  revision: string;
  expiresAt: Date;
}
export type DiscordProofView = Omit<DiscordProofRecord, 'stateHash' | 'nonceHash'>;

export function createDiscordProofModel(
  mongoose: typeof import('mongoose'),
): Model<DiscordProofRecord> {
  const existing = mongoose.models.DiscordProof;
  if (existing) return existing;
  const schema = new Schema<DiscordProofRecord>(
    {
      tenantId: { type: String, immutable: true },
      stateHash: { type: String, required: true, immutable: true, select: false },
      nonceHash: { type: String, required: true, immutable: true, select: false },
      userId: { type: String, required: true, immutable: true },
      sessionId: { type: String, required: true, immutable: true },
      applicationId: { type: String, required: true, immutable: true },
      ticketHash: { type: String, required: true, immutable: true },
      revision: { type: String, required: true, immutable: true },
      expiresAt: { type: Date, required: true, immutable: true },
    },
    { timestamps: true },
  );
  schema.index({ stateHash: 1 }, { unique: true });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  schema.index({ tenantId: 1, userId: 1 });
  // One open proof per user and ticket: starting another replaces it.
  schema.index({ tenantId: 1, userId: 1, ticketHash: 1 }, { unique: true });
  applyTenantIsolation(schema);
  return mongoose.model<DiscordProofRecord>('DiscordProof', schema);
}
