import { logger } from '@librechat/data-schemas';
import {
  ResourceType,
  EModelEndpoint,
  PermissionBits,
  isAgentsEndpoint,
  AgentCapabilities,
  isEphemeralAgentId,
  resolveSpecUserToggle,
  resolveSpecSkillsEnabled,
  resolveAllowedStatefulCodeEnvironments,
} from 'librechat-data-provider';
import type { Agent, TModelSpec, TEndpointOption } from 'librechat-data-provider';
import type { AppConfig, ConversationMethods } from '@librechat/data-schemas';
import type {
  GraphSubagentHostConfig,
  OnAgentInitializedCallback,
  DiscoverConnectedAgentsParams,
  DiscoverConnectedAgentsResult,
} from '~/agents/discovery';
import type {
  PrimeInvokedSkillsResult,
  PrimeInvokedSkillsForProfilesDeps,
} from '~/agents/skillFiles';
import type { ChatTools, ChatToolsRun, ChatToolsDeps, ChatToolContext } from './tools';
import type { InitializedAgent, InitializeAgentParams } from '~/agents/initialize';
import type { ProjectGrantDeps, ProjectsAccessDeps } from '~/projects/access';
import type { ResolveChatProjectContextDeps } from '~/projects/context';
import type { ResolveModelSpecSkillIdsParams } from '~/agents/skills';
import type { ExecutionContext } from '~/agents/authority/context';
import type { LoadSkillStatesParams } from '~/skills/skillStates';
import type { ToolRoleGrants } from '~/tools/rolePermissions';
import type { SubagentDeps, SubagentRun } from './subagents';
import type { getCustomEndpointConfig } from '~/app/config';
import type { SubagentCodeRouting } from '~/code/targets';
import type { MCPStrictDeps } from '~/agents/remote/mcp';
import type { TokenConfigStore } from '~/agents/usage';
import type { TurnScope } from '~/agents/scope';
import type { RequestBody } from '~/types/http';
import {
  extractManualSkills,
  canAuthorSkillFiles,
  resolveModelSpecSkillIds,
  resolveAgentScopedSkillIds,
} from '~/agents/skills';
import { AgentNotFoundError, isFatalAgentInitializationError } from '~/agents/errors';
import { scheduleWorkspaceAdmission } from '~/schedules/authorization/subject';
import { backgroundCompletionWakeupsEnabled } from '~/agents/subagentDelivery';
import { collectCodeExecutionProfileRoutes } from '~/agents/codeFilesSession';
import { buildAgentContextAttachmentsByAgentId } from '~/agents/attachments';
import { projectsAccessFor, requestProjectReader } from '~/projects/access';
import { checkMCPLoad, resolveEventMCPStrict } from '~/agents/remote/mcp';
import { resolveAdmittedCodeEnvironmentDecision } from '~/code/decision';
import { resolveInitializationProjectContext } from '~/projects/turn';
import { isRunFileSharingRequested } from '~/agents/files/session';
import { isContentFilterError } from '~/middleware/contentFilter';
import { createAgentTokenConfigResolver } from '~/agents/usage';
import { resolveRunConversation } from '~/agents/conversation';
import { grantExecution } from '~/agents/authority/execution';
import { mergeDeploymentSkillIds } from '~/skills/deployment';
import { admitResolvedAgent } from '~/conversations/handoff';
import { createSubagentCodeRouting } from '~/code/targets';
import { loadSkillStates } from '~/skills/skillStates';
import { getMCPRequestContext } from '~/mcp/request';
import { findModelSpecByName } from '~/modelSpecs';
import { resolveSender } from '~/agents/sender';
import { prepareSubagents } from './subagents';
import { updateChatTurnState } from './state';
import { createChatTools } from './tools';

type LoadTools = NonNullable<InitializeAgentParams['loadTools']>;
type LoadToolsInput = Parameters<LoadTools>[0];
type SkillIds = NonNullable<InitializeAgentParams['accessibleSkillIds']>;
type MCPAuthMap = Record<string, Record<string, string>>;
type BoundRunFiles = Awaited<ReturnType<ChatTools<ChatAgentContext>['bindRunFiles']>>;

/** What setup keeps per agent: its tool context, and what its usage is priced with. */
export interface ChatAgentContext extends ChatToolContext {
  endpoint?: string;
  endpointTokenConfig?: InitializedAgent['endpointTokenConfig'];
}

/** The agent and the options the route resolved for the turn. Setup takes `agent` out. */
export type ChatEndpointOption = Partial<TEndpointOption> & {
  model_parameters: { model?: string | null; modelLabel?: string | null };
};

