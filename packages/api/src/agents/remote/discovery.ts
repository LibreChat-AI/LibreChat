import {
  AgentCapabilities,
  ResourceType,
  hasPermissions,
  hasSubagentCapability,
} from 'librechat-data-provider';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type {
  DiscoverConnectedAgentsParams,
  DiscoverConnectedAgentsDeps,
  DiscoverConnectedAgentsResult,
} from '../discovery';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { SubagentCodeRouting } from '~/code/targets';
import type { InitializedAgent } from '../initialize';
import {
  discoverConnectedAgents,
  resolveSubagentGraphs,
  createRemoteSubagentCodeRouting,
  hasSubagentTargets,
} from '../discovery';
import { getRemoteAgentPermissions } from '~/apiKeys/service';
import { createRemoteSubagentHooks } from './subagents';
import { resolveAgentScopedSkillIds } from '../skills';

type HookParams = Parameters<typeof createRemoteSubagentHooks>[0];
type SkillAccess = Omit<HookParams['skillAccess'], 'canAuthorSkillFiles'>;
type DiscoveryParams = Pick<
  DiscoverConnectedAgentsParams,
  | 'req'
  | 'res'
  | 'signal'
  | 'primaryConfig'
  | 'endpointOption'
  | 'allowedProviders'
  | 'getEndpointModels'
  | 'loadTools'
  | 'conversationId'
  | 'parentMessageId'
  | 'requestBody'
  | 'codeEnvAvailable'
  | 'fileSearchAvailable'
  | 'resolveWebSearchGrant'
  | 'resolveRunCodeGrant'
  | 'resolveLinkedInstructions'
  | 'recordLinkedPromptUsage'
  | 'memoryAvailable'
>;
export type RemoteDiscoveryParams = DiscoveryParams &
  Pick<HookParams, 'getRunContext' | 'getClientToolNames' | 'onMCPLoad'> & {
    agent: Agent;
    skillAccess: SkillAccess;
    skillCreateAllowed: boolean;
  };
export type RemoteDiscoveryDeps<TContext> = Pick<
  DiscoverConnectedAgentsDeps,
  'getAgent' | 'db' | 'initializeAgent'
> &
  Required<
    Pick<DiscoverConnectedAgentsDeps, 'getVersionedAgent' | 'loadToolsForSignal' | 'getAppConfig'>
  > &
  GetRemoteAgentPermissionsDeps & {
    buildAgentToolContext(params: { agent: Agent; config: InitializedAgent }): TContext;
    canAuthorSkillFiles(
      params: Parameters<NonNullable<HookParams['skillAccess']['canAuthorSkillFiles']>>[0] &
        Pick<SkillAccess, 'ephemeralSkillsToggle' | 'skillsCapabilityEnabled'> & {
          skillCreateAllowed: boolean;
        },
    ): boolean;
  };

export interface RemoteRunAgents<TContext> {
  agentToolContexts: Map<string, TContext>;
  handoffAgentConfigs: Map<string, InitializedAgent>;
  runAgents: InitializedAgent[];
  userMCPAuthMap: DiscoverConnectedAgentsResult['userMCPAuthMap'];
  getRoutedToolContext?: SubagentCodeRouting<TContext>['getToolContext'];
  getToolContext(
    agentId: string | undefined,
    execution?: SubagentExecutionContext | null,
  ): TContext;
}

interface RemoteDiscoveryServices {
  discoverConnectedAgents: typeof discoverConnectedAgents;
  resolveSubagentGraphs: typeof resolveSubagentGraphs;
  createRemoteSubagentHooks: typeof createRemoteSubagentHooks;
}

