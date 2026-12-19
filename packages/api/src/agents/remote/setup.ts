import { logger } from '@librechat/data-schemas';
import { AgentCapabilities, EModelEndpoint, ResourceType } from 'librechat-data-provider';
import type {
  InitializeAgentDbMethods,
  InitializeAgentParams,
  InitializedAgent,
} from '../initialize';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteToolContext } from './ports';
import type { RemoteDiscoveryParams, RemoteRunAgents } from './discovery';
import type { ExecutionContext } from '../authority/context';
import type { GraphSubagentHostConfig } from '../discovery';
import type { OpenAIRunContextParams } from './prompt';
import type { AdmittedRemoteRun } from './admission';
import type { AgentRunEnvelope } from '../envelope';
import { canAuthorSkillFiles, resolveAgentScopedSkillIds } from '../skills';
import { isContentFilterError } from '~/middleware/contentFilter';
import { isFatalAgentInitializationError } from '../errors';
import { createAgentTokenConfigResolver } from '../usage';
import { loadSkillStates } from '~/skills/skillStates';
import { getSafeErrorMetadata } from '~/utils/errors';
import { createTurnUsage } from '~/insights/record';
import { loadSkillAccess } from '~/skills/access';
import { initializeAgent } from '../initialize';

type LoadTools = NonNullable<InitializeAgentParams['loadTools']>;

export interface RemoteSetupParams
  extends Pick<AdmittedRemoteRun, 'agent' | 'runtime'>,
    Required<
      Pick<InitializeAgentParams, 'conversationId' | 'parentMessageId' | 'requestBody' | 'signal'>
    >,
    Pick<InitializeAgentParams, 'manualSkills'>,
    Pick<RemoteDiscoveryParams, 'getClientToolNames' | 'onMCPLoad'> {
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
  loadSkillAccess: typeof loadSkillAccess;
  loadSkillStates: typeof loadSkillStates;
  canAuthorSkillFiles: typeof canAuthorSkillFiles;
  isContentFilterError: typeof isContentFilterError;
  getSafeErrorMetadata: typeof getSafeErrorMetadata;
  resolveAgentScopedSkillIds: typeof resolveAgentScopedSkillIds;
  createAgentTokenConfigResolver: typeof createAgentTokenConfigResolver;
  isFatalAgentInitializationError: typeof isFatalAgentInitializationError;
}

