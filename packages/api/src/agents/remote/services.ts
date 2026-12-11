import type { RemoteAgentServices, RemoteToolExecutionInput } from './ports';
import type { TurnConversationRequest } from '~/conversations/save';
import type { AgentKeyMCPGrantHost } from '~/apiKeys/grants';
import type { OpenStoredFile } from '~/files/encode/utils';
import type { RemoteAgentToolCatalog } from './tools';
import type { AgentRunEnvelope } from '../envelope';
import { resolveToolRoleGrants } from '~/tools/rolePermissions';
import { isTemporaryTurn } from '~/conversations/retention';
import { createRemoteAgentFileServices } from './documents';
import { createRemoteAgentGrantServices } from './grants';
import { createRemoteAgentToolServices } from './tools';
import { assertRemoteAgentPrincipal } from './prepare';

type Deployment = Pick<
  RemoteAgentServices,
  | 'getEndpointModels'
  | 'getConfigServers'
  | 'canCreateSkill'
  | 'enrichTools'
  | 'provisionFiles'
  | 'toolEnd'
  | 'responseToolEnd'
  | 'summarizationHandlers'
>;
export interface RemoteAgentServiceOptions
  extends Deployment,
    Pick<
      RemoteAgentServices,
      'user' | 'keyId' | 'appConfig' | 'sdkModelHost' | 'chatProjectContext'
    > {
  grantHost: Pick<AgentKeyMCPGrantHost, 'prepareContext'>;
  openFile: OpenStoredFile;
  catalog: RemoteAgentToolCatalog<
    RemoteToolExecutionInput,
    Awaited<ReturnType<RemoteAgentServices['loadToolsForExecution']>>
  >;
  retention?: Omit<TurnConversationRequest, 'user' | 'config' | 'body'>;
  onWorkspaceInheritance?: RemoteAgentServices['publishWorkspaceInheritance'];
}

/** One authenticated run owns its grants, request-scoped connections, retention decisions and file policy. */
export function createNativeRemoteAgentServices(
  envelope: AgentRunEnvelope,
  options: RemoteAgentServiceOptions,
): RemoteAgentServices {
  const {
    grantHost,
    openFile,
    catalog,
    retention,
    onWorkspaceInheritance,
    user,
    keyId,
    appConfig,
    ...deployment
  } = options;
  assertRemoteAgentPrincipal(envelope.principal, user);
  const scope = createRemoteAgentGrantServices(grantHost, user, keyId ?? undefined);
  const persistence: TurnConversationRequest = {
    ...retention,
    user,
    config: appConfig,
    body: { isTemporary: envelope.payload.isTemporary },
  };
  const services: RemoteAgentServices = {
    ...deployment,
    ...createRemoteAgentFileServices(appConfig, openFile),
    ...createRemoteAgentToolServices(scope, catalog),
    prepareGrant: scope.prepareGrant,
    narrowTools: scope.narrowTools,
    isGranted: scope.isGranted,
    release: scope.release,
    user,
    keyId,
    appConfig,
    resolveToolRoleGrants: (getRoleByName) => resolveToolRoleGrants({ user, getRoleByName }),
    isTemporary: () => isTemporaryTurn(persistence),
    conversationCreatedAt: retention?.conversationCreatedAt,
    resolvedConversation: retention?.resolvedConversation,
    persistenceContext: () => persistence,
    publishWorkspaceInheritance: (inheritance) => onWorkspaceInheritance?.(inheritance),
    publishAdmitted: (runtime, conversation) => {
      services.resolvedConversation = conversation;
      persistence.resolvedConversation = conversation;
      if (runtime.chatProjectContext !== undefined)
        services.chatProjectContext = runtime.chatProjectContext;
    },
  };
  return services;
}
