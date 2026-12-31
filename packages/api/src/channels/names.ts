import { ResourceType, PermissionBits, hasPermissions } from 'librechat-data-provider';
import type { checkRemoteAgentAccess } from '~/apiKeys/service';

/** Reads the name of an agent for a person who may see that agent, and nothing for anybody else. */
export function createAgentNameReader({
  getAgent,
  getEffectivePermissions,
}: Pick<Parameters<typeof checkRemoteAgentAccess>[0], 'getAgent' | 'getEffectivePermissions'>): (
  agentId: string,
  userId: string,
) => Promise<string | undefined> {
  return async (id, userId) => {
    const agent = await getAgent({ id });
    if (typeof agent?.name !== 'string' || !agent.name) return undefined;
    const permissions = await getEffectivePermissions({
      userId,
      resourceType: ResourceType.AGENT,
      resourceId: agent._id,
    });
    return hasPermissions(permissions, PermissionBits.VIEW) ? agent.name : undefined;
  };
}
