import {
  ResourceType,
  hasPermissions,
  PermissionBits,
  hasSubagentCapability,
} from 'librechat-data-provider';
import type { SubagentExecutionContext } from '@librechat/agents';
import type { ScheduleMCPOutcome } from 'librechat-data-provider';
import type {
  DiscoverConnectedAgentsDeps,
  DiscoverConnectedAgentsParams,
  DiscoverConnectedAgentsResult,
} from '../discovery';
import type { OpenAIRunContextDeps, OpenAIRunContextParams } from './prompt';
import type { InitializedAgent, InitializeAgentParams } from '../initialize';
import type { GetRemoteAgentPermissionsDeps } from '~/apiKeys/service';
import type { SubagentHost, SubagentRun } from '../subagents/run';
import type { SubagentCodeRouting } from '~/code/targets';
import type { PreparedAgentRun } from '../prepare';
import {
  hasSubagentTargets,
  initializeLoadedAgent,
  discoverConnectedAgents,
  createRemoteSubagentCodeRouting,
} from '../discovery';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { collectModelBoundAgentFiles } from '../hitl/inspection';
import { getRemoteAgentPermissions } from '~/apiKeys/service';
import { reportLocatorTraversalFailure } from '~/app/metrics';
import { getLookupConcurrency } from '~/utils/concurrency';
import { getSafeErrorMetadata } from '~/utils/errors';
import { applyRemoteAgentContext } from './prompt';
import { setUpSubagents } from '../subagents/run';
import { getMessageFilterPii } from '../policy';
import { isModelSpecAgentId } from '../specs';
import { checkMCPLoad } from './mcp';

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
  Pick<
    SubagentRun<TContext>,
    'listSkillsByAccess' | 'listAlwaysApplySkills' | 'getAccessibleMcpServerNames'
  > & {
    /** What the instructions of a subagent are completed from. */
    getRunContext: () => Omit<OpenAIRunContextParams, 'runAgents' | 'req'>;
    getClientToolNames?: () => ReadonlySet<string>;
    /** Told which MCP servers the run goes without once a called subagent's tools have loaded. */
    onMCPLoad?: (outcomes: ScheduleMCPOutcome[] | undefined) => void;
    /** The tool contexts of the main agent and its handoffs. */
    agentToolContexts: Map<string, TContext>;
  };
export interface RemoteSubagentsDeps<TContext>
  extends Pick<RemoteHandoffDeps, 'db' | 'initializeAgent'>,
    GetRemoteAgentPermissionsDeps,
    Pick<SubagentHost<TContext>, 'buildAgentToolContext' | 'primeSkillFiles'>,
    Required<Pick<SubagentHost<TContext>, 'getAppConfig'>> {
  /** Reads an agent with its version, which holds a call to the agent that was listed. */
  getVersionedAgent: DiscoverConnectedAgentsDeps['getAgent'];
  loadToolsForSignal: (signal: AbortSignal) => InitializeAgentParams['loadTools'];
}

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
  setUpSubagents: typeof setUpSubagents;
  context?: OpenAIRunContextDeps;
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