/** A web chat run's values, as `initialize.js` reads them from the request and the job. */
export interface ChatRun
  extends Pick<ChatToolsRun<ChatAgentContext>, 'signal' | 'foregroundRunId' | 'turnUsage'> {
  scope: TurnScope;
  streamId: string;
  runContext?: ExecutionContext;
  endpointOption: ChatEndpointOption;
  /** The deployment's model specs, which its loaded config holds validated. */
  modelSpecs?: TModelSpec[];
  /** The turn's body, or the copy its caller made. Setup adds the code environment to a copy. */
  requestBody?: RequestBody;
  requestFiles: NonNullable<InitializeAgentParams['requestFiles']>;
  /** The conversation's skills badge, as the user left it. */
  skillsToggle?: boolean;
  /** The turn is already in flight, so linked prompts are not counted again. */
  isResume?: boolean;
  /** Binds the resolved agent to a handed-off turn before anything is loaded for it. */
  admitAgent?: (agentId: string) => Promise<void>;
}

/** One agent's tool load, without the run's own values, which `initialize.js` adds. */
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
    'tools' | 'model' | 'provider' | 'tool_options' | 'repositoryInstructions'
  > & { id: string };
}

/** What the added pane's agent is set up from (`addedConvo.js`). */
export type AddedAgentRun = Pick<
  SubagentRun<ChatAgentContext>,
  | 'signal'
  | 'skillStates'
  | 'requestFiles'
  | 'agentConfigs'
  | 'conversationId'
  | 'memoryAvailable'
  | 'parentMessageId'
  | 'allowedProviders'
  | 'editableSkillIds'
  | 'codeEnvAvailable'
  | 'skillCreateAllowed'
  | 'accessibleSkillIds'
  | 'fileSearchAvailable'
  | 'toolIntentsAvailable'
  | 'defaultActiveOnShare'
  | 'ephemeralSkillsToggle'
  | 'skillsCapabilityEnabled'
  | 'recordLinkedPromptUsage'
  | 'backgroundToolsAvailable'
  | 'resolveLinkedInstructions'
  | 'statefulSessionsAvailable'
> & {
  turnUsage?: ChatRun['turnUsage'];
  loadTools: LoadTools;
  primaryAgent: Agent;
  primaryAgentId: string;
  userMCPAuthMap?: MCPAuthMap;
  endpointOption: ChatEndpointOption;
  requestBody?: RequestBody;
};

/** The database methods setup calls itself. */
export type ChatRunMethods = Pick<
  ConversationMethods,
  'readScheduleRetryCodeEnvironmentDecision' | 'readAdmittedConvoCodeEnvironmentDecision'
> &
  Pick<ResolveChatProjectContextDeps, 'getConvo' | 'getProjectFiles'> &
  Pick<LoadSkillStatesParams, 'getUserById'> &
  ProjectsAccessDeps &
  ProjectGrantDeps &
  MCPStrictDeps;

type CreateRunFiles = ChatToolsDeps<ChatAgentContext>['createRunFiles'];

/**
 * What `api/` binds. A function that still needs the Express request is bound to it there, so
 * setup itself only knows the run's scope.
 */
export interface ChatRunDeps {
  db: ChatRunMethods;
  /** The tool wiring's own dependencies. The run's files are also told the turn's files. */
  tools: Omit<ChatToolsDeps<ChatAgentContext>, 'createRunFiles'> & {
    createRunFiles: (
      input: Parameters<CreateRunFiles>[0] & Pick<ChatRun, 'requestFiles'>,
    ) => ReturnType<CreateRunFiles>;
  };
  /** The subagent wiring's dependencies, without the ones setup passes on. */
  subagents: Omit<
    SubagentDeps<ChatAgentContext>,
    'loadTools' | 'initializeAgent' | 'validateAgentModel'
  >;
  skills: Pick<SubagentRun<ChatAgentContext>, 'listSkillsByAccess' | 'listAlwaysApplySkills'> & {
    getSkillByName: ResolveModelSpecSkillIdsParams['getSkillByName'];
    canCreate: () => Promise<boolean>;
    findAccessible: (params: {
      userId: string;
      role?: string;
      resourceType: ResourceType;
      requiredPermissions: PermissionBits;
    }) => Promise<SkillIds>;
    /** Uploads the files of skills the history used, once per code environment of the run. */
    prime: (
      input: Pick<
        PrimeInvokedSkillsForProfilesDeps,
        | 'signal'
        | 'payload'
        | 'skillNames'
        | 'accessibleSkillIds'
        | 'skillAuthoringAvailable'
        | 'executionProfiles'
      >,
    ) => Promise<PrimeInvokedSkillsResult>;
  };
  resolveToolRoleGrants: () => Promise<ToolRoleGrants>;
  resolveMemoryAvailability: (capabilities: ReadonlySet<string>) => boolean | Promise<boolean>;
  resolveLinkedInstructions: InitializeAgentParams['resolveLinkedInstructions'];
  initializeAgent: SubagentDeps<ChatAgentContext>['initializeAgent'];
  validateAgentModel: SubagentDeps<ChatAgentContext>['validateAgentModel'];
  loadAgentTools: (load: AgentToolLoad) => ReturnType<LoadTools>;
  discoverConnectedAgents: (
    params: Omit<DiscoverConnectedAgentsParams, 'req' | 'res' | 'getEndpointModels'>,
    onAgentInitialized: OnAgentInitializedCallback,
  ) => Promise<DiscoverConnectedAgentsResult>;
  processAddedConvo: (run: AddedAgentRun) => Promise<{ userMCPAuthMap?: MCPAuthMap }>;
  getCustomEndpointConfig: typeof getCustomEndpointConfig;
  getTokenConfigStore: () => TokenConfigStore | undefined;
}

