import { ResourceType, hasPermissions, hasSubagentCapability } from 'librechat-data-provider';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type {
  ResolveSubagentGraphsParams,
  DiscoverConnectedAgentsDeps,
  DiscoverConnectedAgentsParams,
  DiscoverConnectedAgentsResult,
} from '../discovery';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { SubagentCodeRouting } from '~/code/targets';
import type { InitializedAgent } from '../initialize';
import type { PreparedAgentRun } from '../prepare';
import {
  hasSubagentTargets,
  resolveSubagentGraphs,
  discoverConnectedAgents,
  createRemoteSubagentCodeRouting,
} from '../discovery';
import { getRemoteAgentPermissions } from '~/apiKeys/service';
import { createRemoteSubagentHooks } from './subagents';
import { canAuthorSkillFiles } from '../skills';

type HookParams = Parameters<typeof createRemoteSubagentHooks>[0];
type Http = Pick<DiscoverConnectedAgentsParams, 'req' | 'res'>;

export type RemoteHandoffParams = Omit<DiscoverConnectedAgentsParams, 'resourceType'>;
export type RemoteHandoffDeps = Pick<
  DiscoverConnectedAgentsDeps,
  'getAgent' | 'db' | 'initializeAgent' | 'onAgentInitialized'
> &
  GetRemoteAgentPermissionsDeps;

export type RemoteSubagentsParams<TContext = unknown> = Http &
  Pick<RemoteHandoffParams, 'getEndpointModels'> &
  Pick<
    PreparedAgentRun,
    | 'access'
    | 'connected'
    | 'hasHandoffs'
    | 'agentConfigs'
    | 'primaryConfig'
    | 'skippedAgentIds'
    | 'userMCPAuthMap'
  > &
  Pick<HookParams, 'getRunContext' | 'getClientToolNames' | 'onMCPLoad'> &
  Pick<
    HookParams['skillAccess'],
    'listSkillsByAccess' | 'listAlwaysApplySkills' | 'getAccessibleMcpServerNames'
  > & {
    /** The tool contexts of the main agent and its handoffs. */
    agentToolContexts: Map<string, TContext>;
  };
export type RemoteSubagentsDeps<TContext> = Omit<RemoteHandoffDeps, 'onAgentInitialized'> &
  Required<
    Pick<DiscoverConnectedAgentsDeps, 'getVersionedAgent' | 'loadToolsForSignal' | 'getAppConfig'>
  > & {
    buildAgentToolContext(params: { agent: Agent; config: InitializedAgent }): TContext;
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

interface HandoffServices {
  discoverConnectedAgents: typeof discoverConnectedAgents;
}

interface SubagentServices {
  resolveSubagentGraphs: typeof resolveSubagentGraphs;
  createRemoteSubagentHooks: typeof createRemoteSubagentHooks;
}

/** A remote run reaches only the agents that are shared with its caller for remote use. */
function createPermissionCheck(
  { req }: Http,
  { getEffectivePermissions }: GetRemoteAgentPermissionsDeps,
): DiscoverConnectedAgentsDeps['checkPermission'] {
  return async ({ userId, role, resourceId, requiredPermission }) => {
    if (resourceId == null) return false;
    const permissions = await getRemoteAgentPermissions(
      { getEffectivePermissions },
      userId,
      role,
      resourceId,
      req.user?.idOnTheSource,
    );
    return hasPermissions(permissions, requiredPermission);
  };
}

/** Sets up the agents that a remote run's main agent can hand over to. */
export function discoverRemoteHandoffs(
  params: RemoteHandoffParams,
  { getEffectivePermissions, ...deps }: RemoteHandoffDeps,
  services: HandoffServices = { discoverConnectedAgents },
): Promise<DiscoverConnectedAgentsResult> {
  return services.discoverConnectedAgents(
    { ...params, resourceType: ResourceType.REMOTE_AGENT },
    { ...deps, checkPermission: createPermissionCheck(params, { getEffectivePermissions }) },
  );
}

/** Resolves a remote run's isolated children under the access and workspace rules of its agents. */
export async function resolveRemoteSubagents<TContext>(
  {
    req,
    res,
    access,
    connected,
    hasHandoffs,
    agentConfigs,
    primaryConfig,
    skippedAgentIds,
    userMCPAuthMap,
    agentToolContexts,
    getEndpointModels,
    listSkillsByAccess,
    listAlwaysApplySkills,
    getAccessibleMcpServerNames,
    getRunContext,
    getClientToolNames,
    onMCPLoad,
  }: RemoteSubagentsParams<TContext>,
  {
    getAppConfig,
    buildAgentToolContext,
    getEffectivePermissions,
    ...deps
  }: RemoteSubagentsDeps<TContext>,
  services: SubagentServices = { resolveSubagentGraphs, createRemoteSubagentHooks },
): Promise<RemoteRunAgents<TContext>> {
  const runAgents = [primaryConfig, ...agentConfigs.values()];
  const primaryToolContext = agentToolContexts.get(primaryConfig.id);
  if (!primaryToolContext) throw new Error('The main agent of the run was not set up.');
  const params: ResolveSubagentGraphsParams = {
    ...connected,
    req,
    res,
    skippedAgentIds,
    getEndpointModels,
    rootConfigs: runAgents,
    resourceType: ResourceType.REMOTE_AGENT,
  };
  const enabled =
    hasSubagentCapability(req.config?.endpoints?.agents?.capabilities ?? []) &&
    (hasHandoffs || hasSubagentTargets(primaryConfig.subagents));
  const routing = enabled
    ? createRemoteSubagentCodeRouting<TContext>(params, getAppConfig)
    : undefined;
  let mcpAuth = userMCPAuthMap;
  if (routing) {
    const { skillCreateAllowed, skillsCapabilityEnabled, ephemeralSkillsToggle } = access;
    mcpAuth = await services.resolveSubagentGraphs(params, {
      ...deps,
      getAppConfig,
      codeRouting: routing,
      checkPermission: createPermissionCheck({ req }, { getEffectivePermissions }),
      ...services.createRemoteSubagentHooks({
        req,
        skillAccess: {
          ...access,
          listSkillsByAccess,
          listAlwaysApplySkills,
          getAccessibleMcpServerNames,
          canAuthorSkillFiles: (child) =>
            canAuthorSkillFiles({
              ...child,
              skillCreateAllowed,
              skillsCapabilityEnabled,
              ephemeralSkillsToggle,
            }),
        },
        getRunContext,
        getClientToolNames,
        onMCPLoad,
      }),
      onAgentInitialized(agentId, child, config, routed) {
        const toolContext = buildAgentToolContext({ agent: child, config });
        if (routed) {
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
    });
  }
  return {
    runAgents,
    agentToolContexts,
    handoffAgentConfigs: agentConfigs,
    userMCPAuthMap: mcpAuth ?? primaryConfig.userMCPAuthMap,
    getRoutedToolContext: routing?.getToolContext,
    getToolContext: (agentId, execution) =>
      routing?.getToolContext(agentId, execution) ??
      (agentId === undefined ? undefined : agentToolContexts.get(agentId)) ??
      agentToolContexts.get(primaryConfig.id) ??
      primaryToolContext,
  };
}