/** Discover a remote run's handoffs and isolated children under the same access and workspace rules. */
export async function discoverRemoteRunAgents<TContext>(
  {
    agent,
    skillAccess,
    skillCreateAllowed,
    getRunContext,
    getClientToolNames,
    onMCPLoad,
    ...params
  }: RemoteDiscoveryParams,
  {
    buildAgentToolContext,
    canAuthorSkillFiles,
    getAppConfig,
    getEffectivePermissions,
    ...deps
  }: RemoteDiscoveryDeps<TContext>,
  services: RemoteDiscoveryServices = {
    discoverConnectedAgents,
    resolveSubagentGraphs,
    createRemoteSubagentHooks,
  },
): Promise<RemoteRunAgents<TContext>> {
  const { primaryConfig, req } = params;
  const endpoint = req.config?.endpoints?.agents;
  const capabilities = endpoint?.capabilities ?? [];
  const subagentsEnabled = hasSubagentCapability(capabilities);
  const primaryToolContext = buildAgentToolContext({ agent, config: primaryConfig });
  const agentToolContexts = new Map([[primaryConfig.id, primaryToolContext]]);
  let handoffs: DiscoverConnectedAgentsResult | undefined;
  let userMCPAuthMap: DiscoverConnectedAgentsResult['userMCPAuthMap'];
  const hasHandoffs = !!primaryConfig.edges?.length;
  const routing =
    subagentsEnabled && (hasHandoffs || hasSubagentTargets(primaryConfig.subagents))
      ? createRemoteSubagentCodeRouting<TContext>(params, getAppConfig)
      : undefined;
  if (hasHandoffs || routing) {
    const {
      accessibleSkillIds,
      editableSkillIds,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
      skillStates,
      defaultActiveOnShare,
    } = skillAccess;
    const authorSkills: NonNullable<HookParams['skillAccess']['canAuthorSkillFiles']> = (child) =>
      canAuthorSkillFiles({
        ...child,
        skillCreateAllowed,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      });
    const scope = (child: Agent, ids: typeof accessibleSkillIds) =>
      resolveAgentScopedSkillIds({
        agent: child,
        accessibleSkillIds: ids,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      });
    const discovery: DiscoverConnectedAgentsParams = {
      ...params,
      requestFiles: [],
      useChatProjectContext: true,
      resourceType: ResourceType.REMOTE_AGENT,
      skillStates,
      defaultActiveOnShare,
      computeAccessibleSkillIds: (child) => scope(child, accessibleSkillIds),
      computeSkillAuthoringAvailable: (child) =>
        authorSkills({ agent: child, scopedEditableSkillIds: scope(child, editableSkillIds) }),
      backgroundToolsAvailable: false,
      toolIntentsAvailable: capabilities.includes(AgentCapabilities.tool_intents),
      statefulSessionsAvailable: capabilities.includes(AgentCapabilities.stateful_code_sessions),
      allowedStatefulCodeEnvironments: endpoint?.statefulCodeSessions?.allowedEnvironments,
    };
    const discoveryDeps: DiscoverConnectedAgentsDeps = {
      ...deps,
      async checkPermission({ userId, role, resourceId, requiredPermission }) {
        if (resourceId == null) return false;
        const permissions = await getRemoteAgentPermissions(
          { getEffectivePermissions },
          userId,
          role,
          resourceId,
          req.user?.idOnTheSource,
        );
        return hasPermissions(permissions, requiredPermission);
      },
      ...services.createRemoteSubagentHooks({
        req,
        skillAccess: { ...skillAccess, canAuthorSkillFiles: authorSkills },
        getRunContext,
        getClientToolNames,
        onMCPLoad,
      }),
      onAgentInitialized(agentId, child, config, routed) {
        const toolContext = buildAgentToolContext({ agent: child, config });
        if (routed && routing) {
          routing.attach(agentToolContexts, {
            ...routed,
            agentId,
            toolContext,
            codeExecutionContext: config.codeExecutionContext,
          });
        } else {
          agentToolContexts.set(agentId, toolContext);
        }
      },
    };
    if (hasHandoffs) {
      handoffs = await services.discoverConnectedAgents(discovery, discoveryDeps);
      userMCPAuthMap = handoffs.userMCPAuthMap;
    }
    if (routing) {
      userMCPAuthMap = await services.resolveSubagentGraphs(
        {
          ...discovery,
          rootConfigs: [primaryConfig, ...(handoffs?.agentConfigs.values() ?? [])],
          skippedAgentIds: handoffs?.skippedAgentIds,
        },
        { ...discoveryDeps, codeRouting: routing, getAppConfig },
      );
    }
  }
  primaryConfig.edges = handoffs?.edges ?? [];
  const handoffAgentConfigs = handoffs?.agentConfigs ?? new Map<string, InitializedAgent>();
  const getToolContext = (
    agentId: string | undefined,
    execution?: SubagentExecutionContext | null,
  ) =>
    routing?.getToolContext(agentId, execution) ??
    (agentId === undefined ? undefined : agentToolContexts.get(agentId)) ??
    agentToolContexts.get(primaryConfig.id) ??
    primaryToolContext;
  return {
    agentToolContexts,
    handoffAgentConfigs,
    runAgents: [primaryConfig, ...handoffAgentConfigs.values()],
    userMCPAuthMap: userMCPAuthMap ?? primaryConfig.userMCPAuthMap,
    getRoutedToolContext: routing?.getToolContext,
    getToolContext,
  };
}
