import { logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  AgentCapabilities,
  resolveAllowedStatefulCodeEnvironments,
} from 'librechat-data-provider';
import type { Agent, TCustomVisuals } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  GraphSubagentHostConfig,
  OnAgentInitializedCallback,
  DiscoverConnectedAgentsParams,
  DiscoverConnectedAgentsResult,
} from './discovery';
import type { InitializedAgent, InitializeAgentParams } from './initialize';
import type { SkillAccess, SkillAccessDeps } from '~/skills/access';
import type { ToolRoleGrants } from '~/tools/rolePermissions';
import { canAuthorSkillFiles, resolveAgentScopedSkillIds } from './skills';
import { isContentFilterError } from '~/middleware/contentFilter';
import { isFatalAgentInitializationError } from './errors';
import { letFirstAgentCollect } from './background';
import { loadSkillAccess } from '~/skills/access';

export type LoadTools = NonNullable<InitializeAgentParams['loadTools']>;
export type SkillIds = NonNullable<InitializeAgentParams['accessibleSkillIds']>;
type LoadToolsInput = Parameters<LoadTools>[0];

/** One agent's tool load, without the run's own values, which its entry point adds. */
export interface AgentToolLoad
  extends Pick<
    LoadToolsInput,
    | 'requestBody'
    | 'tool_resources'
    | 'codeExecutionContext'
    | 'attachedEnvironmentOptOut'
    | 'accessibleMcpServerNames'
    | 'prefetchRepositoryInstructions'
  > {
  signal: AbortSignal;
  agent: Pick<
    LoadToolsInput,
    | 'tools'
    | 'actions'
    | 'model'
    | 'provider'
    | 'tool_options'
    | 'secret_tools'
    | 'repositoryInstructions'
  > & { id: string };
}

/** What the caller may use in a run, read once for all of its agents. */
export interface RunAccess extends SkillAccess<SkillIds[number]> {
  memoryAvailable: boolean;
  /** The deployment's switch and the caller's role grant, as for `file_search`. */
  codeEnvAvailable: boolean;
  fileSearchAvailable: boolean;
  toolIntentsAvailable: boolean;
  /** The deployment's switch, for an entry point whose answers are shown with their visuals. */
  visualsAvailable: boolean;
  /** Set when the caller's deployment, role and tenant let agents draw visuals of their own. */
  customVisuals?: TCustomVisuals;
  backgroundToolsAvailable: boolean;
  statefulSessionsAvailable: boolean;
  skillsCapabilityEnabled: boolean;
  ephemeralSkillsToggle: boolean;
}

/** What an entry point settled for the main agent, once its own checks and reads are done. */
export interface RunTurn
  extends Pick<InitializeAgentParams, 'modelSpec' | 'manualSkills' | 'parentMessageId'>,
    Required<Pick<InitializeAgentParams, 'endpointOption' | 'requestBody'>> {
  agent: Agent;
}

export interface AgentRun {
  user: { id: string; role?: string | null; idOnTheSource?: string | null };
  appConfig?: AppConfig;
  signal: AbortSignal;
  conversationId?: string | null;
  requestFiles: NonNullable<InitializeAgentParams['requestFiles']>;
  namedFileIds?: InitializeAgentParams['namedFileIds'];
  /** The skills switch of an agent that is not saved. */
  skillsToggle?: boolean;
  /** The turn is already in flight, so linked prompts are not counted again. */
  isResume?: boolean;
  /** Set for an entry point without a later turn that could report what a tool does after the run. */
  backgroundEndsWithRun: boolean;
  /** Whether whoever shows the answer draws the visuals in it. */
  drawsVisuals: boolean;
  /** The same for the ones that an agent draws itself. Only a browser chat can show them. */
  customVisuals?: TCustomVisuals;
  /** Whether the deprecated chain of an agent is followed besides its handoffs. */
  agentChain: boolean;
}

/** Where a run keeps the tool context of each of its agents. */
export interface ToolContexts<TContext> {
  byAgentId: Map<string, TContext>;
  build: (input: { agent: Agent; config: InitializedAgent }) => TContext;
}

/** What differs between the entry points. Each function is already bound to the run it serves. */
export interface AgentRunHost<TAdmitted, TTurn extends RunTurn = RunTurn, TContext = unknown>
  extends Pick<InitializeAgentParams, 'resolveWebSearchGrant' | 'resolveLinkedInstructions'> {
  /** The entry point's own checks and reads, which run beside the ones of the run's access. */
  admit: () => Promise<TAdmitted>;
  /** Settles what the main agent is set up from. Nothing has been loaded for an agent yet. */
  settle: (admitted: TAdmitted, access: RunAccess) => TTurn | Promise<TTurn>;
  /** Whether the caller's role may use skills comes from `resolveToolRoleGrants`. */
  skills: Omit<SkillAccessDeps<SkillIds[number]>, 'canUseSkills'>;
  resolveToolRoleGrants: () => Promise<ToolRoleGrants>;
  resolveMemoryAvailability: (capabilities: ReadonlySet<string>) => boolean | Promise<boolean>;
  loadTools: LoadTools;
  initializeAgent: (params: InitializeAgentParams) => Promise<InitializedAgent>;
  discoverConnectedAgents: (
    params: ConnectedAgentsParams,
    onAgentInitialized: OnAgentInitializedCallback,
  ) => Promise<DiscoverConnectedAgentsResult>;
  /** Each agent's tool context is built once it is set up, also for one no handoff reaches. */
  toolContexts: ToolContexts<TContext>;
}

