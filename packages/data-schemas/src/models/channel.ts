import { Schema } from 'mongoose';
import { CHANNEL_THREAD_CONTEXTS } from 'librechat-data-provider';
import type { AgentChannel } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

export interface AgentChannelRecord extends AgentChannel {
  encryptedBotToken?: string;
  encryptedSigningSecret?: string;
  /** Stored, and not yet compared with the deletion of its creator or the channel. Also set by an
   * activation that can still be undone. */
  unchecked?: boolean;
  /** When Slack may next be asked for the app of the stored bot token, in epoch milliseconds. */
  appCheckAt?: number;
}

export function createAgentChannelModel(
  mongoose: typeof import('mongoose'),
): Model<AgentChannelRecord> {
  const schema = new Schema<AgentChannelRecord>(
    {
      channelId: { type: String, required: true },
      tenantId: String,
      agentId: { type: String, required: true },
      createdBy: { type: String, required: true },
      type: { type: String, enum: ['slack'], required: true },
      status: {
        type: String,
        enum: ['pending_install', 'active', 'disabled', 'deleting'],
        required: true,
      },
      credentialMode: { type: String, enum: ['shared', 'per_user'], required: true },
      threadContext: { type: String, enum: CHANNEL_THREAD_CONTEXTS },
      revision: { type: String, required: true },
      workspaceId: String,
      slack: { teamId: String, appId: String, botUserId: String, appIdVerified: Boolean },
      encryptedBotToken: { type: String, select: false },
      encryptedSigningSecret: { type: String, select: false },
      unchecked: Boolean,
      appCheckAt: Number,
      gatewayStartedAt: Number,
    },
    { timestamps: true },
  );
  schema.index({ channelId: 1 }, { unique: true });
  schema.index({ tenantId: 1, agentId: 1 });
  schema.index({ tenantId: 1, createdBy: 1 });
  schema.index(
    /* Serves status lookups and the paged workspace agent list (active, oldest first). */
    { tenantId: 1, workspaceId: 1, status: 1, _id: 1 },
    { partialFilterExpression: { workspaceId: { $type: 'string' } } },
  );
  schema.index({ status: 1, _id: 1 });
  schema.index({ unchecked: 1 }, { sparse: true });
  applyTenantIsolation(schema);
  return mongoose.models.AgentChannel ?? mongoose.model<AgentChannelRecord>('AgentChannel', schema);
}
