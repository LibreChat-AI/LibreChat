import { Schema } from 'mongoose';
import type {
  ProviderChannelExternalIdentity,
  ChannelExternalIdentity,
} from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface ChannelIdentityRecord {
  tenantId: string;
  identity: ChannelExternalIdentity;
  linkId: string;
  revision: string;
  state: 'pending' | 'accepted' | 'active' | 'revoked';
  ticketHash: string;
  ticketExpiresAtMs: number;
  expiresAtMs: number;
  userId?: string;
  accountLabel?: string;
  slackReply?: {
    encryptedUrl: string;
    expiresAtMs: number;
    attempt: string;
    claimed?: boolean;
  };
  /** Stored, and not yet compared with the deletion of its channel or account. */
  unchecked?: boolean;
}

export function createChannelIdentityModel(
  mongoose: typeof import('mongoose'),
): Model<ChannelIdentityRecord> {
  const identity = new Schema<ProviderChannelExternalIdentity>(
    {
      tenantId: { type: String, required: true },
      channelId: { type: String, required: true },
      channelRevision: { type: String, required: true },
      provider: { type: String, enum: ['discord'] },
      applicationId: String,
      guildId: String,
      teamId: { type: String, required: true },
      externalUserId: { type: String, required: true },
      agentId: { type: String, required: true },
    },
    { _id: false },
  );
  const schema = new Schema<ChannelIdentityRecord>(
    {
      tenantId: { type: String, required: true },
      identity: { type: identity, required: true },
      linkId: { type: String, required: true },
      revision: { type: String, required: true },
      state: { type: String, enum: ['pending', 'accepted', 'active', 'revoked'], required: true },
      ticketHash: { type: String, required: true, select: false },
      ticketExpiresAtMs: { type: Number, required: true },
      expiresAtMs: { type: Number, required: true },
      userId: String,
      accountLabel: String,
      slackReply: {
        type: new Schema(
          {
            encryptedUrl: { type: String, required: true },
            expiresAtMs: { type: Number, required: true },
            attempt: { type: String, required: true },
            claimed: Boolean,
          },
          { _id: false },
        ),
        select: false,
      },
      unchecked: Boolean,
    },
    { timestamps: true },
  );
  schema.index(
    { tenantId: 1, 'identity.channelId': 1, 'identity.teamId': 1, 'identity.externalUserId': 1 },
    { unique: true },
  );
  schema.index({ tenantId: 1, 'identity.teamId': 1, 'identity.externalUserId': 1, state: 1 });
  schema.index({ tenantId: 1, linkId: 1 }, { unique: true });
  schema.index({ tenantId: 1, ticketHash: 1 }, { unique: true });
  schema.index({ tenantId: 1, userId: 1, _id: 1 });
  schema.index({ unchecked: 1 }, { sparse: true });
  applyTenantIsolation(schema);
  return (
    mongoose.models.ChannelIdentity ??
    mongoose.model<ChannelIdentityRecord>('ChannelIdentity', schema)
  );
}