/** What every further agent of the run is set up with. */
export type ConnectedAgentsParams = Omit<
  DiscoverConnectedAgentsParams,
  'req' | 'res' | 'resourceType' | 'getEndpointModels'
> & { signal: AbortSignal };

export interface PreparedAgentRun<TTurn extends RunTurn = RunTurn>
  extends Pick<
    DiscoverConnectedAgentsResult,
    'agentConfigs' | 'skippedAgentIds' | 'userMCPAuthMap'
  > {
  turn: TTurn;
  access: RunAccess;
  connected: ConnectedAgentsParams;
  primaryConfig: GraphSubagentHostConfig;
  /** Whether the main agent names agents to hand over to, also when its caller may use none. */
  hasHandoffs: boolean;
}

/** An agent's tool loader. It throws only what the run must stop for, and logs the rest. */
export function createToolLoader(
  signal: AbortSignal,
  load: (load: AgentToolLoad) => ReturnType<LoadTools>,
  describeError: (error: unknown) => unknown = (error) => error,
): LoadTools {
  return async function loadTools({
    tools,
    actions,
    model,
    agentId,
    provider,
    tool_options,
    secret_tools,
    tool_resources,
    repositoryInstructions,
    prefetchRepositoryInstructions,
    requestBody,
    codeExecutionContext,
    attachedEnvironmentOptOut,
    accessibleMcpServerNames,
  }) {
    const agent = {
      id: agentId,
      tools,
      actions,
      provider,
      model,
      tool_options,
      secret_tools,
      repositoryInstructions,
    };
    try {
      return await load({
        agent,
        prefetchRepositoryInstructions,
        signal,
        requestBody,
        tool_resources,
        codeExecutionContext,
        attachedEnvironmentOptOut,
        accessibleMcpServerNames,
      });
    } catch (error) {
      if (isFatalAgentInitializationError(error, { signal }) || isContentFilterError(error)) {
        throw error;
      }
      logger.error('Error loading tools for agent ' + agentId, describeError(error));
      return null;
    }
  };
}

