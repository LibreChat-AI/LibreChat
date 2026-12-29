import { ResourceType, isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { AllMethods, IUser } from '@librechat/data-schemas';
import type { AuthorizeAgentDeps } from '~/agents/access';
import type { MCPQuestionAccess } from './questions';
import { capabilityStore } from '~/middleware/capabilities';
import { checkRemoteAgentAccess } from '~/apiKeys/service';
import { authorizeAgent } from '~/agents/access';

type Person = Pick<IUser, 'id' | 'role' | 'idOnTheSource'>;
type AgentAccess = AuthorizeAgentDeps<{ _id: unknown }, Person>;
type PermissionQuery = Parameters<AgentAccess['checkPermission']>[0];
type RemoteAccess = Parameters<typeof checkRemoteAgentAccess>[0];

export interface StandingDependencies {
  findUser: AllMethods['findUser'];
  getAgent: AllMethods['getAgent'];
  hasCapability: AgentAccess['hasCapability'];
  /** Whether the person's role may use MCP servers. */
  canUseServers: (user: Pick<IUser, 'id' | 'role'>) => Promise<boolean>;
  checkPermission: (query: PermissionQuery & Pick<IUser, 'idOnTheSource'>) => Promise<boolean>;
  /** Decides about an agent that is used over the API. */
  getEffectivePermissions: RemoteAccess['getEffectivePermissions'];
}

/**
 * Lets a call that waits for an answer find out whether the person still has their account, may use
 * MCP servers, and may use the agent that made it. Everything is read again each time, also what
 * the request that made the call remembers of the person's groups and capabilities.
 */
export function withStanding(
  question: MCPQuestionAccess | undefined,
  userId: string | undefined,
  deps: StandingDependencies,
): MCPQuestionAccess | undefined {
  if (!question?.keep || !userId) return question;
  const { findUser, getAgent, hasCapability, canUseServers, checkPermission } = deps;
  const agentId = stripAgentIdSuffix(question.keep.agentId ?? '');
  const isRemote = question.keep.resourceType === ResourceType.REMOTE_AGENT;
  const read = async (): Promise<boolean> => {
    const found = await findUser({ _id: userId }, 'role idOnTheSource tenantId');
    if (!found) return false;
    const { role, idOnTheSource } = found;
    const user = { id: userId, role, idOnTheSource, tenantId: found.tenantId };
    const canUseAgent = async (): Promise<boolean> => {
      if (isRemote) {
        const { getEffectivePermissions } = deps;
        const access = { userId, role, idOnTheSource, agentId, getAgent, getEffectivePermissions };
        return (await checkRemoteAgentAccess(access)).hasAccess;
      }
      if (isEphemeralAgentId(agentId)) return true;
      const agent = await authorizeAgent(
        { user, agentId, required: 'VIEW' },
        {
          hasCapability,
          getAgent: (id) => getAgent({ id }),
          checkPermission: (query) => checkPermission({ ...query, idOnTheSource }),
        },
      );
      return agent.ok;
    };
    const [mayUseServers, mayUseAgent] = await Promise.all([canUseServers(user), canUseAgent()]);
    return mayUseServers && mayUseAgent;
  };
  const isAllowed = () => capabilityStore.run({ principals: new Map(), results: new Map() }, read);
  return { ...question, keep: { ...question.keep, isAllowed } };
}
