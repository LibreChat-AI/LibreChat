import type { Agent } from 'librechat-data-provider';
import type { resolveApiConversationProject, ApiConversationProjectResult } from '~/projects/turn';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';
import type { AgentExecutionContext } from '../runtime';
import type { AgentRunEnvelope } from '../envelope';
import { createAgentExecutionContext } from '../runtime';

type HostFacts = Pick<
  AgentExecutionContext,
  'appConfig' | 'conversationCreatedAt' | 'resolvedConversation' | 'chatProjectContext'
> & { user: NonNullable<AgentExecutionContext['user']>; conversationId: string };

interface AdmittedEnvironment {
  decision: ConversationCodeEnvironmentDecision;
  conversation: AgentExecutionContext['resolvedConversation'];
}

interface RemoteAgentPreparationDeps {
  getAgent: (query: { id: string }) => Promise<Agent | null>;
  resolveConversation: (
    query: Parameters<typeof resolveApiConversationProject>[0],
  ) => Promise<ApiConversationProjectResult>;
  assertModelAllowed: (agent: Agent) => Promise<void>;
  resolveEnvironment: (
    conversation: AgentExecutionContext['resolvedConversation'],
  ) => Promise<AdmittedEnvironment>;
}

type RemoteAgentPreparation =
  | {
      ok: true;
      agent: Agent;
      runtime: AgentExecutionContext;
      environment: AdmittedEnvironment;
    }
  | Extract<ApiConversationProjectResult, { ok: false }>
  | { ok: false; status: 404; reason: 'model_not_found'; message: string };

/**
 * Bind the authenticated user to ingress middleware's trusted tenant override.
 * Preserve an unmodified profile for ordinary requests and detach hydrated documents
 * before changing tenant context so the stored profile cannot be mutated.
 */
export function scopeRemoteAgentUser(
  user: HostFacts['user'],
  tenantId?: string,
): HostFacts['user'] {
  if (user == null || tenantId == null || user.tenantId === tenantId) {
    return user;
  }
  const profile = typeof user.toObject === 'function' ? user.toObject({ virtuals: true }) : user;
  return {
    ...profile,
    id: user.id,
    federatedTokens: user.federatedTokens,
    openidTokens: user.openidTokens,
    tenantId,
  };
}

/** A historical envelope without a role may use the current authenticated profile. */
export function assertRemoteAgentPrincipal(
  principal: AgentRunEnvelope['principal'],
  user: AgentExecutionContext['user'],
): asserts user is HostFacts['user'] {
  if (user?.id !== principal.userId) {
    throw new Error('Remote agent runtime user does not match the admitted principal');
  }
  if ((user.tenantId ?? undefined) !== principal.tenantId) {
    throw new Error('Remote agent runtime tenant does not match the admitted principal');
  }
  if (principal.role !== undefined && user.role !== principal.role) {
    throw new Error('Remote agent runtime role does not match the admitted principal');
  }
}

/** Runs after enrollment and before tools or model clients can be initialized. */
export async function prepareRemoteAgentRun(
  envelope: AgentRunEnvelope,
  facts: HostFacts,
  deps: RemoteAgentPreparationDeps,
): Promise<RemoteAgentPreparation> {
  assertRemoteAgentPrincipal(envelope.principal, facts.user);
  const agentId = envelope.payload.model;
  const pendingAgent = deps.getAgent({ id: agentId });
  // An owner-scoped conversation denial can finish the run before the agent read settles.
  // Observe a late rejection without changing what the await below sees.
  pendingAgent.catch(() => {});
  const continuation =
    envelope.protocol === 'responses'
      ? envelope.payload.previous_response_id != null
      : envelope.payload.conversation_id != null;

  const project = continuation
    ? await deps.resolveConversation({
        userId: envelope.principal.userId,
        tenantId: envelope.principal.tenantId,
        conversationId: facts.conversationId,
        rejectSubagentThread: envelope.protocol === 'responses',
      })
    : undefined;
  if (project?.ok === false) {
    return project;
  }
  const agent = await pendingAgent;
  if (!agent) {
    return {
      ok: false,
      status: 404,
      reason: 'model_not_found',
      message: `Agent not found: ${agentId}`,
    };
  }
  await deps.assertModelAllowed(agent);
  const admitted = await deps.resolveEnvironment(
    project ? project.conversation : facts.resolvedConversation,
  );
  return {
    ok: true,
    agent,
    environment: admitted,
    runtime: createAgentExecutionContext({
      user: facts.user,
      appConfig: facts.appConfig,
      requestBody: envelope.payload,
      turnStartedAt: envelope.receivedAt,
      conversationCreatedAt: facts.conversationCreatedAt,
      resolvedConversation: admitted.conversation,
      hasResolvedConversation: true,
      chatProjectContext: project ? project.context : facts.chatProjectContext,
    }),
  };
}
