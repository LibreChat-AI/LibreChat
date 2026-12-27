import { Schema } from 'mongoose';
import type { IAgentSecret } from '~/types/agentSecret';

const agentSecretSchema: Schema<IAgentSecret> = new Schema(
  {
    agentId: { type: String, required: true },
    slot: { type: String, required: true, maxlength: 256 },
    fields: { type: [String], default: [] },
    /** Read only by the lookup that is about to use the key. */
    value: { type: String, select: false },
    setBy: { type: String, index: true },
    lost: { type: String, enum: ['account_deleted'] },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

agentSecretSchema.index({ agentId: 1, slot: 1, tenantId: 1 }, { unique: true });

export default agentSecretSchema;