/** A run that is ready for its handlers and its client. */
export interface PreparedChatRun
  extends BoundRunFiles,
    Pick<
      ChatTools<ChatAgentContext>,
      | 'toolEndCallback'
      | 'toolExecuteOptions'
      | 'resolveMcpServerName'
      | 'invokedSkillIdentities'
      | 'endpointTokenConfigByAgentId'
    >,
    Pick<Awaited<ReturnType<typeof createAgentTokenConfigResolver>>, 'resolveEndpointTokenConfig'>,
    Awaited<ReturnType<typeof prepareSubagents>> {
  sender: string;
  conversationId?: string;
  /** The turn's body with the settled code environment. */
  requestBody: RequestBody;
  primaryAgent: Agent;
  primaryConfig: GraphSubagentHostConfig;
  agentConfigs: Map<string, GraphSubagentHostConfig>;
  userMCPAuthMap: MCPAuthMap;
  agentContextAttachmentsByAgentId: Map<
    string,
    NonNullable<InitializedAgent['agentContextAttachments']>
  >;
  /** Absent when the deployment has skills off. */
  primeInvokedSkills?: (
    payload: PrimeInvokedSkillsForProfilesDeps['payload'],
    skillNames?: PrimeInvokedSkillsForProfilesDeps['skillNames'],
  ) => Promise<PrimeInvokedSkillsResult>;
}

