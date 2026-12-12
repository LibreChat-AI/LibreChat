import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

export interface GuildRecord {
  _id: string;
  tenantId?: string;
  applicationId: string;
  generation: string;
  credentialEpoch: number;
  applicationOwner: string;
  createdBy: string;
  guildId: string;
  name?: string;
  /** Discord's public icon hash; absent when the server has none or it was never read. */
  icon?: string;
  /** When the icon was last read from Discord, successfully or not. */
  iconCheckedAt?: Date;
  revision: string;
  state: 'pending' | 'active' | 'disconnected';
  pendingUntil?: Date;
}

export function createGuildModel(db: typeof import('mongoose')): Model<GuildRecord> {
  const existing = db.models.DiscordGuild;
  if (existing) return existing;
  const schema = new Schema<GuildRecord>({
    _id: String,
    tenantId: { type: String, immutable: true },
    applicationId: { type: String, required: true, immutable: true },
    credentialEpoch: { type: Number, required: true },
    generation: { type: String, required: true, immutable: true },
    applicationOwner: { type: String, required: true, immutable: true },
    createdBy: { type: String, required: true, immutable: true },
    guildId: { type: String, required: true, immutable: true },
    name: String,
    icon: String,
    iconCheckedAt: Date,
    revision: { type: String, required: true },
    state: { type: String, required: true, enum: ['pending', 'active', 'disconnected'] },
    pendingUntil: Date,
  });
  schema.index({ tenantId: 1, applicationId: 1, generation: 1, guildId: 1 }, { unique: true });
  schema.index({ pendingUntil: 1 }, { expireAfterSeconds: 0 });
  schema.index({ tenantId: 1, createdBy: 1 });
  schema.index({ tenantId: 1, applicationOwner: 1 });
  schema.index({ tenantId: 1, _id: 1 });
  applyTenantIsolation(schema);
  return db.model<GuildRecord>('DiscordGuild', schema);
}
