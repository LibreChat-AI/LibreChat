import { Schema } from 'mongoose';
import type { Model, Types } from 'mongoose';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

/**
 * One page of the users a listing job must reach after the MCP server it removes is gone, written
 * before the removal deletes the grants that name them. Page 0 holds the job's header (the server
 * name, its config without secrets and the shared view entries) and is written last.
 */
export interface MCPAudiencePage {
  jobId: Types.ObjectId;
  seq: number;
  ids: string[];
  header?: Record<string, unknown>;
  tenantId?: string;
}

export const mcpAudienceSchema: Schema<MCPAudiencePage> = new Schema<MCPAudiencePage>({
  jobId: { type: Schema.Types.ObjectId, required: true },
  seq: { type: Number, required: true, min: 0 },
  ids: { type: [String], default: [] },
  header: { type: Schema.Types.Mixed },
  tenantId: { type: String },
});
/** Job ids are unique across tenants, so the job and page alone identify a row. */
mcpAudienceSchema.index({ jobId: 1, seq: 1 }, { unique: true });

export function createMCPAudienceModel(
  mongoose: typeof import('mongoose'),
): Model<MCPAudiencePage> {
  applyTenantIsolation(mcpAudienceSchema);
  return (
    mongoose.models.MCPAudiencePage ||
    mongoose.model<MCPAudiencePage>('MCPAudiencePage', mcpAudienceSchema)
  );
}
