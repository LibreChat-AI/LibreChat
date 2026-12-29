import { logger } from '@librechat/data-schemas';
import {
  resolveSubagents,
  AgentCapabilities,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENT_GRAPH_NODES,
  MAX_SUBAGENT_RUN_CONFIGS,
} from 'librechat-data-provider';
import type {
  Agent,
  AgentSubagentGraph,
  AgentSubagentsConfig,
  CodeWorkspaceSelectionErrorReason,
} from 'librechat-data-provider';
import type { CodeEnvFile, SubagentResolveContext } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  SubagentCodeFlags,
  SubagentCodeRouting,
  SubagentCodeCallContext,
} from '~/code/targets';
import type { InitializeAgentParams, InitializedAgent } from '~/agents/initialize';
import type { CreateLazyAgentHistoryResolverParams } from '~/agents/lazyHistory';
import type { CodeCapabilityConfigLoader } from '~/code/capabilities';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { LazySubagentAgent } from '~/agents/run';
import type { RunAccess } from '~/agents/prepare';
import type { TurnSource } from '~/agents/scope';
import type { A2ABinding } from '~/agents/a2a';
import {
  createViewableSubagentLoader,
  createGraphMemberInitializer,
  createRoutedGraphMemberLoader,
  getLazySubagentConfigId,
  resolveSubagentCodeAvailability,
} from '~/agents/lazySubagents';
import {
  resolveAgentCodeFlags,
  withRequestCodeInputs,
  resolveAgentCodeExecution,
} from '~/code/agent';
import { resolveSubagentCodeWorkspaceInheritance } from '~/code/inheritance';
import { resolveCodeExecutionWorkspaceSelections } from '~/agents/execution';
import { copyToolApprovalAdmissionMetadata } from '~/agents/hitl/admission';
import { resolveCodeExecutionWorkspaceContext } from '~/code/capabilities';
import { createLazyAgentHistoryResolver } from '~/agents/lazyHistory';
import { isFatalAgentInitializationError } from '~/agents/errors';
import { createConcurrencyLimiter } from '~/utils/promise';
import { guardRoutableSubagent } from '~/code/targets';
import { requireOwnAccess } from '~/agents/ownAccess';
import { agentHasInlineMemoryTools } from '../memory';
import { canAuthorSkillFiles } from '~/agents/skills';
import { SdkAgentRuntimeError } from '~/agents/sdk';
import { usesOwnCode } from '~/channels/ownAccess';
import { detachOnAbort } from '~/utils/promises';
import { getProviderConfig } from '~/endpoints';
import { resolveA2AChild } from '~/agents/a2a';

/** A subagent call's context; a team member set up outside a call has only a signal. */
type SubagentCall = SubagentCodeCallContext & { signal: AbortSignal };

/** An agent whose children are listed: a loaded config or a child's description. */
type SubagentParent = { id: string; subagents?: AgentSubagentsConfig | null };

/** A child: an agent this run already loaded, or one that loads once the model calls it. */
type SubagentChild = GraphSubagentHostConfig | LazySubagentAgent;

type LoadedTeams = NonNullable<GraphSubagentHostConfig['subagentGraphConfigs']>;

interface SubagentSetup {
  agent: Agent;
  context: SubagentCall;
  children?: LazySubagentAgent[];
  codeFlags?: SubagentCodeFlags;
  codeWorkspaceUnavailable?: CodeWorkspaceSelectionErrorReason;
}

/** Where the entry points of a run differ in how they treat its subagents. */
export interface SubagentRules {
  /**
   * What counts towards the limit of agents. `loaded`: each child that can be read, a handoff
   * agent too, and a child's team over the limit fails the run. `named`: each agent named besides
   * the ones the run starts with, and a child's team over the limit is left out.
   */
  limit: 'loaded' | 'named';
  /**
   * Whether a child fails when a member of one of its teams is lost. Its members are then checked
   * and set up again for each call. Otherwise they are set up once for all calls, and the child
   * runs without a team that lost a member.
   */
  strict: boolean;
  /** Whether the members of the main agent's and its handoff agents' teams claim a machine. */
  placeOwnTeams: boolean;
  /** How many agents are listed, or set up for a team, at a time. */
  lookups: number;
}

