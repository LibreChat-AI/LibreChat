import { Schema } from 'mongoose';
import type { DiscordDestination, DiscordBindingGrant } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from '../plugins/tenantIsolation';

export interface BindingRecord extends DiscordDestination {
  tenantId?: string;
  installationOwner: string;
  applicationOwner: string;
  revision?: string;
  current?: DiscordBindingGrant;
  pending?: DiscordBindingGrant & { expiresAt?: Date; leaseId?: string };
}

export function createBindingModel(db: typeof import('mongoose')): Model<BindingRecord> {
  const existing = db.models.DiscordBinding;
  if (existing) return existing;
  const grant = new Schema<NonNullable<BindingRecord['pending']>>(
    {
      agentId: { type: String, required: true },
      createdBy: { type: String, required: true },
      installationRevision: { type: String, required: true },
      token: { type: String, required: true },
      channelName: String,
    },
    { _id: false },
  );
  const schema = new Schema<BindingRecord>({
    tenantId: { type: String, immutable: true },
    installationOwner: { type: String, immutable: true, required: true },
    applicationOwner: { type: String, immutable: true, required: true },
    applicationId: { type: String, required: true, immutable: true },
    guildId: { type: String, required: true, immutable: true },
    installationId: { type: String, required: true, immutable: true },
    externalChannelId: { type: String, required: true, immutable: true },
    revision: String,
    current: grant,
    pending: grant.clone().add({ expiresAt: Date, leaseId: String }),
  });
  schema.index({ tenantId: 1, installationId: 1, externalChannelId: 1 }, { unique: true });
  schema.index({ tenantId: 1, 'current.agentId': 1, _id: 1 });
  schema.index({ tenantId: 1, 'current.createdBy': 1 });
  schema.index({ tenantId: 1, 'pending.createdBy': 1 });
  schema.index({ tenantId: 1, installationOwner: 1 });
  schema.index({ tenantId: 1, applicationOwner: 1 });
  applyTenantIsolation(schema);
  return db.model<BindingRecord>('DiscordBinding', schema);
}