/** How an API reads, checks and sets up one subagent. */
export function createRemoteSubagentHost<TContext>(
  {
    req,
    res,
    connected,
    getEndpointModels,
    getRunContext,
    getClientToolNames,
    onMCPLoad,
  }: RemoteSubagentsParams<TContext>,
  {
    db,
    getAppConfig,
    initializeAgent,
    primeSkillFiles,
    getVersionedAgent,
    loadToolsForSignal,
    buildAgentToolContext,
    getEffectivePermissions,
  }: RemoteSubagentsDeps<TContext>,
  context?: OpenAIRunContextDeps,
): SubagentHost<TContext> {
  const userId = req.user?.id;
  const checkPermission = createPermissionCheck({ req }, { getEffectivePermissions });
  const inspection = {
    onTraversalFailure: reportLocatorTraversalFailure,
    filters: req.config?.filters,
    legacyPii: getMessageFilterPii(req.config),
  };
  return {
    getAppConfig,
    primeSkillFiles,
    buildAgentToolContext,
    describeError: getSafeErrorMetadata,
    /** A model spec has no grant for remote use, and must not inherit the one of the app. */
    loadAgent: async (id) => (isModelSpecAgentId(id) ? null : getVersionedAgent({ id })),
    canView: async (agent) =>
      !!userId &&
      checkPermission({
        userId,
        role: req.user?.role,
        resourceType: ResourceType.REMOTE_AGENT,
        resourceId: agent._id,
        requiredPermission: PermissionBits.VIEW,
      }),
    describeAgent: ({ name, description }) => {
      assertModelBoundContent({ ...inspection, agents: [{ name, description }] });
      return {};
    },
    refuse: (id) => new Error(`Subagent ${id} is no longer available for this run.`),
    initializeAgent: (agent, signal) =>
      initializeLoadedAgent(
        agent,
        {
          ...connected,
          req,
          res,
          signal,
          getEndpointModels,
          loadTools: loadToolsForSignal(signal),
          /** Only an agent that is there as the run starts is asked about them. */
          asksForPluginTools: false,
        },
        { db, initializeAgent },
      ),
    admitAgent: async (config) => {
      // A child loaded once the run started is held to the same MCP readiness before it runs.
      const outcomes = checkMCPLoad(req);
      onMCPLoad?.(outcomes);
      const clientToolNames = getClientToolNames?.();
      if (
        clientToolNames?.size &&
        config.toolDefinitions?.some(({ name }) => clientToolNames.has(name))
      ) {
        throw new Error('A selected subagent provides a function tool declared by the caller.');
      }
      await applyRemoteAgentContext({ ...getRunContext(), req, runAgents: [config] }, context);
      assertModelBoundContent({
        ...inspection,
        agents: [config],
        skills: [...(config.manualSkillPrimes ?? []), ...(config.alwaysApplySkillPrimes ?? [])],
        files: collectModelBoundAgentFiles([config]),
      });
    },
  };
}

/** Sets up a remote run's subagents under the access and workspace rules of its agents. */
export async function resolveRemoteSubagents<TContext>(
  params: RemoteSubagentsParams<TContext>,
  deps: RemoteSubagentsDeps<TContext>,
  services: SubagentServices = { setUpSubagents },
): Promise<RemoteRunAgents<TContext>> {
  const { req, res, access, connected, agentConfigs, primaryConfig, agentToolContexts } = params;
  const { config: appConfig } = req;
  const runAgents = [primaryConfig, ...agentConfigs.values()];
  const primaryToolContext = agentToolContexts.get(primaryConfig.id);
  if (!primaryToolContext) throw new Error('The main agent of the run was not set up.');
  const capabilities = appConfig?.endpoints?.agents?.capabilities ?? [];
  const enabled =
    hasSubagentCapability(capabilities) &&
    (params.hasHandoffs || hasSubagentTargets(primaryConfig.subagents));
  const routing = enabled
    ? createRemoteSubagentCodeRouting<TContext>(
        { ...connected, req, res, getEndpointModels: params.getEndpointModels },
        deps.getAppConfig,
      )
    : undefined;
  let mcpAuth = params.userMCPAuthMap;
  if (routing) {
    /** Grows with each subagent that loads, also while the run is going on. */
    const userMCPAuthMap: SubagentRun<TContext>['userMCPAuthMap'] = {};
    for (const agent of runAgents) Object.assign(userMCPAuthMap, agent.userMCPAuthMap);
    mcpAuth = userMCPAuthMap;
    await services.setUpSubagents<TContext>(
      {
        req,
        access,
        routing,
        appConfig,
        agentToolContexts,
        rootConfigs: runAgents,
        userMCPAuthMap,
        signal: connected.signal,
        requestBody: connected.requestBody,
        conversation: req.resolvedConversation,
        skippedAgentIds: params.skippedAgentIds,
        conversationId: connected.conversationId,
        capabilities: new Set<string>(capabilities),
        listSkillsByAccess: params.listSkillsByAccess,
        listAlwaysApplySkills: params.listAlwaysApplySkills,
        getAccessibleMcpServerNames: params.getAccessibleMcpServerNames,
        allowedStatefulCodeEnvironments: connected.allowedStatefulCodeEnvironments,
        endsWithRun: true,
        rules: {
          limit: 'named',
          strict: true,
          placeOwnTeams: false,
          lookups: getLookupConcurrency(appConfig, 'connectedAgentLoads'),
        },
      },
      createRemoteSubagentHost(params, deps, services.context),
    );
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
