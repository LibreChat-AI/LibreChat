import type { Model } from 'mongoose';
import type { IAgentKeyRun } from '~/schema/agentKeyRun';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import agentKeyRunSchema from '~/schema/agentKeyRun';

export function createAgentKeyRunModel(mongoose: typeof import('mongoose')): Model<IAgentKeyRun> {
  applyTenantIsolation(agentKeyRunSchema);
  return (
    mongoose.models.AgentKeyRun || mongoose.model<IAgentKeyRun>('AgentKeyRun', agentKeyRunSchema)
  );
}
