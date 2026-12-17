import { Permissions } from 'librechat-data-provider';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentProjectContextRequest, ResolveChatProjectContextDeps } from '~/projects/context';
import type { EventProjectBinding, GenerationJobMetadata } from '~/types/stream';
import type { ProjectGrantDeps, ProjectsAccessDeps } from '~/projects/access';
import type { TurnConversationRequest } from '~/conversations/save';
import type { HandoffAdmission } from '~/conversations/handoff';
import {
  resolveChatProjectContext,
  isSameChatProjectTenant,
  CHAT_PROJECT_CONTEXT_UNAVAILABLE,
} from '~/projects/context';
import { canUseProjects, projectReaderFor, projectsAccessFor } from '~/projects/access';
import { shouldPersistCodeWorkspaceInitializationError } from '~/code/errors';
import { getUnrequestedCodeApprovalMode } from '~/agents/hitl/byom';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { assertChatProjectInstructions } from '~/projects/turn';
import { readChatTurnState } from '~/agents/chat/state';
import { isTriggered } from '~/agents/chat/origin';

export type EventProjectDeps = Pick<ResolveChatProjectContextDeps, 'getConvo' | 'getProjectFiles'> &
  ProjectGrantDeps &
  ProjectsAccessDeps & {
    getSubscription: (id: string, owner: string) => Promise<Subscription | null>;
    loadOwner: (identity: SubscriptionIdentity) => Promise<IUser | null>;
  };

export interface EventProjectRequest
  extends Pick<
    AgentProjectContextRequest,
    'resolvedConversation' | 'chatProjectContext' | 'chatProjectContextEnabled'
  > {
  _isAgentTrigger?: boolean;
  body?: TurnConversationRequest['body'] & Record<string, unknown>;
  config?: Pick<AppConfig, 'projects' | 'filters' | 'interfaceConfig'>;
  /** Server-authorized membership required if this turn inserts its conversation. */
  _eventChatProject?: TurnConversationRequest['_eventChatProject'];
  _codeEnvironmentDecision?: object;
}

type ProjectFence = NonNullable<TurnConversationRequest['_eventChatProject']>;
export type EventProjectJob = Pick<
  GenerationJobMetadata,
  'trigger' | 'eventProject' | 'userId' | 'tenantId' | 'agent_id' | 'conversationId'
>;

type Verification = Pick<EventProjectDeps, 'getSubscription' | 'loadOwner' | 'getRoleByName'>;

function bindEventProject(
  binding: EventProjectBinding,
  identity: SubscriptionIdentity,
  deps: Verification,
): ProjectFence {
  const { id, revision } = binding;
  return {
    ...binding,
    tenantId: identity.tenantId,
    verify: async () => {
      const [latest, allowed] = await Promise.all([
        deps.getSubscription(identity.subscriptionId, identity.ownerId),
        deps
          .loadOwner(identity)
          .then(
            (user) =>
              user != null &&
              user.id === identity.ownerId &&
              isSameChatProjectTenant(user.tenantId, identity.tenantId) &&
              (id == null || canUseProjects(user, Permissions.USE, deps)),
          ),
      ]);
      return (
        allowed &&
        latest != null &&
        latest.enabled &&
        latest.user === identity.ownerId &&
        isSameChatProjectTenant(latest.tenantId, identity.tenantId) &&
        latest.agentId === identity.agentId &&
        latest.revision === revision &&
        (latest.chatProjectId ?? null) === id
      );
    },
  };
}

/** Persist only the authorized insert intent, in the same patch as the validated workspace. */
export function getInitializedAgentJobMetadata(
  req: EventProjectRequest,
  previous: GenerationJobMetadata['mcpRequestBody'],
  current: NonNullable<GenerationJobMetadata['mcpRequestBody']>,
  /** The run's agents once initialized, whose machines decide what an omitted approval mode means. */
  agents: Parameters<typeof getUnrequestedCodeApprovalMode>[1] = [],
): Pick<GenerationJobMetadata, 'mcpRequestBody' | 'eventProject' | 'codeApprovalMode'> | undefined {
  const { project } = readChatTurnState(req);
  const codeApprovalMode = getUnrequestedCodeApprovalMode(req.body?.codeApprovalMode, agents);
  if (
    project == null &&
    codeApprovalMode == null &&
    JSON.stringify(current) === JSON.stringify(previous)
  )
    return;
  return {
    mcpRequestBody: current,
    ...(codeApprovalMode != null && { codeApprovalMode }),
    ...(project != null && {
      eventProject: {
        id: project.id,
        conversationId: project.conversationId,
        revision: project.revision,
      },
    }),
  };
}

