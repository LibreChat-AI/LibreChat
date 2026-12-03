import { Permissions } from 'librechat-data-provider';
import type { Subscription, SubscriptionIdentity } from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { AgentProjectContextRequest, ResolveChatProjectContextDeps } from '~/projects/context';
import type { TurnConversationRequest } from '~/conversations/save';
import type { ProjectsAccessDeps } from '~/projects/access';
import {
  resolveChatProjectContext,
  isSameChatProjectTenant,
  CHAT_PROJECT_CONTEXT_UNAVAILABLE,
} from '~/projects/context';
import { shouldPersistCodeWorkspaceInitializationError } from '~/code/errors';
import { canUseProjects, projectsAccessFor } from '~/projects/access';
import { SUBSCRIPTION_SOURCE } from '~/agents/authority/context';
import { assertChatProjectInstructions } from '~/projects/turn';

export type EventProjectDeps = Pick<
  ResolveChatProjectContextDeps,
  'getConvo' | 'getChatProject' | 'getProjectFiles'
> &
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

type Refusal = 'binding_mismatch' | 'project_unavailable';

function fireOf(req: EventProjectRequest): Record<string, unknown> | undefined {
  const fire = req.body?.agentTrigger;
  if (req._isAgentTrigger === true && fire != null && typeof fire === 'object') {
    return fire as Record<string, unknown>;
  }
}

/** An initialization refusal must not materialize a new subscription chat as an error turn. */
export function canPersistEventFireError(req: EventProjectRequest): boolean {
  if (req.resolvedConversation != null || req._codeEnvironmentDecision != null) return true;
  const event = fireOf(req)?.event;
  const source = event != null && typeof event === 'object' && 'source' in event && event.source;
  return !(
    source != null &&
    typeof source === 'object' &&
    'type' in source &&
    source.type === SUBSCRIPTION_SOURCE
  );
}

export function shouldPersistEventInitializationError(
  req: EventProjectRequest,
  input: Parameters<typeof shouldPersistCodeWorkspaceInitializationError>[0],
): boolean {
  return canPersistEventFireError(req) && shouldPersistCodeWorkspaceInitializationError(input);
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
    req._eventChatProject = {
      id,
      conversationId,
      tenantId: identity.tenantId,
      verify: async () => {
        const [latest, allowed] = await Promise.all([
          deps.getSubscription(identity.subscriptionId, identity.ownerId),
          deps
            .loadOwner(identity)
            .then((user) =>
              id == null ? user != null : canUseProjects(user, Permissions.USE, deps),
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
        ...deps,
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
