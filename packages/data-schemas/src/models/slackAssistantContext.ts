import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** Opaque Slack channel context viewed alongside an AI Assistant split-view thread. */
export interface SlackAssistantContextRecord {
  tenantId: string;
  channelId: string;
  teamId: string;
  externalUserId: string;
  externalThreadKey: string;
  userId: string;
  viewedChannelId?: string;
  viewedTeamId?: string;
  eventAtUs?: number;
  updatedAtMs: number;
  expiresAt: Date;
}

export function createSlackAssistantContextModel(
  mongoose: typeof import('mongoose'),
): Model<SlackAssistantContextRecord> {
  const schema = new Schema<SlackAssistantContextRecord>(
    {
      tenantId: { type: String, required: true },
      channelId: { type: String, required: true },
      teamId: { type: String, required: true },
      externalUserId: { type: String, required: true },
      externalThreadKey: { type: String, required: true },
      userId: { type: String, required: true },
      viewedChannelId: String,
      viewedTeamId: String,
      eventAtUs: Number,
      updatedAtMs: { type: Number, required: true },
      expiresAt: { type: Date, required: true },
    },
    { timestamps: true },
  );
  schema.index(
    { tenantId: 1, channelId: 1, teamId: 1, externalUserId: 1, externalThreadKey: 1 },
    { unique: true, name: 'slack_assistant_context_thread' },
  );
  schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  schema.index({ tenantId: 1, userId: 1 });
  schema.index({ tenantId: 1, channelId: 1 });
  applyTenantIsolation(schema);
  return (
    mongoose.models.SlackAssistantContext ??
    mongoose.model<SlackAssistantContextRecord>('SlackAssistantContext', schema)
  );
}