export function restoreEventProject(
  job: EventProjectJob,
  deps: Verification,
): ProjectFence | undefined {
  const { eventProject, agent_id: agentId, trigger } = job;
  if (
    eventProject == null ||
    eventProject.conversationId !== job.conversationId ||
    (eventProject.id !== null && typeof eventProject.id !== 'string') ||
    !Number.isSafeInteger(eventProject.revision) ||
    trigger?.subject?.kind !== 'subscription' ||
    !agentId
  )
    return;
  return bindEventProject(
    eventProject,
    {
      subscriptionId: trigger.subject.id,
      ownerId: job.userId,
      tenantId: job.tenantId ?? null,
      agentId,
      invocationMode: 'delegated',
    },
    deps,
  );
}

type Refusal = 'binding_mismatch' | 'project_unavailable';

function fireOf(req: EventProjectRequest): Record<string, unknown> | undefined {
  const fire = req.body?.agentTrigger;
  if (isTriggered(req) && fire != null && typeof fire === 'object') {
    return fire as Record<string, unknown>;
  }
}

function isSubscriptionFire(req: EventProjectRequest): boolean {
  const event = fireOf(req)?.event;
  const source = event != null && typeof event === 'object' && 'source' in event && event.source;
  return (
    source != null &&
    typeof source === 'object' &&
    'type' in source &&
    source.type === SUBSCRIPTION_SOURCE
  );
}

/** An initialization refusal must not materialize a new subscription chat as an error turn. */
export function canPersistEventFireError(req: EventProjectRequest): boolean {
  const { project, codeEnvironment } = readChatTurnState(req);
  return (
    !isSubscriptionFire(req) ||
    req.resolvedConversation != null ||
    (project != null && codeEnvironment != null)
  );
}

/** Disconnect snapshots only write messages, so they cannot be the first event writer. */
export function persistEventTurnSnapshot<T>(
  req: EventProjectRequest,
  persist: () => Promise<T>,
): Promise<T> | undefined {
  if (isSubscriptionFire(req) && req.resolvedConversation == null) return;
  return persist();
}

export function shouldPersistEventInitializationError(
  req: EventProjectRequest,
  input: Parameters<typeof shouldPersistCodeWorkspaceInitializationError>[0],
  handoff?: HandoffAdmission,
): boolean {
  return (
    handoff == null &&
    canPersistEventFireError(req) &&
    shouldPersistCodeWorkspaceInitializationError(input)
  );
}

/** Uses the version already carried by fire deliveries, including those from older producers. */
export async function admitEventProject(
  req: EventProjectRequest,
  owner: IUser,
  { chatProjectId, revision }: Subscription,
  identity: SubscriptionIdentity,
  deps?: EventProjectDeps,
): Promise<Refusal | undefined> {
  const fire = fireOf(req);
  if (fire == null) return;
  if (req.resolvedConversation != null) return;
  const metadata = fire.metadata;
  const expected =
    metadata != null && typeof metadata === 'object' && 'revision' in metadata
      ? metadata.revision
      : undefined;
  // A legacy delivery without a revision can only start a chat with no selected project.
  const current = expected === revision || (expected === undefined && chatProjectId == null);
  const conversationId = req.body?.conversationId;
  if (typeof conversationId !== 'string' || conversationId === '' || conversationId === 'new')
    return 'binding_mismatch';

  const fence = (id: string | null, deps: EventProjectDeps) => {
    req._eventChatProject = bindEventProject({ id, conversationId, revision }, identity, deps);
  };
  if (current && chatProjectId == null) {
    if (deps != null) fence(null, deps);
    return;
  }

  const conversation = await deps?.getConvo(owner.id, conversationId);
  if (conversation == null && !current) return 'binding_mismatch';
  if (deps == null) return 'project_unavailable';

  try {
    const context = await resolveChatProjectContext(
      {
        userId: owner.id,
        tenantId: owner.tenantId,
        conversationId,
        requestedProjectId: chatProjectId,
        resolvedConversation: conversation ?? null,
        includeResources: false,
      },
      {
        getConvo: deps.getConvo,
        getProjectFiles: deps.getProjectFiles,
        getChatProject: projectReaderFor(owner, deps),
        canUseProjects: projectsAccessFor(owner, deps),
        projectsConfig: req.config?.projects,
      },
    );
    if (conversation == null && context == null) return 'project_unavailable';
    assertChatProjectInstructions({ context, filters: req.config?.filters });
    req.resolvedConversation = conversation ?? null;
    req.chatProjectContext = context;
    req.chatProjectContextEnabled = true;
    if (conversation == null && context != null) fence(context.projectId, deps);
  } catch (error) {
    if (error instanceof Error && error.message === CHAT_PROJECT_CONTEXT_UNAVAILABLE)
      return 'project_unavailable';
    throw error;
  }
}
