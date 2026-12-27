import type { Model } from 'mongoose';
import type { IAgentSecret } from '~/types/agentSecret';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';
import agentSecretSchema from '~/schema/agentSecret';

export function createAgentSecretModel(mongoose: typeof import('mongoose')): Model<IAgentSecret> {
  applyTenantIsolation(agentSecretSchema);
  return (
    mongoose.models.AgentSecret || mongoose.model<IAgentSecret>('AgentSecret', agentSecretSchema)
  );
}