/** A run whose main agent and handoff agents are set up. */
export interface SubagentRun<TContext>
  extends Pick<
    CreateLazyAgentHistoryResolverParams,
    'listSkillsByAccess' | 'listAlwaysApplySkills' | 'getAccessibleMcpServerNames'
  > {
  req: TurnSource;
  signal: AbortSignal;
  /** Cancelling the run cancels its subagents too, also one that is being set up for a call. */
  endsWithRun: boolean;
  rules: SubagentRules;
  access: RunAccess;
  appConfig?: AppConfig;
  capabilities: ReadonlySet<string>;
  requestBody?: InitializeAgentParams['requestBody'];
  conversationId?: string | null;
  /** The conversation as it was admitted, with the workspaces it was given. */
  conversation?: Parameters<typeof resolveCodeExecutionWorkspaceSelections>[0]['conversation'];
  allowedStatefulCodeEnvironments?: InitializeAgentParams['allowedStatefulCodeEnvironments'];
  /** The main agent first, then its handoff agents. */
  rootConfigs: GraphSubagentHostConfig[];
  /** Agents that the handoffs already failed to load. They are not tried again. */
  skippedAgentIds?: Iterable<string>;
  /** Gains the MCP sign-in of every agent that is set up. */
  userMCPAuthMap: Record<string, Record<string, string>>;
  agentToolContexts: Map<string, TContext>;
  routing: SubagentCodeRouting<TContext>;
}

/** What each entry point does itself for a subagent. */
export interface SubagentHost<TContext> {
  /** Reads a fresh copy of the saved agent, with its version. */
  loadAgent: (id: string) => Promise<Agent | null>;
  canView: (agent: Agent) => Promise<boolean>;
  getAppConfig?: CodeCapabilityConfigLoader;
  /** Checks the model of the agent and sets the agent up. */
  initializeAgent: (agent: Agent, signal: AbortSignal) => Promise<InitializedAgent>;
  buildAgentToolContext: (input: { agent: Agent; config: InitializedAgent }) => TContext;
  /**
   * Checks and completes an agent that a call loads. One that this refuses is not registered for
   * the tool calls of the run, and gives its machine back.
   */
  admitAgent?: (config: GraphSubagentHostConfig) => Promise<void>;
  /** The last step before an agent runs, once it is registered for the tool calls of the run. */
  prepareAgent?: (
    config: GraphSubagentHostConfig,
    call: { signal: AbortSignal; toolContext: TContext },
  ) => Promise<void>;
  /**
   * Puts the files of the agent's always-apply skills where its code runs, and gives them back.
   * Calls share an upload, so its signal is the run's, and absent when subagents outlive the run.
   */
  primeSkillFiles?: (
    config: GraphSubagentHostConfig,
    signal?: AbortSignal,
  ) => Promise<CodeEnvFile[]>;
  /** Facts of its own for a listed child. Throws when the child may not be listed. */
  describeAgent?: (agent: Agent) => { author?: Agent['author']; learningAclId?: Agent['_id'] };
  /** The error of a call whose child is not what was listed, or is no longer shared. */
  refuse: (agentId: string, reason: 'changed' | 'access') => Error;
  /** What may be logged of an error. */
  describeError?: (error: unknown) => unknown;
}

function isLate(child: SubagentChild): child is LazySubagentAgent {
  return 'configId' in child && Boolean(child.configId);
}

function isLoaded(child: SubagentChild): child is GraphSubagentHostConfig {
  return !isLate(child);
}

function isPresent<T>(value: T | null | undefined): value is T {
  return value != null;
}

function tooManyAgents(): Error {
  return new Error(
    `Subagent graph exceeds the maximum of ${MAX_SUBAGENT_GRAPH_NODES} unique agents.`,
  );
}

function logSkippedTeam(
  parentAgentId: string,
  graphType: string,
  expectedMemberCount: number,
  resolvedMemberCount: number,
): void {
  logger.warn('[setUpSubagents] Skipping incomplete graph subagent', {
    parentAgentId,
    graphType,
    expectedMemberCount,
    resolvedMemberCount,
  });
}

/**
 * Sets up the subagents of a run, for every entry point. A child is listed by its description
 * alone, after its VIEW check; its model, tools, MCP servers, files and skills load only when the
 * model calls it, which can be after this returns. The saved teams of the run's own agents load
 * now. Writes the subagent fields of `rootConfigs` and `req.codeWorkspaceInheritance`.
 */