/** An agent's tool loader. It throws only what the run must stop for, and logs the rest. */
function createToolLoader(
  signal: AbortSignal,
  loadAgentTools: ChatRunDeps['loadAgentTools'],
): LoadTools {
  return async function loadTools({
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
  }) {
    const agent = { id: agentId, tools, provider, model, tool_options, repositoryInstructions };
    try {
      return await loadAgentTools({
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
      logger.error('Error loading tools for agent ' + agentId, error);
      return null;
    }
  };
}

/** The label the deployment shows for an endpoint's models, built-in or custom. */
function readModelLabel(
  endpoint: string,
  appConfig: AppConfig,
  getCustomConfig: ChatRunDeps['getCustomEndpointConfig'],
): string | undefined {
  const configs = new Map<string, unknown>(Object.entries(appConfig.endpoints ?? {}));
  let config = configs.get(endpoint);
  if (!isAgentsEndpoint(endpoint) && !config) {
    try {
      config = getCustomConfig({ endpoint, appConfig });
    } catch (err) {
      logger.error('[prepareChatRun] Error getting custom endpoint config', err);
    }
  }
  if (config == null || typeof config !== 'object' || !('modelDisplayLabel' in config)) {
    return undefined;
  }
  return typeof config.modelDisplayLabel === 'string' ? config.modelDisplayLabel : undefined;
}

/**
 * Sets up a web chat run: who may use what, where its code executes, its agents with their
 * tools, its subagents, and its files. All of it happens before the first model call, and none
 * of it writes to a response. `initialize.js` then makes the run's handlers and its client.
 *
 * Writes to the scope what later code of the same request reads there: the conversation, the
 * project context, and the settled code environment, the last one in `scope.body` as well.
 */
export async function prepareChatRun(run: ChatRun, deps: ChatRunDeps): Promise<PreparedChatRun> {
  const {
    scope,
    signal,
    streamId,
    isResume,
    runContext,
    admitAgent,
    modelSpecs,
    skillsToggle,
    requestFiles,
    endpointOption,
    foregroundRunId,
  } = run;
  const { db, skills } = deps;
  const { user, config: appConfig } = scope;
  const agentsConfig = appConfig.endpoints?.[EModelEndpoint.agents];
  const completionWakeupsEnabled = backgroundCompletionWakeupsEnabled(agentsConfig);
  /** The normal controller resolves this once for timestamp anchoring. Reuse
   * that trusted document for child-thread execution policy; resume and direct
   * callers fall back to the same owner-scoped lookup. */
  let runtimeRequestBody = run.requestBody ?? scope.body;
  const conversationId = runtimeRequestBody.conversationId;
  const requestConversationPromise = resolveRunConversation({
    request: scope,
    conversationId,
    loadConversation: (conversationId) => db.getConvo(user.id, conversationId),
  });

  /** Query accessible skill IDs once per run (shared across all agents).
   *  Skills activate under strict opt-in semantics — see
   *  `resolveAgentScopedSkillIds` for the per-agent activation predicate:
   *    - Ephemeral agent → model-spec `skills` config first, otherwise the
   *      per-conversation skills badge toggle (full catalog).
   *    - Persisted agent → `agent.skills_enabled === true`. Optional
   *      `agent.skills` allowlist narrows the catalog; empty/undefined
   *      allowlist with the toggle on = full accessible catalog. */
  const enabledCapabilities = new Set<string>(agentsConfig?.capabilities);
  const skillsCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.skills);
  const codeCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.execute_code);
  const fileSearchCapabilityEnabled = enabledCapabilities.has(AgentCapabilities.file_search);
  /** Started here but joined into the startup `Promise.all` below rather than
   *  awaited inline: neither flag is read until agent construction, so the role
   *  lookup overlaps the memory, skill and conversation queries instead of
   *  delaying them. Skipped entirely when the deployment has both capabilities
   *  off, since both flags are false either way. One lookup answers both. */
  const toolRoleGrantsPromise =
    codeCapabilityEnabled || fileSearchCapabilityEnabled ? deps.resolveToolRoleGrants() : null;
  const backgroundToolsAvailable = enabledCapabilities.has(AgentCapabilities.run_in_background);
  const toolIntentsAvailable = enabledCapabilities.has(AgentCapabilities.tool_intents);
  /** Resolves any agent's `instructionsPrompt` link this run encounters — primary,
   *  handoff, subagent, or added-conversation agent. A resumed turn records no
   *  usage at all, including for a lazy subagent spawned for the first time
   *  during that resumed turn: only a fresh turn records usage. */
  const { resolveLinkedInstructions } = deps;
  const recordLinkedPromptUsage = !isResume;
  const deferredToolsAvailable = enabledCapabilities.has(AgentCapabilities.deferred_tools);
  const programmaticToolsAvailable = enabledCapabilities.has(AgentCapabilities.programmatic_tools);
  const statefulSessionsAvailable = enabledCapabilities.has(
    AgentCapabilities.stateful_code_sessions,
  );
  const allowedStatefulCodeEnvironments = resolveAllowedStatefulCodeEnvironments(
    agentsConfig?.statefulCodeSessions?.allowedEnvironments,
  );
  const ephemeralSkillsToggle = skillsToggle === true;

  if (!endpointOption.agent) {
    throw new Error('No agent promise provided');
  }

  /** Run-level gate for inline memory tools: the `memory` capability must be
   *  enabled, memory must be configured, and the user must not have opted out.
   *  Requires the memory WRITE permissions (CREATE + UPDATE) — both inline tools
   *  mutate memory — so the tools aren't registered (and shown to the model) for
   *  read-only-memory roles that the runtime loader would then refuse to build.
   *  Agents (or the ephemeral memory badge) opt in per-agent via the `memory`
   *  marker on `tools`. */
  const memoryAvailablePromise = deps.resolveMemoryAvailability(enabledCapabilities);

  const accessibleSkillIdsPromise: Promise<SkillIds> = skillsCapabilityEnabled
    ? skills
        .findAccessible({
          userId: user.id,
          role: user.role,
          resourceType: ResourceType.SKILL,
          requiredPermissions: PermissionBits.VIEW,
        })
        .then(mergeDeploymentSkillIds)
    : Promise.resolve([]);
  const editableSkillIdsPromise: Promise<SkillIds> = skillsCapabilityEnabled
    ? skills.findAccessible({
        userId: user.id,
        role: user.role,
        resourceType: ResourceType.SKILL,
        requiredPermissions: PermissionBits.EDIT,
      })
    : Promise.resolve([]);
  const skillCreateAllowedPromise = skillsCapabilityEnabled
    ? skills.canCreate()
    : Promise.resolve(false);
  const skillStatesPromise = accessibleSkillIdsPromise.then((accessibleSkillIds) =>
    loadSkillStates({
      userId: user.id,
      appConfig,
      getUserById: db.getUserById,
      accessibleSkillIds,
    }),
  );
  const validatedPrimaryAgentPromise = Promise.resolve(endpointOption.agent).then(
    async (primaryAgent) => {
      if (!primaryAgent) {
        throw new AgentNotFoundError();
      }
      await admitResolvedAgent(primaryAgent, admitAgent);

      const validationResult = await deps.validateAgentModel(primaryAgent);
      if (!validationResult.isValid) {
        throw new Error(validationResult.error?.message);
      }

      return primaryAgent;
    },
  );

  /** Per-call subagent machine routing; set once the request's code inputs are known. */
  const routing: { current?: SubagentCodeRouting<ChatAgentContext> } = {};
  const {
    agentToolContexts,
    toolEndCallback,
    resolveMcpServerName,
    endpointTokenConfigByAgentId,
    invokedSkillIdentities,
    toolExecuteOptions,
    primeAttachments,
    bindRunFiles,
  } = createChatTools<ChatAgentContext>(
    {
      req: scope,
      turnUsage: run.turnUsage,
      signal,
      streamId,
      conversationId,
      appConfig,
      runContext,
      foregroundRunId,
      ordinaryToolCancellation: agentsConfig?.backgroundTasks?.ordinaryToolCancellation === true,
      backgroundCompletionResultMaxChars: agentsConfig?.backgroundTasks?.completionResultMaxChars,
      completionWakeupsEnabled,
      requestBody: () => runtimeRequestBody,
      primaryConfig: () => primaryConfig,
      codeRouting: () => routing.current,
    },
    {
      ...deps.tools,
      createRunFiles: (input) => deps.tools.createRunFiles({ ...input, requestFiles }),
    },
  );

  const chatProjectContextPromise = resolveInitializationProjectContext(
    {
      req: scope,
      endpointOption,
      conversationId,
      conversationPromise: requestConversationPromise,
    },
    {
      getConvo: db.getConvo,
      getChatProject: requestProjectReader(scope, db),
      getProjectFiles: db.getProjectFiles,
      canUseProjects: projectsAccessFor(user, db),
      projectsConfig: appConfig.projects,
    },
  );

  const [
    memoryAvailable,
    accessibleSkillIds,
    editableSkillIds,
    skillCreateAllowed,
    { skillStates, defaultActiveOnShare },
    primaryAgent,
    requestConversation,
    chatProjectContext,
    toolRoleGrants,
  ] = await Promise.all([
    memoryAvailablePromise,
    accessibleSkillIdsPromise,
    editableSkillIdsPromise,
    skillCreateAllowedPromise,
    skillStatesPromise,
    validatedPrimaryAgentPromise,
    requestConversationPromise,
    chatProjectContextPromise,
    toolRoleGrantsPromise,
  ]);
  /** Preserve the owner-scoped fallback for loaders that share this request. */
  scope.resolvedConversation = requestConversation;
  scope.chatProjectContext = chatProjectContext;
  scope.chatProjectContextEnabled = true;
  /** The deployment switch AND the role grant. `initializeAgent` rebuilds
   *  `bash_tool`, `read_file` and the workspace file tools from this flag after
   *  the tool loader has already dropped `execute_code` for a denied role, and
   *  forwards the code-environment context to their handlers — so the grant has
   *  to travel with the flag, not just with the tool list. */
  const codeEnvAvailable = codeCapabilityEnabled && toolRoleGrants?.runCode === true;
  const authority = grantExecution(getMCPRequestContext(scope));
  const { decision: codeEnvironmentDecision, conversation: admittedConversation } =
    await resolveAdmittedCodeEnvironmentDecision({
      appConfig,
      conversation: requestConversation,
      conversationId: conversationId ?? '',
      requestedMode: runtimeRequestBody.codeEnvironmentMode,
      requestedSelections: runtimeRequestBody.codeWorkspaces,
      defaultSelections: authority?.codeWorkspaces,
      schedule: scheduleWorkspaceAdmission(scope, authority, {
        userId: user.id,
        getAppConfig: deps.subagents.getAppConfig,
        codeExecutionAvailable: codeEnvAvailable,
        statefulSessionsAvailable,
        readRetryDecision: (id) =>
          db.readScheduleRetryCodeEnvironmentDecision({
            user: user.id,
            tenantId: user.tenantId ?? null,
            conversationId: id,
          }),
      }),
      readDecision: (id) => db.readAdmittedConvoCodeEnvironmentDecision(user.id, id),
    });
  scope.resolvedConversation = admittedConversation;
  /** Trusted, normalized pair used by every persistence path, including init failures. */
  updateChatTurnState(scope, { codeEnvironment: codeEnvironmentDecision });
  runtimeRequestBody = {
    ...runtimeRequestBody,
    codeEnvironmentMode: codeEnvironmentDecision.mode,
    codeWorkspaces: codeEnvironmentDecision.codeWorkspaces,
  };
  scope.body.codeEnvironmentMode = codeEnvironmentDecision.mode;
  if (codeEnvironmentDecision.codeWorkspaces == null) {
    delete scope.body.codeWorkspaces;
  } else {
    scope.body.codeWorkspaces = codeEnvironmentDecision.codeWorkspaces;
  }
  delete endpointOption.agent;

  /** The same pairing for the other gated tool. Read only by the resend-file
   *  priming inside `initializeAgent`: `false` skips re-hydrating prior-turn
   *  `file_search` files, whose usage counters would otherwise be bumped and
   *  whose resources primed for a tool the loader is about to drop. */
  const fileSearchAvailable = fileSearchCapabilityEnabled && toolRoleGrants?.fileSearch === true;

  const agentConfigs = new Map<string, GraphSubagentHostConfig>();
  const allowedProviders = new Set<string>(agentsConfig?.allowedProviders);

  // A key's event run is refused, rather than run without, an MCP server that does not load
  // when its key or the deployment says so.
  await resolveEventMCPStrict(scope, appConfig, db, runContext);
  const loadTools = createToolLoader(signal, deps.loadAgentTools);
  /** Where the files of the thread are looked up from. A resumed turn starts at its own reply,
   *  which was saved at the pause with the files the turn had made by then. */
  const parentMessageId = (isResume && foregroundRunId) || scope.body.parentMessageId;
  /**
   * Skill names the user invoked via the `$` popover for this turn. Only flows
   * to the primary agent — handoff agents are follow-up turns that don't see
   * the user's per-submission `$` selections. `extractManualSkills` also
   * drops non-string / empty elements so a crafted payload can't reach the
   * `getSkillByName` DB query with nonsense values.
   */
  const manualSkills = extractManualSkills(scope.body);

  const selectedModelSpec = findModelSpecByName({ list: modelSpecs }, endpointOption.spec) ?? null;

  if (
    isEphemeralAgentId(primaryAgent.id) &&
    selectedModelSpec &&
    Object.prototype.hasOwnProperty.call(selectedModelSpec, 'skills')
  ) {
    /** The spec's `skills` config is the default the badge is seeded from; the
     *  request's explicit toggle decides (`skills: false` stays a hard opt-out). */
    const specSkillsEnabled = resolveSpecSkillsEnabled(
      resolveSpecUserToggle(skillsToggle, selectedModelSpec, 'skills'),
      selectedModelSpec.skills,
    );
    if (!specSkillsEnabled) {
      primaryAgent.skills_enabled = false;
      primaryAgent.skills = [];
    } else if (Array.isArray(selectedModelSpec.skills)) {
      const resolvedSkillIds = await resolveModelSpecSkillIds({
        names: selectedModelSpec.skills,
        accessibleSkillIds,
        getSkillByName: skills.getSkillByName,
        appConfig,
      });
      primaryAgent.skills_enabled = true;
      primaryAgent.skills = resolvedSkillIds.map((id) => id.toString());
    } else {
      primaryAgent.skills_enabled = true;
      delete primaryAgent.skills;
    }
  }
  /** Narrows the skills a user may see, or edit, to the ones an agent may use in this run. */
  const scopeSkills = (agent: Agent, ids: SkillIds) =>
    resolveAgentScopedSkillIds({
      agent,
      accessibleSkillIds: ids,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });
  const canAuthor = (agent: Agent) =>
    canAuthorSkillFiles({
      agent,
      scopedEditableSkillIds: scopeSkills(agent, editableSkillIds),
      skillCreateAllowed,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });
  const primaryConfig: GraphSubagentHostConfig = await deps.initializeAgent({
    useChatProjectContext: true,
    loadTools,
    requestFiles,
    conversationId,
    parentMessageId,
    requestBody: runtimeRequestBody,
    agent: primaryAgent,
    endpointOption,
    modelSpec: selectedModelSpec,
    allowedProviders,
    isInitialAgent: true,
    accessibleSkillIds: scopeSkills(primaryAgent, accessibleSkillIds),
    skillAuthoringAvailable: canAuthor(primaryAgent),
    codeEnvAvailable,
    fileSearchAvailable,
    resolveLinkedInstructions,
    recordLinkedPromptUsage,
    backgroundToolsAvailable,
    toolIntentsAvailable,
    statefulSessionsAvailable,
    allowedStatefulCodeEnvironments,
    memoryAvailable,
    skillStates,
    defaultActiveOnShare,
    manualSkills,
    signal,
  });

  logger.debug(
    `[initializeClient] Storing tool context for ${primaryConfig.id}: ${primaryConfig.toolDefinitions?.length ?? 0} tools, registry size: ${primaryConfig.toolRegistry?.size ?? '0'}`,
  );
  const { buildAgentToolContext, getAppConfig } = deps.subagents;
  agentToolContexts.set(
    primaryConfig.id,
    buildAgentToolContext({ agent: primaryAgent, config: primaryConfig }),
  );

  const {
    agentConfigs: discoveredConfigs,
    edges: discoveredEdges,
    userMCPAuthMap: discoveredMCPAuthMap,
    skippedAgentIds: discoveredSkippedIds,
  } = await deps.discoverConnectedAgents(
    {
      signal,
      primaryConfig,
      agent_ids: primaryConfig.agent_ids,
      endpointOption,
      allowedProviders,
      loadTools,
      requestFiles,
      conversationId,
      parentMessageId,
      requestBody: runtimeRequestBody,
      computeAccessibleSkillIds: (agent) => scopeSkills(agent, accessibleSkillIds),
      computeSkillAuthoringAvailable: canAuthor,
      skillStates,
      defaultActiveOnShare,
      codeEnvAvailable,
      fileSearchAvailable,
      resolveLinkedInstructions,
      recordLinkedPromptUsage,
      backgroundToolsAvailable,
      toolIntentsAvailable,
      statefulSessionsAvailable,
      allowedStatefulCodeEnvironments,
      memoryAvailable,
    },
    // The callback fires during BFS, before the helper prunes agents
    // whose edges end up filtered. Don't populate `agentConfigs` here —
    // `discoveredConfigs` (returned below) is the authoritative pruned
    // set. The per-agent tool context map is OK to keep populated even
    // for pruned ids: it's only read by closure in ON_TOOL_EXECUTE,
    // stale entries are unreachable at runtime.
    (agentId, agent, config) => {
      agentToolContexts.set(agentId, buildAgentToolContext({ agent, config }));
    },
  );

  // Copy the pruned discovery result into the outer map. Anything the
  // helper dropped (skipped or unreachable after edge filtering) is
  // intentionally absent. `processAddedConvo` below may still add more
  // entries for parallel multi-convo execution.
  for (const [agentId, config] of discoveredConfigs) {
    agentConfigs.set(agentId, config);
  }

  /** Multi-Convo: Process addedConvo for parallel agent execution */
  const { userMCPAuthMap: updatedMCPAuthMap } = await deps.processAddedConvo({
    turnUsage: run.turnUsage,
    loadTools,
    requestFiles,
    agentConfigs,
    primaryAgent,
    endpointOption,
    userMCPAuthMap: discoveredMCPAuthMap,
    conversationId,
    parentMessageId,
    requestBody: runtimeRequestBody,
    allowedProviders,
    primaryAgentId: primaryConfig.id,
    accessibleSkillIds,
    editableSkillIds,
    skillsCapabilityEnabled,
    ephemeralSkillsToggle,
    skillCreateAllowed,
    skillStates,
    defaultActiveOnShare,
    codeEnvAvailable,
    fileSearchAvailable,
    resolveLinkedInstructions,
    recordLinkedPromptUsage,
    backgroundToolsAvailable,
    toolIntentsAvailable,
    statefulSessionsAvailable,
    memoryAvailable,
    signal,
  });

  const userMCPAuthMap = updatedMCPAuthMap ?? discoveredMCPAuthMap ?? {};
  for (const [agentId, config] of agentConfigs) {
    if (agentToolContexts.has(agentId)) {
      continue;
    }
    agentToolContexts.set(agentId, buildAgentToolContext({ agent: config, config }));
  }

  // `discoverConnectedAgents` always returns a concrete array, so no
  // further normalization is needed before handing this to `createRun`.
  primaryConfig.edges = discoveredEdges;
  // The primary and handoff agents' tools have loaded: a strict key event run refuses here.
  checkMCPLoad(scope);

  // Subagents run in isolated context windows and are invoked via a dedicated
  // spawn tool, not handoff edges. Explicit children are advertised as inert,
  // VIEW-checked descriptors; model, tool, MCP, file, and skill initialization
  // happens only when the SDK selects one.
  const subagentCodeRouting = createSubagentCodeRouting<ChatAgentContext>({
    codeEnvironmentMode: runtimeRequestBody.codeEnvironmentMode,
    allowEnvironmentSelection: agentsConfig?.statefulCodeSessions?.allowEnvironmentSelection,
    persistedSelections: admittedConversation?.codeWorkspaces,
    requestedSelections: runtimeRequestBody.codeWorkspaces,
    environments: agentsConfig?.statefulCodeSessions?.environments,
    userId: user.id,
    conversationId,
    getAppConfig,
    getInheritedEnvironments: () => scope.codeWorkspaceInheritance,
    sharedRunFiles: isRunFileSharingRequested({
      policy: agentsConfig?.fileSharing,
      capabilities: [...enabledCapabilities],
      agent: primaryConfig,
    }),
  });
  routing.current = subagentCodeRouting;

  const { subagentTasks } = await prepareSubagents<ChatAgentContext>(
    {
      req: scope,
      signal,
      appConfig,
      enabledCapabilities,
      runtimeRequestBody,
      requestConversation,
      admittedConversation,
      runContext,
      requestFiles,
      conversationId,
      parentMessageId,
      endpointOption,
      allowedProviders,
      codeEnvAvailable,
      fileSearchAvailable,
      resolveLinkedInstructions,
      recordLinkedPromptUsage,
      backgroundToolsAvailable,
      toolIntentsAvailable,
      statefulSessionsAvailable,
      allowedStatefulCodeEnvironments,
      memoryAvailable,
      skillStates,
      defaultActiveOnShare,
      accessibleSkillIds,
      editableSkillIds,
      skillCreateAllowed,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
      deferredToolsAvailable,
      programmaticToolsAvailable,
      listSkillsByAccess: skills.listSkillsByAccess,
      listAlwaysApplySkills: skills.listAlwaysApplySkills,
      completionWakeupsEnabled,
      primaryConfig,
      agentConfigs,
      discoveredSkippedIds,
      agentToolContexts,
      endpointTokenConfigByAgentId,
      userMCPAuthMap,
      toolExecuteOptions,
      subagentCodeRouting,
      primeAttachments,
    },
    {
      ...deps.subagents,
      initializeAgent: deps.initializeAgent,
      validateAgentModel: deps.validateAgentModel,
      loadTools: (toolSignal) => createToolLoader(toolSignal, deps.loadAgentTools),
    },
  );

  const agents = [primaryConfig, ...agentConfigs.values()];
  const agentContextAttachmentsByAgentId = buildAgentContextAttachmentsByAgentId(agents);

  const sender = resolveSender({
    agent: primaryConfig,
    specLabel: selectedModelSpec?.label,
    endpointOption: {
      ...endpointOption,
      model: endpointOption.model_parameters.model,
      modelDisplayLabel: readModelLabel(
        primaryConfig.endpoint ?? '',
        appConfig,
        deps.getCustomEndpointConfig,
      ),
      modelLabel: endpointOption.model_parameters.modelLabel,
    },
  });

  /** History priming uses the user's full ACL-accessible skill set (not
   *  per-agent scoped) because prior turns may reference skills no longer
   *  in any active agent's scope; the ACL check is the security gate. Each
   *  selected Code API deployment receives its own upload, and only session
   *  partitions routed to that deployment receive those storage pointers. */
  const executionProfiles = collectCodeExecutionProfileRoutes(agents, {
    userId: user.id,
    conversationId,
  });
  const primeInvokedSkills: PreparedChatRun['primeInvokedSkills'] = skillsCapabilityEnabled
    ? (payload, skillNames) =>
        skills.prime({
          payload,
          skillNames,
          signal,
          accessibleSkillIds,
          skillAuthoringAvailable: primaryConfig.skillAuthoringAvailable,
          executionProfiles,
        })
    : undefined;

  /** Per-agent resolved endpoint token config, keyed by agent id. Built from
   *  `agentToolContexts` (the one map holding every agent, including pure
   *  subagents pruned from `agentConfigs`) so usage billed/emitted for a
   *  connected or subagent on a different custom endpoint is priced with THAT
   *  agent's configured rates instead of the primary's. Every known agent is
   *  recorded — even with an `undefined` config — so the resolver can tell a
   *  known non-custom agent (built-in pricing) from an untagged/unknown one
   *  (primary fallback). */
  for (const [agentId, context] of agentToolContexts) {
    endpointTokenConfigByAgentId.set(agentId, context?.endpointTokenConfig);
  }
  const { resolveEndpointTokenConfig } = await createAgentTokenConfigResolver({
    agentToolContexts,
    byAgentId: endpointTokenConfigByAgentId,
    fallback: primaryConfig.endpointTokenConfig,
    appConfig,
    primaryEndpoint: primaryConfig.endpoint,
    userId: user.id,
    tenantId: user.tenantId,
    tokenConfigStore: deps.getTokenConfigStore(),
  });

  const { runFiles, eventChildActivity } = await bindRunFiles({ agents });

  return {
    sender,
    runFiles,
    agentConfigs,
    primaryAgent,
    primaryConfig,
    subagentTasks,
    conversationId,
    userMCPAuthMap,
    toolEndCallback,
    eventChildActivity,
    primeInvokedSkills,
    toolExecuteOptions,
    resolveMcpServerName,
    invokedSkillIdentities,
    requestBody: runtimeRequestBody,
    resolveEndpointTokenConfig,
    endpointTokenConfigByAgentId,
    agentContextAttachmentsByAgentId,
  };
}
