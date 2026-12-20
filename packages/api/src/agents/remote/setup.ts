import { logger } from '@librechat/data-schemas';
import { ResourceType } from 'librechat-data-provider';
import type {
  InitializeAgentDbMethods,
  InitializeAgentParams,
  InitializedAgent,
} from '../initialize';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteToolContext } from './ports';
import type { RemoteSubagentsParams, RemoteRunAgents } from './discovery';
import type { ExecutionContext } from '../authority/context';
import type { GraphSubagentHostConfig } from '../discovery';
import type { OpenAIRunContextParams } from './prompt';
import type { AdmittedRemoteRun } from './admission';
import type { AgentRunEnvelope } from '../envelope';
import { createToolLoader, prepareAgentRun } from '../prepare';
import { createAgentTokenConfigResolver } from '../usage';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createTurnUsage } from '~/insights/record';
import { initializeAgent } from '../initialize';

export interface RemoteSetupParams
  extends Pick<AdmittedRemoteRun, 'agent' | 'runtime'>,
    Required<
      Pick<InitializeAgentParams, 'conversationId' | 'parentMessageId' | 'requestBody' | 'signal'>
    >,
    Pick<InitializeAgentParams, 'manualSkills'>,
    Pick<RemoteSubagentsParams, 'getClientToolNames' | 'onMCPLoad'> {
  envelope: AgentRunEnvelope;
  isResume?: boolean;
  executionContext: ExecutionContext;
  conversationId: string;
  signal: AbortSignal;
  /** The generation job a background run reports to. */
  job?: { streamId: string | null; jobCreatedAt?: number };
  /** Read when a subagent is first called, which is after the run was prepared. */
  getMCP: () => Pick<OpenAIRunContextParams, 'mcpManager' | 'configServers'>;
}

export interface RemoteRunSetup extends RemoteRunAgents<RemoteToolContext> {
  turnUsage?: InitializeAgentDbMethods['turnUsage'];
  primaryConfig: InitializedAgent;
  memoryAvailable: boolean;
  /** Every skill the caller may see, also outside the scope of this agent. */
  accessibleSkillIds: NonNullable<InitializeAgentParams['accessibleSkillIds']>;
  /** Every agent whose own content reaches a model: the run's agents and their subagents. */
  modelBoundAgents: InitializedAgent[];
  resolveEndpointTokenConfig: Awaited<
    ReturnType<typeof createAgentTokenConfigResolver>
  >['resolveEndpointTokenConfig'];
}

interface SetupHelpers {
  initializeAgent: typeof initializeAgent;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  createAgentTokenConfigResolver: typeof createAgentTokenConfigResolver;
}

function collectModelBoundAgents(runAgents: readonly InitializedAgent[]): InitializedAgent[] {
  const agents = new Map<string, InitializedAgent>();
  const pending: GraphSubagentHostConfig[] = [...runAgents];
  for (let index = 0; index < pending.length; index++) {
    const agent = pending[index];
    if (!agent?.id || agents.has(agent.id)) {
      continue;
    }
    agents.set(agent.id, agent);
    for (const subagent of agent.subagentAgentConfigs?.values() ?? []) {
      pending.push(subagent);
    }
    for (const graph of agent.subagentGraphConfigs ?? []) {
      pending.push(...graph.memberConfigs);
    }
  }
  return [...agents.values()];
}

/**
 * Prepares an admitted run's agents under its caller's grants: the key's MCP grant, the tools,
 * memories and skills the caller's role allows, the agent itself, and its handoffs and subagents.
 */
