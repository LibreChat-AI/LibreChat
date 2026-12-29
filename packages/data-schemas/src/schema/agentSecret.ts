import { Schema } from 'mongoose';
import type { IAgentSecret, IOwnAgentSecret, AgentSecretFieldUse } from '~/types/agentSecret';

const agentSecretSchema: Schema<IAgentSecret> = new Schema(
  {
    agentId: { type: String, required: true },
    name: { type: String, required: true, maxlength: 64 },
    /** Read only by the lookup that is about to use the value. */
    value: { type: String, select: false },
    hosts: { type: [String], default: [] },
    uses: {
      coding: { type: Boolean, default: false },
      fields: {
        type: [
          new Schema<AgentSecretFieldUse>(
            {
              tool: { type: String, required: true },
              field: { type: String, required: true },
              target: { type: String },
              rank: { type: Number },
            },
            { _id: false },
          ),
        ],
        default: undefined,
      },
    },
    note: { type: String },
    setBy: { type: String, index: true },
    setAt: { type: Date },
    lost: { type: String, enum: ['account_deleted'] },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

agentSecretSchema.index({ agentId: 1, name: 1, tenantId: 1 }, { unique: true });

export const ownAgentSecretSchema: Schema<IOwnAgentSecret> = new Schema(
  {
    agentId: { type: String, required: true },
    name: { type: String, required: true, maxlength: 64 },
    userId: { type: String, required: true },
    value: { type: String, required: true, select: false },
    hosts: { type: [String], default: [] },
    tenantId: { type: String, index: true },
  },
  { timestamps: true },
);

/** The person first: their account's deletion and their list ask by them alone. */
ownAgentSecretSchema.index({ userId: 1, agentId: 1, name: 1, tenantId: 1 }, { unique: true });
ownAgentSecretSchema.index({ agentId: 1, name: 1 });

export default agentSecretSchema;
