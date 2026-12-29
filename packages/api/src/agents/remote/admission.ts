import { logger } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type { ConversationCodeEnvironmentDecision } from '~/code/decision';
import type { ApiConversationProjectResult } from '~/projects/turn';
import type { RemoteAgentDeps, RemoteAgentServices } from './ports';
import type { AgentExecutionContext } from '../runtime';
import type { AgentRunEnvelope } from '../envelope';
import { resolveAdmittedCodeEnvironmentDecision } from '~/code/decision';
import { projectReaderFor, projectsAccessFor } from '~/projects/access';
import { resolveApiConversationProject } from '~/projects/turn';
import { withContextAnchorRead } from '../turnContext/prepare';
import { createAgentExecutionContext } from '../runtime';
import { isStableContextEnabled } from '../promptCache';
import { assertAgentModelAllowed } from '../validation';
import { toValidISOString } from '../conversation';

type ProjectFailure = Extract<ApiConversationProjectResult, { ok: false }>;

export interface RemoteAdmissionParams {
  envelope: AgentRunEnvelope;
  conversationId: string;
  /** The stored conversation the caller continues. Left out when the caller names none. */
  continued?: { conversationId: string; rejectSubagentThread: boolean };
  /** When the run was asked for, on a route whose conversations are read again for the next turn.
   *  A new conversation starts then. Left out where the caller sends the history each time. */
  startedAt?: Date | number;
  logPrefix: string;
}

export interface AdmittedRemoteRun {
  agent: Agent;
  runtime: AgentExecutionContext;
  codeEnvironmentDecision: ConversationCodeEnvironmentDecision;
}

/** Each protocol words a refusal in its own error format. */
export type RemoteAdmission =
  | { ok: true; value: AdmittedRemoteRun }
  | {
      ok: false;
      error:
        | { code: 'agent_not_found' }
        | (Pick<ProjectFailure, 'status' | 'message'> & { code: ProjectFailure['reason'] });
    };

interface AdmissionHelpers {
  projectReaderFor: typeof projectReaderFor;
  projectsAccessFor: typeof projectsAccessFor;
  assertAgentModelAllowed: typeof assertAgentModelAllowed;
  createAgentExecutionContext: typeof createAgentExecutionContext;
  resolveApiConversationProject: typeof resolveApiConversationProject;
  resolveAdmittedCodeEnvironmentDecision: typeof resolveAdmittedCodeEnvironmentDecision;
}

/**
 * Settles what a run is about before anything is set up for it: its agent, the conversation and
 * project it continues, whether its model is allowed, and where its code runs.
 *
 * Must be called once the run is enrolled, and while it stays so: only then can nothing move the
 * conversation to another code environment between this decision and the run.
 */
export async function admitRemoteAgentRun(
  { envelope, conversationId, continued, startedAt, logPrefix }: RemoteAdmissionParams,
  services: RemoteAgentServices,
  { db, getAgent }: Pick<RemoteAgentDeps, 'db' | 'getAgent'>,
  helpers: AdmissionHelpers = {
    projectReaderFor,
    projectsAccessFor,
    assertAgentModelAllowed,
    createAgentExecutionContext,
    resolveApiConversationProject,
    resolveAdmittedCodeEnvironmentDecision,
  },
): Promise<RemoteAdmission> {
  const { appConfig, getEndpointModels } = services;
  const { principal, payload, receivedAt } = envelope;
  /** A run that goes on after a decision keeps the time it was asked for, as in web chat. */
  const turnStartedAt = startedAt == null ? receivedAt : new Date(startedAt).getTime();
  const { userId, tenantId } = principal;
  const agentPromise = getAgent({ id: payload.model });
  // A refused conversation returns before this promise is awaited; its rejection is still
  // reported by the await below.
  agentPromise.catch(() => {});

  const stable = isStableContextEnabled(appConfig);
  let conversationStart = startedAt;
  if (continued) {
    const project = await helpers.resolveApiConversationProject(
      { userId, tenantId, ...continued },
      {
        getConvo: stable
          ? (user, id) => db.getConvo(user, id, withContextAnchorRead(appConfig))
          : db.getConvo,
        getChatProject: helpers.projectReaderFor({ ...principal, id: userId }, db),
        getProjectFiles: db.getProjectFiles,
        canUseProjects: helpers.projectsAccessFor(principal, db),
        projectsConfig: appConfig?.projects,
        logger,
        logPrefix,
      },
    );
    if (!project.ok) {
      const { status, message, reason } = project;
      return { ok: false, error: { code: reason, status, message } };
    }
    services.publish({
      resolvedConversation: project.conversation,
      chatProjectContext: project.context,
    });
    conversationStart &&= project.conversation.createdAt ?? undefined;
  }

  const agent = await agentPromise;
  if (!agent) {
    return { ok: false, error: { code: 'agent_not_found' } };
  }

  await helpers.assertAgentModelAllowed({
    agent,
    config: appConfig,
    role: principal.role,
    getEndpointModels,
  });
  services.publish({
    turnStartedAt,
    ...(stable && {
      conversationCreatedAt: toValidISOString(conversationStart),
    }),
  });
  const { decision, conversation } = await helpers.resolveAdmittedCodeEnvironmentDecision({
    appConfig,
    conversation: services.resolvedConversation,
    conversationId,
    requestedMode: payload.code_environment_mode,
    requestedSelections: payload.code_workspaces,
    readDecision: (id) => db.readAdmittedConvoCodeEnvironmentDecision(userId, id),
  });
  services.publish({ resolvedConversation: conversation });
  const runtime = helpers.createAgentExecutionContext({
    user: services.user,
    appConfig,
    requestBody: payload,
    turnStartedAt,
    conversationCreatedAt: services.conversationCreatedAt,
    resolvedConversation: services.resolvedConversation,
    hasResolvedConversation: services.hasResolvedConversation,
    chatProjectContext: services.chatProjectContext,
  });
  return { ok: true, value: { agent, runtime, codeEnvironmentDecision: decision } };
}
