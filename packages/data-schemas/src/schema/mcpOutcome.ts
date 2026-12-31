import { Schema } from 'mongoose';
import { runGrantFailureReasonSchema } from 'librechat-data-provider';

/**
 * Where one MCP server a run needed stood, in the schedule readiness shape: a schedule's last
 * run and an API key's run keep their servers the same way.
 */
export const mcpOutcomeSchema: Schema = new Schema(
  {
    server: { type: String, required: true },
    agentId: { type: String },
    detail: { type: String, enum: ['unattended_auth_required'] },
    reason: { type: String, enum: runGrantFailureReasonSchema.options },
    recovery: {
      type: String,
      enum: ['authorize', 'configure', 'restore_permission', 'retry_later'],
    },
    automaticReplay: { type: Boolean, enum: [false] },
    skipped: { type: Boolean, enum: [true] },
    signedOut: { type: Boolean, enum: [true] },
    status: {
      type: String,
      required: true,
      enum: [
        'ready',
        'mcp_reauth_required',
        'mcp_configuration_missing',
        'mcp_permission_denied',
        'mcp_unavailable',
      ],
    },
  },
  { _id: false },
);