/** Loads the definitions of an agent's tools. The tools themselves load when the model calls one. */
function createToolLoader(
  services: RemoteAgentServices,
  {
    signal,
    unattended,
    job: { streamId, jobCreatedAt } = { streamId: null },
  }: Pick<RemoteSetupParams, 'signal' | 'job'> & { unattended: boolean },
  helpers: SetupHelpers,
): LoadTools {
  return async ({
    tools,
    model,
    agentId,
    provider,
    tool_options,
    tool_resources,
    repositoryInstructions,
    prefetchRepositoryInstructions,
    requestBody,
    codeExecutionContext,
    attachedEnvironmentOptOut,
    accessibleMcpServerNames,
  }) => {
    try {
      return await services.loadToolDefinitions({
        agent: { id: agentId, tools, provider, model, tool_options, repositoryInstructions },
        prefetchRepositoryInstructions,
        signal,
        requestBody,
        tool_resources,
        codeExecutionContext,
        attachedEnvironmentOptOut,
        agentResourceType: ResourceType.REMOTE_AGENT,
        definitionsOnly: true,
        accessibleMcpServerNames,
        streamId,
        jobCreatedAt,
        unattended,
      });
    } catch (error) {
      if (
        helpers.isFatalAgentInitializationError(error, { signal }) ||
        helpers.isContentFilterError(error)
      ) {
        throw error;
      }
      logger.error(`Error loading tools for agent ${agentId}`, helpers.getSafeErrorMetadata(error));
      return null;
    }
  };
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
    loadSkillAccess,
    loadSkillStates,
    canAuthorSkillFiles,
    isContentFilterError,
    getSafeErrorMetadata,
    resolveAgentScopedSkillIds,
    createAgentTokenConfigResolver,
    isFatalAgentInitializationError,
  },
): Promise<RemoteRunSetup> {
  const { appConfig, getEndpointModels } = services;
  const { userId, role } = principal;
  const agentsConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
  const allowedProviders = new Set<string>(agentsConfig?.allowedProviders);

  // Under `remoteApi.integrations.mode: delegated`, a personal key's run may use only
  // the MCP servers and tools its owner granted that key for this agent.
  await services.prepareGrant({ executionContext, signal });

  // Whether the run is refused, rather than run without, an MCP server that does not load.
  await services.resolveMCPStrict();

  const loadToolsForSignal = (signal: AbortSignal) =>
    createToolLoader(services, { signal, job, unattended: executionContext.unattended }, helpers);
  const loadTools = loadToolsForSignal(signal);
  const endpointOption = {
    endpoint: agent.provider,
    model_parameters: agent.model_parameters ?? {},
  };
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

  const capabilities = new Set(agentsConfig?.capabilities);
  const codeEnabled = capabilities.has(AgentCapabilities.execute_code);
  const fileSearchEnabled = capabilities.has(AgentCapabilities.file_search);
  /** Started before the memory read rather than awaited on its own line, so
   *  the role lookup overlaps that query instead of preceding it. Skipped
   *  when the deployment has both capabilities off — both flags are false
   *  either way, so the read would be pure load on every request. One
   *  lookup answers both. */
  const toolRoleGrants = codeEnabled || fileSearchEnabled ? services.resolveToolRoleGrants() : null;
  const memoryAvailable = await deps.resolveMemoryAvailability({
    enabledCapabilities: capabilities,
    memoryConfig: appConfig?.memory,
    user: services.user,
    getRoleByName: deps.db.getRoleByName,
  });
  /** The deployment switch AND the role grant: `initializeAgent` rebuilds
   *  `bash_tool`, `read_file` and the workspace file tools from this flag,
   *  and forwards the code-environment context to their handlers. */
  const codeEnvAvailable = codeEnabled && (await toolRoleGrants)?.runCode === true;
  /** The same pairing for the other gated tool, read only by the resend-file
   *  priming: `false` skips re-hydrating prior-turn `file_search` files for
   *  a tool the loader is about to drop. */
  const fileSearchAvailable = fileSearchEnabled && (await toolRoleGrants)?.fileSearch === true;
  /** Called by `initializeAgent` only when an agent's built provider config
   *  turns native web search on. It reaches the initializer with `runtime`
   *  and no `req`, so this is what lets it join the grants memoized on this
   *  request instead of issuing its own read. */
  const resolveWebSearchGrant = async () => (await services.resolveToolRoleGrants()).webSearch;
  /** The same for provider-native code execution, against `RUN_CODE`. */
  const resolveRunCodeGrant = async () => (await services.resolveToolRoleGrants()).runCode;
  /** Resolves any agent's `instructionsPrompt` link this run encounters — primary
   *  or handoff. No default resolution path, unlike `resolveWebSearchGrant`. */
  const resolveLinkedInstructions = deps.getLinkedInstructionsResolver();

  const skillsCapabilityEnabled = capabilities.has(AgentCapabilities.skills);
  const ephemeralSkillsToggle = payload.ephemeralAgent?.skills === true;
  const { accessibleSkillIds, editableSkillIds, skillCreateAllowed } =
    await helpers.loadSkillAccess(
      {
        enabled: skillsCapabilityEnabled,
        userId,
        role,
        idOnTheSource: services.user?.idOnTheSource,
      },
      {
        findAccessibleResources: deps.findAccessibleResources,
        withDeploymentSkillIds: deps.withDeploymentSkillIds,
        canCreateSkill: services.canCreateSkill,
      },
    );
  const { skillStates, defaultActiveOnShare } = await helpers.loadSkillStates({
    userId,
    appConfig,
    getUserById: deps.db.getUserById,
    accessibleSkillIds,
  });
  const scopeSkills = (ids: typeof accessibleSkillIds) =>
    helpers.resolveAgentScopedSkillIds({
      agent,
      accessibleSkillIds: ids,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });

  const primaryConfig = await helpers.initializeAgent(
    {
      runtime,
      loadTools,
      requestFiles: [],
      conversationId,
      parentMessageId,
      requestBody,
      agent,
      endpointOption,
      allowedProviders,
      isInitialAgent: true,
      useChatProjectContext: true,
      accessibleSkillIds: scopeSkills(accessibleSkillIds),
      skillAuthoringAvailable: helpers.canAuthorSkillFiles({
        agent,
        scopedEditableSkillIds: scopeSkills(editableSkillIds),
        skillCreateAllowed,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
      }),
      codeEnvAvailable,
      fileSearchAvailable,
      resolveWebSearchGrant,
      resolveRunCodeGrant,
      resolveLinkedInstructions,
      recordLinkedPromptUsage: !isResume,
      /** No later turn of an API run would report what a tool does after the run, so no agent of
       *  one is offered background calls, whatever the deployment or the agent allows. */
      backgroundToolsAvailable: false,
      toolIntentsAvailable: capabilities.has(AgentCapabilities.tool_intents),
      statefulSessionsAvailable: capabilities.has(AgentCapabilities.stateful_code_sessions),
      allowedStatefulCodeEnvironments: agentsConfig?.statefulCodeSessions?.allowedEnvironments,
      memoryAvailable,
      skillStates,
      defaultActiveOnShare,
      manualSkills,
      signal,
    },
    db,
  );

  const discovered = await services.discover(
    {
      signal,
      agent,
      primaryConfig,
      endpointOption,
      allowedProviders,
      getEndpointModels,
      loadTools,
      conversationId,
      parentMessageId,
      requestBody,
      codeEnvAvailable,
      fileSearchAvailable,
      resolveWebSearchGrant,
      resolveRunCodeGrant,
      resolveLinkedInstructions,
      recordLinkedPromptUsage: !isResume,
      memoryAvailable,
      skillCreateAllowed,
      skillAccess: {
        accessibleSkillIds,
        editableSkillIds,
        skillsCapabilityEnabled,
        ephemeralSkillsToggle,
        skillStates,
        defaultActiveOnShare,
        listSkillsByAccess,
        listAlwaysApplySkills,
        getAccessibleMcpServerNames: db.getAccessibleMcpServerNames,
      },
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
      getAgent: deps.getAgent,
      getVersionedAgent: deps.getVersionedAgent,
      loadToolsForSignal,
      getAppConfig: deps.getAppConfig,
      buildAgentToolContext: deps.buildAgentToolContext,
      canAuthorSkillFiles: helpers.canAuthorSkillFiles,
      initializeAgent: helpers.initializeAgent,
      db,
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
