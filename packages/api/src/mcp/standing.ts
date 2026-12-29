import { isEphemeralAgentId, stripAgentIdSuffix } from 'librechat-data-provider';
import type { AllMethods, IUser } from '@librechat/data-schemas';
import type { AuthorizeAgentDeps } from '~/agents/access';
import type { MCPQuestionAccess } from './questions';
import { capabilityStore } from '~/middleware/capabilities';
import { authorizeAgent } from '~/agents/access';

type Person = Pick<IUser, 'id' | 'role' | 'idOnTheSource'>;
type AgentAccess = AuthorizeAgentDeps<{ _id: unknown }, Person>;
type PermissionQuery = Parameters<AgentAccess['checkPermission']>[0];

export interface StandingDependencies {
  findUser: AllMethods['findUser'];
  getAgent: AllMethods['getAgent'];
  hasCapability: AgentAccess['hasCapability'];
  /** Whether the person's role may use MCP servers. */
  canUseServers: (user: Pick<IUser, 'id' | 'role'>) => Promise<boolean>;
  checkPermission: (query: PermissionQuery & Pick<IUser, 'idOnTheSource'>) => Promise<boolean>;
}

/**
 * Lets a call that waits for an answer find out whether the person still has their account, may use
 * MCP servers, and may use the agent that made it. Everything is read again each time, also what
 * the request that made the call remembers of the person's groups and capabilities.
 */
export function withStanding(
  question: MCPQuestionAccess | undefined,
  userId: string | undefined,
  { findUser, getAgent, hasCapability, canUseServers, checkPermission }: StandingDependencies,
): MCPQuestionAccess | undefined {
  if (!question?.keep || !userId) return question;
  const agentId = stripAgentIdSuffix(question.keep.agentId ?? '');
  const read = async (): Promise<boolean> => {
    const found = await findUser({ _id: userId }, 'role idOnTheSource tenantId');
    if (!found) return false;
    const { role, idOnTheSource } = found;
    const user = { id: userId, role, idOnTheSource, tenantId: found.tenantId };
    const [mayUseServers, agent] = await Promise.all([
      canUseServers(user),
      isEphemeralAgentId(agentId)
        ? { ok: true }
        : authorizeAgent(
            { user, agentId, required: 'VIEW' },
            {
              hasCapability,
              getAgent: (id) => getAgent({ id }),
              checkPermission: (query) => checkPermission({ ...query, idOnTheSource }),
            },
          ),
    ]);
    return mayUseServers && agent.ok;
  };
  const isAllowed = () => capabilityStore.run({ principals: new Map(), results: new Map() }, read);
  return { ...question, keep: { ...question.keep, isAllowed } };
}
