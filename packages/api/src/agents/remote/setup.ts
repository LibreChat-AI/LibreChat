import { logger } from '@librechat/data-schemas';
import { EModelEndpoint, ResourceType, paramEndpoints } from 'librechat-data-provider';
import type {
  InitializeAgentDbMethods,
  InitializeAgentParams,
  InitializedAgent,
} from '../initialize';
import type { RemoteAgentDeps, RemoteAgentServices, RemoteToolContext } from './ports';
import type { RemoteSubagentsParams, RemoteRunAgents } from './discovery';
import type { ExecutionContext } from '../authority/context';
import type { OpenAIRunContextParams } from './prompt';
import type { AdmittedRemoteRun } from './admission';
import type { AgentRunEnvelope } from '../envelope';
import { createToolLoader, prepareAgentRun } from '../prepare';
import { createConfiguredTurnUsage } from '~/insights/record';
import { resolveAgentAttachmentLimits } from '../attachments';
import { createAgentTokenConfigResolver } from '../usage';
import { collectLoadedAgents } from '../instructions/run';
import { getSafeErrorMetadata } from '~/utils/errors';
import { initializeAgent } from '../initialize';
import { readNamedFileIds } from './named';

export interface RemoteSetupParams
  extends Pick<AdmittedRemoteRun, 'agent' | 'runtime'>,
    Required<
      Pick<InitializeAgentParams, 'conversationId' | 'parentMessageId' | 'requestBody' | 'signal'>
    >,
    Pick<InitializeAgentParams, 'manualSkills'>,
    Pick<RemoteSubagentsParams, 'getClientToolNames' | 'onMCPLoad'> {
  envelope: AgentRunEnvelope;
  /** Used in place of the agent's own, when the caller changes one of them for this run. */
  modelParameters?: Record<string, unknown>;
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
  /** What each agent of the run is told about the person. */
  memories: ReturnType<RemoteAgentServices['openMemories']>;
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

/**
 * Prepares an admitted run's agents under its caller's grants: the key's MCP grant, the tools,
 * memories and skills the caller's role allows, the agent itself, and its handoffs and subagents.
 * What web chat does as well belongs to `prepareAgentRun` and the helpers it shares; each item
 * kept here says why it is the API's alone.
 */
export async function setUpRemoteAgentRun(
  {
    agent,
    runtime,
    envelope,
    isResume,
    executionContext,
    conversationId,
    parentMessageId,
    requestBody,
    manualSkills,
    modelParameters,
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
  const { principal, payload } = envelope;
  const { userId, role } = principal;
  const endpoint = agent.endpoint ?? agent.provider;
  const { fileLimit } = resolveAgentAttachmentLimits({
    endpoint,
    fileConfig: appConfig?.fileConfig,
    endpointType: paramEndpoints.has(endpoint) ? undefined : EModelEndpoint.custom,
  });
  // API-only: under `remoteApi.integrations.mode: delegated`, a personal key's run may use only
  // the MCP servers and tools its owner granted that key for this agent.
  await services.prepareGrant({ executionContext, signal });

  // API-only: the key's choice, else `remoteApi.mcpStrict`, of whether the run is refused, rather
  // than run without, an MCP server that does not load.
  await services.resolveMCPStrict();

  /** API-only: tools load under the agent's remote-use grant, for the job a background run
   *  reports to. */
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
  const turnUsage = createConfiguredTurnUsage(
    appConfig?.interfaceConfig,
    { isResume, user: { id: userId, tenantId: principal.tenantId } },
    { getSecret: deps.getUsageKey, write: deps.db.recordItemUsage },
  );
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
      /** API-only: a caller sends its files inside its messages. `resolveRemoteInputFiles` checks
       *  them and gives them to the model; here the tools learn which ones there are. */
      requestFiles: [],
      namedFileIds: readNamedFileIds(envelope, fileLimit),
      /** API-only: an API agent reaches others only by handoff, never by the deprecated chain. */
      agentChain: false,
      /** API-only: no later turn of an API run would report what a tool does after the run, so the
       *  run waits for its background calls before it ends (`createRunTasks`). */
      backgroundEndsWithRun: true,
      /** API-only: a program that shows no visuals would show their source instead. */
      drawsVisuals: payload.visuals === true,
      skillsToggle: payload.ephemeralAgent?.skills,
      user: { id: userId, role, idOnTheSource: services.user?.idOnTheSource },
    },
    {
      /** API-only: the run was admitted before, with its agent, conversation, project and code
       *  environment. */
      admit: async () => agent,
      /** API-only: a caller names an agent, not an endpoint or a model spec. */
      settle: (agent) => ({
        agent,
        requestBody,
        manualSkills,
        parentMessageId,
        endpointOption: {
          endpoint: agent.provider,
          model_parameters: modelParameters ?? agent.model_parameters ?? {},
        },
      }),
      skills: {
        getUserById: deps.db.getUserById,
        canCreateSkill: services.canCreateSkill,
        findAccessibleResources: deps.findAccessibleResources,
        findPluginSkillIds: deps.findPluginSkillIds,
        findPluginServers: deps.findPluginServers,
        withDeploymentSkillIds: deps.withDeploymentSkillIds,
      },
      loadTools: loadToolsForSignal(signal),
      resolveToolRoleGrants: services.resolveToolRoleGrants,
      /** API-only: a caller can keep memories out of a run whose answer others will read. */
      resolveMemoryAvailability: (enabledCapabilities) =>
        payload.memory !== 'none' &&
        deps.resolveMemoryAvailability({
          enabledCapabilities,
          memoryConfig: appConfig?.memory,
          user: services.user,
          getRoleByName: deps.db.getRoleByName,
        }),
      /** API-only: called by `initializeAgent` only when an agent's built provider config
       *  turns native web search on. It reaches the initializer with `runtime`
       *  and no `req`, so this is what lets it join the grants memoized on this
       *  request instead of issuing its own read. */
      resolveWebSearchGrant: async () => (await services.resolveToolRoleGrants()).webSearch,
      /** Resolves any agent's `instructionsPrompt` link this run encounters — primary
       *  or handoff. No default resolution path, unlike `resolveWebSearchGrant`. */
      resolveLinkedInstructions: deps.getLinkedInstructionsResolver(),
      /** API-only: an API run carries its caller in `runtime`, not in a request. */
      initializeAgent: (params) => helpers.initializeAgent({ ...params, runtime }, db),
      /** API-only: a handoff is reached only when it is shared with the caller for remote use. */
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
      toolContexts: { byAgentId: agentToolContexts, build: deps.buildAgentToolContext },
    },
  );
  const { access, primaryConfig } = prepared;
  const { accessibleSkillIds } = access;
  const memories = services.openMemories({
    primary: primaryConfig,
    withheld: payload.memory === 'none',
  });

  /** API-only: subagents are shared for remote use too, and may not declare a function tool that the
   *  caller declared. */
  const discovered = await services.resolveSubagents(
    {
      ...prepared,
      agentToolContexts,
      getEndpointModels,
      listSkillsByAccess,
      listAlwaysApplySkills,
      getAccessibleMcpServerNames: db.getAccessibleMcpServerNames,
      getRunContext: () => ({
        readMemories: memories.read,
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
    memories,
    accessibleSkillIds,
    modelBoundAgents: collectLoadedAgents(discovered.runAgents),
    resolveEndpointTokenConfig,
  };
}
