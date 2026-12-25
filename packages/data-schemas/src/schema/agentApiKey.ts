import mongoose, { Schema, Document, Types } from 'mongoose';
import type { AgentApiKeyBinding } from '~/types/agentApiKey';

export interface IAgentApiKey extends Document {
  binding?: AgentApiKeyBinding;
  userId: Types.ObjectId;
  name: string;
  keyHash: string;
  keyPrefix: string;
  lastUsedAt?: Date;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
  tenantId?: string;
  /** MCP grants the owner made for this key, by the agent each one covers. */
  mcpGrants?: Record<string, unknown>;
  /**
   * A run this key starts is refused when an MCP server its agent selected does not load,
   * rather than going on without it. Unset follows `endpoints.agents.remoteApi.mcpStrict`.
   */
  mcpStrict?: boolean;
  /** The key reaches only chats in which it received an answer, up to that answer. */
  ownChatsOnly?: boolean;
  /** A bound key that is stored, and not yet compared with the deletion of its account. */
  unchecked?: boolean;
}

const agentApiKeySchema: Schema<IAgentApiKey> = new Schema(
  {
    binding: {
      type: new Schema<AgentApiKeyBinding>(
        {
          kind: { type: String, required: true, maxlength: 64 },
          id: { type: String, required: true, maxlength: 256 },
        },
        { _id: false },
      ),
      immutable: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    keyHash: {
      type: String,
      required: true,
      select: false,
      index: true,
    },
    keyPrefix: {
      type: String,
      required: true,
      index: true,
    },
    lastUsedAt: {
      type: Date,
    },
    expiresAt: {
      type: Date,
    },
    tenantId: {
      type: String,
      index: true,
    },
    mcpGrants: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    mcpStrict: {
      type: Boolean,
    },
    ownChatsOnly: {
      type: Boolean,
      immutable: true,
    },
    unchecked: {
      type: Boolean,
    },
  },
  { timestamps: true },
);

agentApiKeySchema.index({ userId: 1, name: 1, tenantId: 1 });
agentApiKeySchema.index({ unchecked: 1 }, { sparse: true });

/**
 * TTL index for automatic cleanup of expired keys.
 * MongoDB deletes documents when expiresAt passes (expireAfterSeconds: 0 means immediate).
 * Note: Expired keys are permanently removed, not soft-deleted.
 * If audit trails are needed, remove this index and check expiration programmatically.
 */
agentApiKeySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default agentApiKeySchema;