/** Narrows the skills a user may see, or edit, to the ones an agent may use in this run. */
function scopeSkills(
  agent: Agent,
  ids: SkillIds,
  { skillsCapabilityEnabled, ephemeralSkillsToggle }: RunAccess,
): SkillIds {
  return resolveAgentScopedSkillIds({
    agent,
    accessibleSkillIds: ids,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
}

/** All servers of the person's plugins, or none: a list of chosen skills names no server. */
function scopeServers(
  agent: Agent,
  { pluginServers, skillsCapabilityEnabled, ephemeralSkillsToggle }: RunAccess,
): string[] {
  return resolveAgentScopedSkillIds({
    agent,
    accessibleSkillIds: pluginServers,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
}

function canAuthor(agent: Agent, access: RunAccess): boolean {
  const { skillCreateAllowed, skillsCapabilityEnabled, ephemeralSkillsToggle } = access;
  return canAuthorSkillFiles({
    agent,
    scopedEditableSkillIds: scopeSkills(agent, access.editableSkillIds, access),
    skillCreateAllowed,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
  });
}

/**
 * Prepares a run for every entry point: what its caller may use, its main agent, and the agents
 * that one can hand over to. What an entry point decides itself, such as who may call, comes in
 * through `host`. Neither a request nor a response is known here, and nothing is written to one.
 */
export async function prepareAgentRun<TAdmitted, TTurn extends RunTurn, TContext>(
  run: AgentRun,
  host: AgentRunHost<TAdmitted, TTurn, TContext>,
): Promise<PreparedAgentRun<TTurn>> {
  const { user, signal, appConfig, requestFiles, conversationId } = run;
  const agentsConfig = appConfig?.endpoints?.[EModelEndpoint.agents];
  const capabilities = new Set<string>(agentsConfig?.capabilities);
  const codeEnabled = capabilities.has(AgentCapabilities.execute_code);
  const fileSearchEnabled = capabilities.has(AgentCapabilities.file_search);
  const skillsCapabilityEnabled = capabilities.has(AgentCapabilities.skills);

  /** Read once, and not at all while everything it decides on here is off. */
  const roleGrants =
    codeEnabled || fileSearchEnabled || skillsCapabilityEnabled
      ? host.resolveToolRoleGrants()
      : null;
  /** Independent reads, so they run together. */
  const [memoryAvailable, skillAccess, admitted, toolRoleGrants] = await Promise.all([
    host.resolveMemoryAvailability(capabilities),
    loadSkillAccess(
      {
        enabled: skillsCapabilityEnabled,
        userId: user.id,
        role: user.role,
        idOnTheSource: user.idOnTheSource,
        appConfig,
      },
      { ...host.skills, canUseSkills: async () => (await roleGrants)?.skills === true },
    ),
    host.admit(),
    roleGrants,
  ]);

  const access: RunAccess = {
    ...skillAccess,
    memoryAvailable,
    /** `initializeAgent` rebuilds the code and workspace file tools from this flag after the tool
     *  loader has already dropped them for a denied role, so the grant travels with the flag. */
    codeEnvAvailable: codeEnabled && toolRoleGrants?.runCode === true,
    /** Read only when files of earlier turns are loaded again: `false` skips the ones of a tool
     *  that the loader is about to drop. */
    fileSearchAvailable: fileSearchEnabled && toolRoleGrants?.fileSearch === true,
    toolIntentsAvailable: capabilities.has(AgentCapabilities.tool_intents),
    visualsAvailable: run.drawsVisuals && capabilities.has(AgentCapabilities.visuals),
    customVisuals: run.customVisuals,
    backgroundToolsAvailable: capabilities.has(AgentCapabilities.run_in_background),
    statefulSessionsAvailable: capabilities.has(AgentCapabilities.stateful_code_sessions),
    skillsCapabilityEnabled,
    ephemeralSkillsToggle: run.skillsToggle === true,
  };
  const turn = await host.settle(admitted, access);
  const { agent, modelSpec, manualSkills, endpointOption, parentMessageId, requestBody } = turn;

  /** The same for the main agent and every further one. */
  const shared = {
    signal,
    requestFiles,
    namedFileIds: run.namedFileIds,
    requestBody,
    conversationId,
    parentMessageId,
    endpointOption,
    useChatProjectContext: true,
    loadTools: host.loadTools,
    allowedProviders: new Set<string>(agentsConfig?.allowedProviders),
    skillStates: access.skillStates,
    defaultActiveOnShare: access.defaultActiveOnShare,
    memoryAvailable: access.memoryAvailable,
    codeEnvAvailable: access.codeEnvAvailable,
    fileSearchAvailable: access.fileSearchAvailable,
    toolIntentsAvailable: access.toolIntentsAvailable,
    visualsAvailable: access.visualsAvailable,
    customVisuals: access.customVisuals,
    backgroundToolsAvailable: access.backgroundToolsAvailable,
    backgroundEndsWithRun: run.backgroundEndsWithRun,
    statefulSessionsAvailable: access.statefulSessionsAvailable,
    allowedStatefulCodeEnvironments: resolveAllowedStatefulCodeEnvironments(
      agentsConfig?.statefulCodeSessions?.allowedEnvironments,
    ),
    resolveWebSearchGrant: host.resolveWebSearchGrant,
    resolveLinkedInstructions: host.resolveLinkedInstructions,
    recordLinkedPromptUsage: !run.isResume,
  };
  const primaryConfig: GraphSubagentHostConfig = await host.initializeAgent({
    ...shared,
    agent,
    modelSpec,
    manualSkills,
    isInitialAgent: true,
    accessibleSkillIds: scopeSkills(agent, access.accessibleSkillIds, access),
    pluginServers: scopeServers(agent, access),
    skillAuthoringAvailable: canAuthor(agent, access),
  });
  const onAgent: OnAgentInitializedCallback = (agentId, agent, config) => {
    host.toolContexts.byAgentId.set(agentId, host.toolContexts.build({ agent, config }));
  };
  onAgent(primaryConfig.id, agent, primaryConfig);

  const connected: ConnectedAgentsParams = {
    ...shared,
    primaryConfig,
    agent_ids: run.agentChain ? primaryConfig.agent_ids : undefined,
    computeAccessibleSkillIds: (agent) => scopeSkills(agent, access.accessibleSkillIds, access),
    computePluginServers: (agent) => scopeServers(agent, access),
    computeSkillAuthoringAvailable: (agent) => canAuthor(agent, access),
  };
  const hasHandoffs = !!primaryConfig.edges?.length;
  const { edges, agentConfigs, skippedAgentIds, userMCPAuthMap } =
    await host.discoverConnectedAgents(connected, onAgent);
  primaryConfig.edges = edges;
  if (run.backgroundEndsWithRun && letFirstAgentCollect(primaryConfig, agentConfigs.values())) {
    onAgent(primaryConfig.id, agent, primaryConfig);
  }
  return {
    turn,
    access,
    connected,
    hasHandoffs,
    agentConfigs,
    primaryConfig,
    userMCPAuthMap,
    skippedAgentIds,
  };
}
