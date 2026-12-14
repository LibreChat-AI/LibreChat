import { Schema } from 'mongoose';
import type { DiscordRegistration } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

export interface ConfirmationReceipt {
  token: string;
  linkId: string;
  revision: string;
  generation: string;
  epoch?: number;
  eventId: string;
  leaseUntil: Date;
  expiresAt: Date;
}
export interface ApplicationRecord {
  _id: string;
  tenantId?: string;
  createdBy: string;
  generation: string;
  credentialEpoch: number;
  revision: string;
  pendingUntil?: Date;
  /** Set while a removal runs; configuration is refused until the row is gone. */
  removing?: Date;
  /** The generation and owner a transfer left; set until its servers, channels and links have moved. */
  movedFrom?: { generation: string; owner: string };
  botUserId?: string;
  publicKey?: string;
  name?: string;
  /** Public image hashes: the application's icon and its bot user's avatar. */
  icon?: string;
  avatar?: string;
  /** When the images were last read from Discord, successfully or not. */
  iconCheckedAt?: Date;
  registration?: DiscordRegistration;
  confirmation?: ConfirmationReceipt;
  registrationChange?: { previous: string; next: DiscordRegistration };
  healthStatus?: 'token_invalid';
  healthObservedAt?: number;
  encryptedBotToken?: string;
  encryptedClientSecret?: string;
}

/** The application ID is globally unique, including while its first grant is pending. */
export function createApplicationModel(db: typeof import('mongoose')): Model<ApplicationRecord> {
  const existing = db.models.DiscordApplication;
  if (existing) return existing;
  const schema = new Schema<ApplicationRecord>({
    _id: String,
    tenantId: { type: String, immutable: true },
    createdBy: { type: String, required: true, immutable: true },
    credentialEpoch: { type: Number, default: 0, required: true },
    generation: { type: String, immutable: true, required: true },
    revision: { type: String, required: true },
    pendingUntil: Date,
    removing: Date,
    movedFrom: new Schema({ generation: String, owner: String }, { _id: false }),
    botUserId: String,
    publicKey: String,
    name: String,
    icon: String,
    avatar: String,
    iconCheckedAt: Date,
    registrationChange: { type: Schema.Types.Mixed, select: false },
    confirmation: { type: Schema.Types.Mixed, select: false },
    registration: { type: Schema.Types.Mixed, select: false },
    healthStatus: { type: String, enum: ['token_invalid'] },
    healthObservedAt: Number,
    encryptedBotToken: { type: String, select: false },
    encryptedClientSecret: { type: String, select: false },
  });
  schema.index({ pendingUntil: 1 }, { expireAfterSeconds: 0 });
  schema.index({ tenantId: 1, createdBy: 1 });
  schema.index({ tenantId: 1, _id: 1 });
  applyTenantIsolation(schema);
  return db.model<ApplicationRecord>('DiscordApplication', schema);
}