export async function setUpSubagents<TContext>(
  run: SubagentRun<TContext>,
  host: SubagentHost<TContext>,
): Promise<void> {
  const {
    req,
    rules,
    signal,
    access,
    routing,
    appConfig,
    requestBody,
    rootConfigs,
    conversation,
    capabilities,
    conversationId,
    userMCPAuthMap,
    agentToolContexts,
  } = run;
  const { describeError = (error: unknown) => error } = host;
  const { memoryAvailable } = access;
  const agentsConfig = appConfig?.endpoints?.agents;
  const primaryAgentId = rootConfigs[0].id;
  const rootById = new Map(rootConfigs.map((config) => [config.id, config]));
  const skippedAgentIds = new Set(run.skippedAgentIds);

  const reserved = new Set<string>();
  /** Counts agents towards the limit, all of them or none. */
  const reserve = (ids: string[]): boolean => {
    const fresh = ids.filter((id) => !reserved.has(id));
    if (reserved.size + fresh.length > MAX_SUBAGENT_GRAPH_NODES) {
      logger.warn('[setUpSubagents] Subagent graph node limit exceeded', {
        agentId: fresh[0],
        primaryAgentId,
        loadedSubagentCount: reserved.size,
        stagedSubagentCount: fresh.length,
        maxSubagentGraphNodes: MAX_SUBAGENT_GRAPH_NODES,
      });
      return false;
    }
    for (const id of fresh) reserved.add(id);
    return true;
  };

  let listed = 0;
  const countListed = (agentId: string): void => {
    if (++listed <= MAX_SUBAGENT_RUN_CONFIGS) return;
    logger.warn('[setUpSubagents] Subagent run configuration limit exceeded', {
      agentId,
      expandedConfigCount: listed,
      maxSubagentRunConfigs: MAX_SUBAGENT_RUN_CONFIGS,
      rootAgentIds: [...rootById.keys()],
    });
    throw new Error(
      `Subagent run configuration exceeds the maximum of ${MAX_SUBAGENT_RUN_CONFIGS} expanded entries.`,
    );
  };

  /** A subagent whose runtime is refused is missing from the run, which can do without it. */
  const isFatal = (error: unknown, callSignal: AbortSignal): boolean =>
    !(error instanceof SdkAgentRuntimeError) &&
    isFatalAgentInitializationError(error, { signal: callSignal });
  /** Leaves an agent out of the run, unless its error has to stop the run. */
  const leaveOut = (agentId: string, error: unknown): null => {
    if (isFatal(error, signal)) throw error;
    logger.error(`[setUpSubagents] Error loading subagent ${agentId}:`, describeError(error));
    skippedAgentIds.add(agentId);
    return null;
  };

  const loadAgent = async (id: string, callSignal: AbortSignal): Promise<Agent | null> => {
    callSignal.throwIfAborted();
    return detachOnAbort(host.loadAgent(id), callSignal);
  };
  const canView = async (agent: Agent, callSignal: AbortSignal): Promise<boolean> => {
    callSignal.throwIfAborted();
    const allowed = await detachOnAbort(host.canView(agent), callSignal);
    if (!allowed) logger.warn(`[setUpSubagents] No VIEW access to subagent ${agent.id}, skipping`);
    return allowed;
  };
  const loadListed = createViewableSubagentLoader<Agent>({
    getAgent: (id) => loadAgent(id, signal),
    canView: (agent) => canView(agent, signal),
  });

  const history = createLazyAgentHistoryResolver({
    ...access,
    userId: req.user?.id,
    userRole: req.user?.role,
    maxCatalogSkills: agentsConfig?.skills?.maxCatalogSkills,
    listSkillsByAccess: run.listSkillsByAccess,
    listAlwaysApplySkills: run.listAlwaysApplySkills,
    getAccessibleMcpServerNames: run.getAccessibleMcpServerNames,
    configuredMcpServerNames: Object.keys(appConfig?.mcpConfig ?? {}),
    canAuthorSkillFiles: (child) =>
      canAuthorSkillFiles({
        ...child,
        skillCreateAllowed: access.skillCreateAllowed,
        skillsCapabilityEnabled: access.skillsCapabilityEnabled,
        ephemeralSkillsToggle: access.ephemeralSkillsToggle,
      }),
    deferredToolsAvailable: capabilities.has(AgentCapabilities.deferred_tools),
    programmaticToolsAvailable: capabilities.has(AgentCapabilities.programmatic_tools),
  });

  const getCodeParams = (agent: Agent) =>
    withRequestCodeInputs({
      req,
      agent,
      requestBody,
      conversationId,
      codeExecutionAvailable: access.codeEnvAvailable,
      statefulSessionsAvailable: access.statefulSessionsAvailable,
      allowedStatefulCodeEnvironments: run.allowedStatefulCodeEnvironments,
    });
  const getCodeFlags = (agent: Agent): SubagentCodeFlags => {
    const flags = resolveAgentCodeFlags(getCodeParams(agent));
    return {
      statefulCodeSessions: flags.statefulSessions,
      statefulCodeEnvironment: flags.statefulCodeEnvironment,
    };
  };
  const getIncludeReasoningHistory = (agent: Agent): boolean | undefined => {
    if (!agent.provider) return undefined;
    /** A removed custom endpoint can still be listed. Its model is checked once it is called. */
    try {
      return getProviderConfig({ provider: agent.provider, appConfig }).customEndpointConfig
        ?.customParams?.includeReasoningHistory;
    } catch {
      return undefined;
    }
  };

  /** What the model, and the checks before a run, need to know of a child that is not loaded. */
  const describe = async (agent: Agent) => {
    const own = host.describeAgent?.(agent);
    const params = getCodeParams(agent);
    const { codeEnvAvailable, statefulSessions, statefulCodeEnvironment } =
      resolveAgentCodeFlags(params);
    const subagentCodeFlags = { statefulCodeSessions: statefulSessions, statefulCodeEnvironment };
    const availability = await resolveSubagentCodeAvailability({
      agentId: agent.id,
      codeEnvAvailable,
      statefulCodeSessions: statefulSessions,
      resolveContext: async () => {
        if (!codeEnvAvailable) return undefined;
        const { context: baseContext } = resolveAgentCodeExecution(params);
        if (statefulSessions) {
          const selections = resolveCodeExecutionWorkspaceSelections({
            conversation,
            request: requestBody,
          });
          const sourceCheckout =
            baseContext.environmentType === 'attached' &&
            Array.isArray(selections) &&
            selections.some(
              (s) => s?.environmentId === baseContext.environmentId && s.checkout === 'source',
            );
          if (
            sourceCheckout ||
            usesOwnCode(
              {
                stateful_code_sessions: true,
                stateful_code_environment: statefulCodeEnvironment,
                code_environment_id: baseContext.environmentId,
              },
              { environments: params.environments },
            )
          ) {
            await requireOwnAccess();
          }
        }
        return resolveCodeExecutionWorkspaceContext({
          context: baseContext,
          requestedSelections: requestBody?.codeWorkspaces,
          persistedSelections: conversation?.codeWorkspaces,
          environments: params.environments,
          getAppConfig: host.getAppConfig,
        });
      },
    });
    const [past, { subagentHostArgs, codeExecutionChoices }] = await detachOnAbort(
      Promise.all([
        history.resolve({ agent, memoryAvailable, codeExecutionAvailable: codeEnvAvailable }),
        routing.describe(agent, subagentCodeFlags, signal),
      ]),
      signal,
    );
    return copyToolApprovalAdmissionMetadata(
      {
        ...own,
        id: agent.id,
        name: agent.name,
        description: agent.description,
        provider: agent.provider,
        model: agent.model,
        model_parameters: { model: agent.model_parameters?.model },
        recursion_limit: agent.recursion_limit,
        memory_scope: agent.memory_scope,
        memory_access: agent.memory_access,
        memoryToolsRegistered: memoryAvailable && agentHasInlineMemoryTools(agent),
        subagents: resolveSubagents(agent.subagents, [...capabilities]),
        configId: getLazySubagentConfigId(agent),
        ...availability,
        codeExecutionContext: availability.codeExecutionContext,
        statefulCodeEnvironment,
        codeSessionKey: availability.codeExecutionContext?.codeSessionKey,
        subagentHostArgs,
        codeExecutionChoices,
        subagentCodeFlags,
        includeReasoningHistory: getIncludeReasoningHistory(agent),
        ...past,
      },
      agent,
      {
        skillPrimes: past.alwaysApplySkillPrimes,
        rawMcpServerNames: past.historicalMcpServerNames,
        toolsAvailable: capabilities.has(AgentCapabilities.tools),
      },
    );
  };
  /** `a2a` is set for a child that runs remotely, which brings nothing of its own into the run. */
  type Local = Awaited<ReturnType<typeof describe>>;
  type Common =
    | 'id'
    | 'name'
    | 'description'
    | 'provider'
    | 'model'
    | 'recursion_limit'
    | 'configId';
  type Description = Pick<Local, Common> & Partial<Local> & { a2a?: A2ABinding };
  const describeRemote = (agent: Agent, a2a: A2ABinding): Description =>
    copyToolApprovalAdmissionMetadata(
      {
        ...host.describeAgent?.(agent),
        a2a,
        id: agent.id,
        name: agent.name,
        description: agent.description,
        provider: agent.provider,
        model: agent.model,
        recursion_limit: agent.recursion_limit,
        configId: getLazySubagentConfigId(agent),
      },
      { id: agent.id, tools: [] },
    );

  const limitListing = createConcurrencyLimiter(rules.lookups);
  const descriptions = new Map<string, Description>();
  const describing = new Map<string, Promise<Description | null>>();
  const readDescription = async (agentId: string): Promise<Description | null> => {
    signal.throwIfAborted();
    let agent: Agent | null;
    try {
      agent = await loadListed(agentId);
    } catch (error) {
      return leaveOut(agentId, error);
    }
    if (!agent) {
      skippedAgentIds.add(agentId);
      return null;
    }
    let a2a: A2ABinding | undefined;
    try {
      a2a = resolveA2AChild(agent, appConfig, req.user?.role);
    } catch (error) {
      return leaveOut(agentId, error);
    }
    try {
      const description = a2a ? describeRemote(agent, a2a) : await describe(agent);
      descriptions.set(agentId, description);
      return description;
    } catch (error) {
      if (rules.strict) throw error;
      return leaveOut(agentId, error);
    }
  };
  const loadDescription = (agentId: string): Promise<Description | null> => {
    if (skippedAgentIds.has(agentId)) return Promise.resolve(null);
    let pending = describing.get(agentId);
    if (!pending) {
      pending = limitListing(() => readDescription(agentId));
      describing.set(agentId, pending);
    }
    return pending;
  };

  /** The agent's skills reach it as instructions; the files they name have to be there too. */
  const addSkillFiles = async (
    config: GraphSubagentHostConfig,
    callSignal: AbortSignal,
  ): Promise<void> => {
    const files = await detachOnAbort(
      host.primeSkillFiles?.(config, run.endsWithRun ? signal : undefined),
      callSignal,
    );
    if (files?.length) config.primedCodeFiles = [...files, ...(config.primedCodeFiles ?? [])];
  };

  /** Sets up an agent that was read and checked, on the machine it claims. */
  const setUp = async ({
    agent,
    context,
    children = [],
    codeFlags = {},
    codeWorkspaceUnavailable,
  }: SubagentSetup): Promise<GraphSubagentHostConfig> => {
    const { signal: callSignal } = context;
    callSignal.throwIfAborted();
    const placement = await detachOnAbort(
      routing.place({
        agent,
        context,
        flags: codeFlags,
        unavailableReason: codeWorkspaceUnavailable,
      }),
      callSignal,
    );
    callSignal.throwIfAborted();
    const initialize = async (): Promise<GraphSubagentHostConfig> => {
      const initialized = await host.initializeAgent(placement.agent, callSignal);
      callSignal.throwIfAborted();
      await host.admitAgent?.(initialized);
      return initialized;
    };
    const config = await detachOnAbort(routing.settle(placement, initialize()), callSignal);
    callSignal.throwIfAborted();
    config.lazySubagentConfigs = children;
    Object.assign(userMCPAuthMap, config.userMCPAuthMap);
    const toolContext = host.buildAgentToolContext({ agent: placement.agent, config });
    routing.attach(agentToolContexts, {
      context,
      placement,
      toolContext,
      agentId: agent.id,
      codeExecutionContext: config.codeExecutionContext,
    });
    await detachOnAbort(
      host.prepareAgent?.(config, { signal: callSignal, toolContext }),
      callSignal,
    );
    await addSkillFiles(config, callSignal);
    callSignal.throwIfAborted();
    return config;
  };
  /** Sets up a member of the run's own teams, which keeps the route of its own configuration. */
  const setUpUnplaced = async (agent: Agent): Promise<GraphSubagentHostConfig> => {
    const config = await detachOnAbort(host.initializeAgent(agent, signal), signal);
    Object.assign(userMCPAuthMap, config.userMCPAuthMap);
    agentToolContexts.set(agent.id, host.buildAgentToolContext({ agent, config }));
    await addSkillFiles(config, signal);
    return config;
  };

  /** Reads an agent again for a call. It has to be the one that was listed. */
  const select = async (id: string, configId: string, callSignal: AbortSignal): Promise<Agent> => {
    const agent = await loadAgent(id, callSignal);
    if (!agent || getLazySubagentConfigId(agent) !== configId) throw host.refuse(id, 'changed');
    if (!(await canView(agent, callSignal))) throw host.refuse(id, 'access');
    return agent;
  };

  /** The agents of the run that are set up already, which a team uses as they are. */
  const loadedById = new Map(rootById);
  /** A call's agent joins them only once its route is kept. */
  const loadedByCall = new WeakMap<SubagentCall, GraphSubagentHostConfig>();
  const keepLoaded = (call: SubagentCall): void => {
    const config = loadedByCall.get(call);
    if (config && !loadedById.has(config.id)) loadedById.set(config.id, config);
  };

  /** A member that a call loads is held to what was listed for it. */
  const setUpMember = createGraphMemberInitializer<
    Agent,
    SubagentCodeFlags,
    SubagentCall,
    GraphSubagentHostConfig
  >({
    getPin: (id) => descriptions.get(id),
    getFlags: getCodeFlags,
    initialize: async ({ agentId, configId, ...input }) => {
      if (getLazySubagentConfigId(input.agent) !== configId) throw host.refuse(agentId, 'changed');
      /** The agents of a team share one graph, where only models of ours can take a turn. */
      if (input.agent.sdk_runtime) {
        throw new SdkAgentRuntimeError('sdk_runtime_composition_unsupported');
      }
      return rules.placeOwnTeams ? setUp(input) : setUpUnplaced(input.agent);
    },
  });
  const loadMember = async (
    id: string,
    pinned: boolean,
  ): Promise<GraphSubagentHostConfig | null> => {
    signal.throwIfAborted();
    if (skippedAgentIds.has(id)) return null;
    try {
      const agent = await (pinned ? loadAgent(id, signal) : loadListed(id));
      if (!agent || (pinned && !(await canView(agent, signal)))) {
        skippedAgentIds.add(id);
        return null;
      }
      const config = await setUpMember({ agent, memberId: id, context: { signal }, pinned });
      loadedById.set(id, config);
      return config;
    } catch (error) {
      return leaveOut(id, error);
    }
  };
  const loadingMembers = new Map<string, Promise<GraphSubagentHostConfig | null>>();
  const loadSharedMember = async (
    id: string,
    callSignal: AbortSignal,
    pinned: boolean,
  ): Promise<GraphSubagentHostConfig | null> => {
    callSignal.throwIfAborted();
    const loaded = loadedById.get(id);
    if (loaded) return loaded;
    let pending = loadingMembers.get(id);
    if (!pending) {
      const done = () => loadingMembers.delete(id);
      pending = loadMember(id, pinned);
      loadingMembers.set(id, pending);
      pending.then(done, done);
    }
    return detachOnAbort(pending, callSignal);
  };
  /** The members of a child that runs on a chosen machine follow it there. */
  const loadRoutedMember = createRoutedGraphMemberLoader<Agent, GraphSubagentHostConfig>({
    canView: (agent, _id, callSignal) => canView(agent, callSignal),
    getAgent: loadAgent,
    getShared: (id) => loadedById.get(id),
    isSkipped: (id) => skippedAgentIds.has(id),
    skip: (id) => skippedAgentIds.add(id),
    initialize: (input) => setUpMember({ ...input, pinned: true }),
    isFatal,
  });

  const limitMembers = createConcurrencyLimiter(rules.lookups);
  /** Loads the teams of an agent, for the run or for a call. An incomplete one is left out. */
  const loadTeams = async (
    config: GraphSubagentHostConfig,
    call?: SubagentCall,
  ): Promise<LoadedTeams> => {
    const callSignal = call?.signal ?? signal;
    const routedId = routing.routesChildren(call?.executionId) ? call?.executionId : undefined;
    const teams: LoadedTeams = [];
    const definitions = config.subagents?.enabled === true ? config.subagents.graphs : undefined;
    for (const definition of definitions ?? []) {
      const ids = [...new Set(definition.agent_ids ?? [])];
      if (!reserve(ids.filter((id) => !loadedById.has(id) && !skippedAgentIds.has(id)))) continue;
      const members = await Promise.all(
        ids.map((id) => {
          if (id === config.id) return config;
          return limitMembers(() =>
            routedId == null
              ? loadSharedMember(id, callSignal, call != null)
              : loadRoutedMember(id, routedId, callSignal),
          );
        }),
      );
      callSignal.throwIfAborted();
      const memberConfigs = members.filter(isPresent);
      if (memberConfigs.length === ids.length) teams.push({ definition, memberConfigs });
      else logSkippedTeam(config.id, definition.type, ids.length, memberConfigs.length);
    }
    return teams;
  };

  interface ListedTeam {
    definition: AgentSubagentGraph;
    members: Description[];
  }
  /** Checks and sets up every member of a child's teams for one call. */
  const loadStrictTeams = async (
    config: GraphSubagentHostConfig,
    listedTeams: ListedTeam[],
    { signal: callSignal, executionId }: SubagentCall,
  ): Promise<LoadedTeams> => {
    const teams: LoadedTeams = [];
    const checked = new Map([[config.id, config]]);
    for (const { definition, members } of listedTeams) {
      const memberConfigs: GraphSubagentHostConfig[] = [];
      for (const { id, configId, subagentCodeFlags, codeWorkspaceUnavailable } of members) {
        let member = checked.get(id);
        if (!member) {
          const agent = await select(id, configId, callSignal);
          member =
            loadedById.get(id) ??
            (await setUp({
              agent,
              codeWorkspaceUnavailable,
              codeFlags: subagentCodeFlags,
              context: {
                signal: callSignal,
                parentRunId: executionId,
                executionId: `${executionId}:graph:${id}`,
              },
            }));
          checked.set(id, member);
        }
        memberConfigs.push(member);
      }
      teams.push({ definition, memberConfigs });
    }
    return teams;
  };

  /** Reads the members of a child's teams, which the checks before the run need. */
  const listTeams = async (
    child: Description,
  ): Promise<{ teams: ListedTeam[]; members: Description[] }> => {
    const definitions = (child.subagents?.enabled && child.subagents.graphs) || [];
    if (!rules.strict) {
      const ids = [...new Set(definitions.flatMap(({ agent_ids }) => agent_ids ?? []))].filter(
        (id) => id !== child.id && !rootById.has(id),
      );
      if (!reserve(ids)) throw tooManyAgents();
      const members = await Promise.all(ids.map(loadDescription));
      return { teams: [], members: members.filter(isPresent).filter(({ a2a }) => !a2a) };
    }
    const teams: ListedTeam[] = [];
    for (const definition of definitions) {
      const ids = [...new Set(definition.agent_ids)];
      const found = reserve(ids.filter((id) => !rootById.has(id)))
        ? await Promise.all(ids.map(loadDescription))
        : [];
      const members = found.filter(isPresent).filter(({ a2a }) => !a2a);
      if (members.length === ids.length) teams.push({ definition, members });
      else logSkippedTeam(child.id, definition.type, ids.length, members.length);
    }
    return { teams, members: teams.flatMap((team) => team.members) };
  };

  const listChild = async (
    id: string,
    path: ReadonlySet<string>,
  ): Promise<LazySubagentAgent | null> => {
    const description = await loadDescription(id);
    if (!description) return null;
    countChild(id);
    if (description.a2a) {
      /** It has no tools, files, skills or machine to set up, only the checks of every call. */
      const resolve = async ({ signal: callSignal }: SubagentResolveContext) => ({
        ...(await select(id, description.configId, callSignal)),
        tools: undefined,
      });
      return copyToolApprovalAdmissionMetadata({ ...description, resolve }, description);
    }
    const nested = await listChildren(description, path);
    const lateChildren = nested.filter(isLate);
    const loadedChildren = nested.filter(isLoaded);
    const { teams, members } = await listTeams(description);
    const { subagentCodeFlags, codeWorkspaceUnavailable, ...child } = description;
    const load = async (call: SubagentResolveContext): Promise<GraphSubagentHostConfig> => {
      const context = run.endsWithRun
        ? { ...call, signal: AbortSignal.any([call.signal, signal]) }
        : call;
      const agent = await select(id, child.configId, context.signal);
      const config = await setUp({
        agent,
        context,
        children: lateChildren,
        codeFlags: subagentCodeFlags,
        codeWorkspaceUnavailable,
      });
      config.subagentAgentConfigs = loadedChildren;
      if (!rules.strict && !routing.isRouted(call.executionId)) loadedByCall.set(call, config);
      config.subagentGraphConfigs = rules.strict
        ? await loadStrictTeams(config, teams, context)
        : await loadTeams(config, context);
      return config;
    };
    return copyToolApprovalAdmissionMetadata(
      {
        ...child,
        lazySubagentConfigs: lateChildren,
        subagentAgentConfigs: loadedChildren,
        subagentGraphMemberMetadata: members,
        settle: <T>(call: SubagentResolveContext, resolveInputs: () => Promise<T>): Promise<T> =>
          routing.settleExecution(call, resolveInputs, { onCommit: () => keepLoaded(call) }),
        ...guardRoutableSubagent({
          description: child.description,
          codeWorkspaceUnavailable,
          subagentHostArgs: child.subagentHostArgs,
          resolve: load,
        }),
      },
      description,
    );
  };

  function countChild(id: string): void {
    if (rules.limit === 'loaded' && id !== primaryAgentId && !reserve([id])) throw tooManyAgents();
    countListed(id);
  }

  /** Lists the children of an agent, and theirs. `ancestors` are the agents that lead to it. */
  async function listChildren(
    parent: SubagentParent,
    ancestors: ReadonlySet<string> = new Set(),
  ): Promise<SubagentChild[]> {
    if (!parent.subagents?.enabled) return [];
    if (parent.subagents.allowSelf !== false) countListed(parent.id);
    const path = new Set([...ancestors, parent.id]);
    const ids = [...new Set(parent.subagents.agent_ids)].filter(
      (id) => id && !path.has(id) && !skippedAgentIds.has(id),
    );
    if (ids.length === 0) return [];
    if (ancestors.size >= MAX_SUBAGENT_DEPTH) {
      logger.warn('[setUpSubagents] Subagent graph depth limit exceeded', {
        agentId: parent.id,
        primaryAgentId,
        depth: ancestors.size,
        maxSubagentDepth: MAX_SUBAGENT_DEPTH,
      });
      throw new Error(
        `Subagent graph exceeds the maximum depth of ${MAX_SUBAGENT_DEPTH} at agent ${parent.id}.`,
      );
    }
    if (rules.limit === 'named' && !reserve(ids.filter((id) => !rootById.has(id)))) {
      throw tooManyAgents();
    }
    const children = await Promise.all(
      ids.map(async (id): Promise<SubagentChild | null> => {
        const root = rootById.get(id);
        if (!root) return listChild(id, path);
        countChild(id);
        /** Its own children are listed on their own. Here only the limits of this path count. */
        await listChildren(root, path);
        return root;
      }),
    );
    return children.filter(isPresent);
  }

  const sessions = agentsConfig?.statefulCodeSessions;
  req.codeWorkspaceInheritance = await resolveSubagentCodeWorkspaceInheritance({
    selections: resolveCodeExecutionWorkspaceSelections({ conversation, request: requestBody }),
    roots: rootConfigs,
    capabilities: [...capabilities],
    loadSubagent: (id) => limitListing(() => loadListed(id)),
    environments: sessions?.environments,
    allowEnvironmentSelection: sessions?.allowEnvironmentSelection,
    codeExecutionAvailable: access.codeEnvAvailable && access.statefulSessionsAvailable,
  });
  signal.throwIfAborted();
  await Promise.all(
    rootConfigs.map(async (config) => {
      const children = await listChildren(config);
      config.lazySubagentConfigs = children.filter(isLate);
      config.subagentAgentConfigs = children.filter(isLoaded);
    }),
  );
  for (const config of rootConfigs) config.subagentGraphConfigs = await loadTeams(config);
}
