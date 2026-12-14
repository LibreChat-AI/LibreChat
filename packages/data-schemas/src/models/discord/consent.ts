import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

export interface ConsentRecord {
  tenantId?: string;
  applicationId: string;
  installationId: string;
  installationOwner: string;
  applicationOwner: string;
  guildId: string;
  channelId: string;
  actorId: string;
  bindingRevision: string;
  registrationGeneration: string;
  linkId: string;
  revision: string;
  state: 'empty' | 'pending' | 'staged' | 'accepted' | 'active' | 'revoked';
  userId?: string;
  label?: string;
  ticketHash: string;
  confirmationHash?: string;
  issuedBy: string;
  acceptedFrom?: string;
  confirmedBy?: string;
  confirmationEpoch?: number;
  /** Discord username of the member who ran `/link`, shown to the browser user before approval. */
  actorHandle?: string;
  /** Discord interactions whose PIN submission was counted against the accepted ticket. */
  pinEvents?: string[];
  expiresAt: Date;
}

/** Fields a revoked or re-issued consent no longer carries. */
export const consentCleared = {
  confirmationHash: '',
  confirmedBy: '',
  acceptedFrom: '',
  label: '',
  actorHandle: '',
  pinEvents: '',
} as const;

export function createConsentModel(db: typeof import('mongoose')): Model<ConsentRecord> {
  const existing = db.models.DiscordConsent;
  if (existing) return existing;
  const schema = new Schema<ConsentRecord>({
    tenantId: { type: String, immutable: true },
    applicationId: { type: String, required: true, immutable: true },
    installationId: { type: String, required: true, immutable: true },
    applicationOwner: { type: String, required: true, immutable: true },
    installationOwner: { type: String, required: true, immutable: true },
    guildId: { type: String, required: true, immutable: true },
    channelId: { type: String, required: true, immutable: true },
    actorId: { type: String, required: true, immutable: true },
    bindingRevision: { type: String, required: true },
    registrationGeneration: { type: String, required: true },
    linkId: { type: String, required: true, immutable: true },
    revision: { type: String, required: true },
    state: {
      type: String,
      required: true,
      enum: ['empty', 'pending', 'staged', 'accepted', 'active', 'revoked'],
    },
    userId: String,
    label: String,
    ticketHash: { type: String, required: true },
    confirmationHash: String,
    issuedBy: { type: String, required: true },
    acceptedFrom: String,
    confirmedBy: String,
    confirmationEpoch: Number,
    actorHandle: String,
    pinEvents: { type: [String], default: undefined },
    expiresAt: { type: Date, required: true },
  });
  schema.index({ tenantId: 1, installationId: 1, channelId: 1, actorId: 1 }, { unique: true });
  schema.index({ tenantId: 1, ticketHash: 1 }, { unique: true });
  schema.index({ tenantId: 1, linkId: 1 }, { unique: true });
  schema.index({ tenantId: 1, userId: 1, _id: 1 });
  schema.index({ tenantId: 1, applicationOwner: 1 });
  schema.index({ tenantId: 1, installationOwner: 1 });
  schema.index({ tenantId: 1, applicationId: 1, registrationGeneration: 1, state: 1 });
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  applyTenantIsolation(schema);
  return db.model<ConsentRecord>('DiscordConsent', schema);
}
