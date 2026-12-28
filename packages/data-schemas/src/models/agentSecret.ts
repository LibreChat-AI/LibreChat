import type { Model } from 'mongoose';
import type { IAgentSecret, IOwnAgentSecret } from '~/types/agentSecret';
import agentSecretSchema, { ownAgentSecretSchema } from '~/schema/agentSecret';
import { applyTenantIsolation } from '~/models/plugins/tenantIsolation';

export function createAgentSecretModel(mongoose: typeof import('mongoose')): Model<IAgentSecret> {
  applyTenantIsolation(agentSecretSchema);
  return (
    mongoose.models.AgentSecret || mongoose.model<IAgentSecret>('AgentSecret', agentSecretSchema)
  );
}

export function createOwnAgentSecretModel(
  mongoose: typeof import('mongoose'),
): Model<IOwnAgentSecret> {
  applyTenantIsolation(ownAgentSecretSchema);
  return (
    mongoose.models.OwnAgentSecret ||
    mongoose.model<IOwnAgentSecret>('OwnAgentSecret', ownAgentSecretSchema)
  );
}