export async function setUpRemoteAgentRun(
  {
    agent,
    runtime,
    envelope: { principal, payload },
    isResume,
    executionContext,
    conversationId,
    parentMessageId,
    requestBody,
    manualSkills,
    signal,
    job,
    getMCP,
    getClientToolNames,
    onMCPLoad,
  }: RemoteSetupParams,
  services: RemoteAgentServices,
  deps: RemoteAgentDeps,
  helpers: SetupHelpers = {
    initializeAgent,
    getSafeErrorMetadata,
    createAgentTokenConfigResolver,
  },
): Promise<RemoteRunSetup> {
  const { appConfig, getEndpointModels } = services;
  const { userId, role } = principal;
  // Under `remoteApi.integrations.mode: delegated`, a personal key's run may use only
  // the MCP servers and tools its owner granted that key for this agent.
  await services.prepareGrant({ executionContext, signal });

  // Whether the run is refused, rather than run without, an MCP server that does not load.
  await services.resolveMCPStrict();

  const loadToolsForSignal = (signal: AbortSignal) =>
    createToolLoader(
      signal,
      (load) =>
        services.loadToolDefinitions({
          ...load,
          agentResourceType: ResourceType.REMOTE_AGENT,
          definitionsOnly: true,
          streamId: job?.streamId ?? null,
          jobCreatedAt: job?.jobCreatedAt,
          unattended: executionContext.unattended,
        }),
      helpers.getSafeErrorMetadata,
    );
  const { listSkillsByAccess, listAlwaysApplySkills, getSkillByName } = deps.getSkillMethods();
  const turnUsage = createTurnUsage({
    isResume,
    enabled: appConfig?.interfaceConfig?.usageStats,
    retentionDays: appConfig?.interfaceConfig?.usageStatsRetentionDays,
    user: { id: userId, tenantId: principal.tenantId },
    secret: appConfig?.interfaceConfig?.usageStats ? deps.getKey() : undefined,
    write: deps.db.recordItemUsage,
  });
  const db: InitializeAgentDbMethods = {
    turnUsage,
    ...deps.initializerDb,
    uploadRegistry: deps.initializerDb.uploadRegistry ?? deps.getSkillToolDeps?.()?.uploadRegistry,
    listSkillsByAccess,
    listAlwaysApplySkills,
    getSkillByName,
  };

  const agentToolContexts = new Map<string, RemoteToolContext>();
  const prepared = await prepareAgentRun(
    {
      signal,
      appConfig,
      isResume,
      conversationId,
      requestFiles: [],
      agentChain: false,
      /** No later turn of an API run would report what a tool does after the run, so no agent of
       *  one is offered background calls, whatever the deployment or the agent allows. */
      backgroundTools: false,
      skillsToggle: payload.ephemeralAgent?.skills,
      user: { id: userId, role, idOnTheSource: services.user?.idOnTheSource },
    },
    {
      /** The run was admitted before, with its agent, conversation, project and code environment. */
      admit: async () => agent,
      settle: (agent) => ({
        agent,
        requestBody,
        manualSkills,
        parentMessageId,
        endpointOption: {
          endpoint: agent.provider,
          model_parameters: agent.model_parameters ?? {},
        },
      }),
      skills: {
        getUserById: deps.db.getUserById,
        canCreateSkill: services.canCreateSkill,
        findAccessibleResources: deps.findAccessibleResources,
        withDeploymentSkillIds: deps.withDeploymentSkillIds,
      },
      loadTools: loadToolsForSignal(signal),
      resolveToolRoleGrants: services.resolveToolRoleGrants,
      resolveMemoryAvailability: (enabledCapabilities) =>
        deps.resolveMemoryAvailability({
          enabledCapabilities,
          memoryConfig: appConfig?.memory,
          user: services.user,
          getRoleByName: deps.db.getRoleByName,
        }),
      /** Called by `initializeAgent` only when an agent's built provider config
       *  turns native web search on. It reaches the initializer with `runtime`
       *  and no `req`, so this is what lets it join the grants memoized on this
       *  request instead of issuing its own read. */
      resolveWebSearchGrant: async () => (await services.resolveToolRoleGrants()).webSearch,
      /** Resolves any agent's `instructionsPrompt` link this run encounters — primary
       *  or handoff. No default resolution path, unlike `resolveWebSearchGrant`. */
      resolveLinkedInstructions: deps.getLinkedInstructionsResolver(),
      initializeAgent: (params) => helpers.initializeAgent({ ...params, runtime }, db),
      discoverConnectedAgents: (params, onAgentInitialized) =>
        services.discoverConnectedAgents(
          { ...params, getEndpointModels },
          {
            db,
            onAgentInitialized,
            getAgent: deps.getAgent,
            initializeAgent: helpers.initializeAgent,
            getEffectivePermissions: deps.getEffectivePermissions,
          },
        ),
      onAgent: (agentId, agent, config) => {
        agentToolContexts.set(agentId, deps.buildAgentToolContext({ agent, config }));
      },
    },
  );
  const { access, primaryConfig } = prepared;
  const { memoryAvailable, accessibleSkillIds } = access;

  const discovered = await services.resolveSubagents(
    {
      ...prepared,
      agentToolContexts,
      getEndpointModels,
      listSkillsByAccess,
      listAlwaysApplySkills,
      getAccessibleMcpServerNames: db.getAccessibleMcpServerNames,
      getRunContext: () => ({
        userId,
        memoryAvailable,
        getUserMemories: deps.db.getUserMemories,
        getFormattedMemories: deps.db.getFormattedMemories,
        ...getMCP(),
        user: services.user,
        logger,
      }),
      getClientToolNames,
      onMCPLoad,
    },
    {
      db,
      loadToolsForSignal,
      getAgent: deps.getAgent,
      getAppConfig: deps.getAppConfig,
      getVersionedAgent: deps.getVersionedAgent,
      initializeAgent: helpers.initializeAgent,
      buildAgentToolContext: deps.buildAgentToolContext,
      getEffectivePermissions: deps.getEffectivePermissions,
    },
  );
  const { resolveEndpointTokenConfig } = await helpers.createAgentTokenConfigResolver({
    agentToolContexts: discovered.agentToolContexts,
    fallback: primaryConfig.endpointTokenConfig,
    appConfig,
    primaryEndpoint: primaryConfig.endpoint,
    userId: services.user?.id,
    tenantId: services.user?.tenantId,
    tokenConfigStore: deps.getTokenConfigStore(),
  });
  return {
    ...discovered,
    turnUsage,
    primaryConfig,
    memoryAvailable,
    accessibleSkillIds,
    modelBoundAgents: collectModelBoundAgents(discovered.runAgents),
    resolveEndpointTokenConfig,
  };
}
