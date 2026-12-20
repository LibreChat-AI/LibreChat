import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** Per-user preferred Slack agent channel for new DM and Assistant threads in a workspace. */
export interface SlackUserPreferenceRecord {
  tenantId: string;
  workspaceId: string;
  externalUserId: string;
  userId: string;
  channelId: string;
  updatedAtMs: number;
}

export function createSlackUserPreferenceModel(
  mongoose: typeof import('mongoose'),
): Model<SlackUserPreferenceRecord> {
  const schema = new Schema<SlackUserPreferenceRecord>(
    {
      tenantId: { type: String, required: true },
      workspaceId: { type: String, required: true },
      externalUserId: { type: String, required: true },
      userId: { type: String, required: true },
      channelId: { type: String, required: true },
      updatedAtMs: { type: Number, required: true },
    },
    { timestamps: true },
  );
  schema.index(
    { tenantId: 1, workspaceId: 1, externalUserId: 1 },
    { unique: true, name: 'slack_user_preference_actor' },
  );
  schema.index({ tenantId: 1, userId: 1 });
  schema.index({ tenantId: 1, channelId: 1 });
  schema.index({ tenantId: 1, workspaceId: 1 });
  applyTenantIsolation(schema);
  return (
    mongoose.models.SlackUserPreference ??
    mongoose.model<SlackUserPreferenceRecord>('SlackUserPreference', schema)
  );
}
