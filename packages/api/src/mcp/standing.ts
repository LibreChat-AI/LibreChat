import { ResourceType, PermissionBits, isEphemeralAgentId } from 'librechat-data-provider';
import type { AllMethods, IUser } from '@librechat/data-schemas';
import type { MCPQuestionAccess } from './questions';

export interface StandingDependencies {
  findUser: AllMethods['findUser'];
  getAgent: AllMethods['getAgent'];
  /** Whether the person's role may use MCP servers. */
  canUseServers: (user: Pick<IUser, 'id' | 'role'>) => Promise<boolean>;
  checkPermission: (question: {
    userId: string;
    role?: string;
    idOnTheSource?: string | null;
    resourceType: ResourceType;
    resourceId: string;
    requiredPermission: number;
  }) => Promise<boolean>;
}

/**
 * Lets a call that waits for an answer find out whether the person still has their account, may use
 * MCP servers, and may use the agent that made it. Everything is read again each time.
 */
export function withStanding(
  question: MCPQuestionAccess | undefined,
  userId: string | undefined,
  { findUser, getAgent, canUseServers, checkPermission }: StandingDependencies,
): MCPQuestionAccess | undefined {
  if (!question?.keep || !userId) return question;
  const { agentId } = question.keep;
  const isAllowed = async (): Promise<boolean> => {
    const [person, agent] = await Promise.all([
      findUser({ _id: userId }, 'role idOnTheSource'),
      agentId && !isEphemeralAgentId(agentId) ? getAgent({ id: agentId }) : undefined,
    ]);
    if (!person || agent === null) return false;
    const { role, idOnTheSource } = person;
    const answers = await Promise.all([
      canUseServers({ id: userId, role }),
      agent == null ||
        checkPermission({
          role,
          userId,
          idOnTheSource,
          resourceType: ResourceType.AGENT,
          resourceId: String(agent._id),
          requiredPermission: PermissionBits.VIEW,
        }),
    ]);
    return answers.every(Boolean);
  };
  return { ...question, keep: { ...question.keep, isAllowed } };
}
