import { logger } from '@librechat/data-schemas';
import {
  EModelEndpoint,
  isAgentsEndpoint,
  isEphemeralAgentId,
  resolveSpecUserToggle,
  resolveSpecSkillsEnabled,
} from 'librechat-data-provider';
import type { Agent, TModelSpec, TConversation, TEndpointOption } from 'librechat-data-provider';
import type { AppConfig, ConversationMethods } from '@librechat/data-schemas';
import type {
  SkillIds,
  LoadTools,
  RunAccess,
  ToolContexts,
  AgentRunHost,
  AgentToolLoad,
  ConnectedAgentsParams,
} from '~/agents/prepare';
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
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { LoadSkillStatesParams } from '~/skills/skillStates';
import type { ChatSubagentRun, SubagentDeps } from './subagents';
import type { getCustomEndpointConfig } from '~/app/config';
import type { FileSearchDb, RagSettings } from './search';
import type { SubagentCodeRouting } from '~/code/targets';
import type { MCPStrictDeps } from '~/agents/remote/mcp';
import type { SkillAccessDeps } from '~/skills/access';
import type { TokenConfigStore } from '~/agents/usage';
import type { TurnScope } from '~/agents/scope';
import type { RequestBody } from '~/types/http';
import { extractManualSkills, resolveModelSpecSkillIds } from '~/agents/skills';
import { scheduleWorkspaceAdmission } from '~/schedules/authorization/subject';
import { backgroundCompletionWakeupsEnabled } from '~/agents/subagentDelivery';
import { collectCodeExecutionProfileRoutes } from '~/agents/codeFilesSession';
import { buildAgentContextAttachmentsByAgentId } from '~/agents/attachments';
import { projectsAccessFor, requestProjectReader } from '~/projects/access';
import { checkMCPLoad, resolveEventMCPStrict } from '~/agents/remote/mcp';
import { resolveAdmittedCodeEnvironmentDecision } from '~/code/decision';
import { resolveInitializationProjectContext } from '~/projects/turn';
import { createToolLoader, prepareAgentRun } from '~/agents/prepare';
import { isRunFileSharingRequested } from '~/agents/files/session';
import { createAgentTokenConfigResolver } from '~/agents/usage';
import { resolveRunConversation } from '~/agents/conversation';
import { hasOtherReaders, updateChatTurnState } from './state';
import { grantExecution } from '~/agents/authority/execution';
import { mergeDeploymentSkillIds } from '~/skills/deployment';
import { withContextAnchorRead } from '~/agents/turnContext';
import { admitResolvedAgent } from '~/conversations/handoff';
import { createSubagentCodeRouting } from '~/code/targets';
import { collectTurnSkills } from '~/agents/skillFiles';
import { AgentNotFoundError } from '~/agents/errors';
import { getMCPRequestContext } from '~/mcp/request';
import { customVisualsOf } from '~/exhibit/visuals';
import { joinSkillScopes } from '~/agents/plugins';
import { findModelSpecByName } from '~/modelSpecs';
import { resolveSender } from '~/agents/sender';
import { preparePromptSearch } from './refusal';
import { prepareSubagents } from './subagents';
import { readEventBinding } from './origin';
import { createFileSearch } from './search';
import { createChatTools } from './tools';

type MCPAuthMap = Record<string, Record<string, string>>;
type BoundRunFiles = Awaited<ReturnType<ChatTools<ChatAgentContext>['bindRunFiles']>>;

/** What setup keeps per agent: its tool context, and what its usage is priced with. */
export interface ChatAgentContext extends ChatToolContext {
  endpoint?: string;
  endpointTokenConfig?: InitializedAgent['endpointTokenConfig'];
}

/** The agent and the options the route resolved for the turn. Setup takes `agent` out. */
export type ChatEndpointOption = Partial<TEndpointOption> & {
  /** The second model of a comparison chat. */
  addedConvo?: TConversation | null;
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
  /** Its File Search switch, as the user left it. */
  fileSearchToggle?: boolean;
  /** The turn is already in flight, so linked prompts are not counted again. */
  isResume?: boolean;
  /** Binds the resolved agent to a handed-off turn before anything is loaded for it. */
  admitAgent?: (agentId: string) => Promise<void>;
}

/** What the added pane's agent is set up from (`addedConvo.js`). */
export type AddedAgentRun = RunAccess &
  Pick<
    ConnectedAgentsParams,
    | 'signal'
    | 'requestFiles'
    | 'conversationId'
    | 'parentMessageId'
    | 'allowedProviders'
    | 'recordLinkedPromptUsage'
    | 'resolveLinkedInstructions'
  > & {
    agentConfigs: ChatSubagentRun<ChatAgentContext>['agentConfigs'];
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
  | 'getConvo'
  | 'readScheduleRetryCodeEnvironmentDecision'
  | 'readAdmittedConvoCodeEnvironmentDecision'
> &
  Pick<ResolveChatProjectContextDeps, 'getProjectFiles'> &
  Pick<LoadSkillStatesParams, 'getUserById'> &
  FileSearchDb &
  ProjectsAccessDeps &
  ProjectGrantDeps &
  MCPStrictDeps;

type CreateRunFiles = ChatToolsDeps<ChatAgentContext>['createRunFiles'];

/**
 * What `api/` binds. A function that still needs the Express request is bound to it there, so
 * setup itself only knows the run's scope.
 */
export interface ChatRunDeps
  extends Pick<
    AgentRunHost<unknown>,
    | 'resolveToolRoleGrants'
    | 'discoverConnectedAgents'
    | 'resolveMemoryAvailability'
    | 'resolveLinkedInstructions'
  > {
  db: ChatRunMethods;
  rag: RagSettings;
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
  skills: Pick<
    ChatSubagentRun<ChatAgentContext>,
    'listSkillsByAccess' | 'listAlwaysApplySkills'
  > & {
    getSkillByName: ResolveModelSpecSkillIdsParams['getSkillByName'];
    canCreate: () => Promise<boolean>;
    findAccessible: SkillAccessDeps<SkillIds[number]>['findAccessibleResources'];
    findPlugins: SkillAccessDeps<SkillIds[number]>['findPluginSkillIds'];
    findPluginServers?: SkillAccessDeps<SkillIds[number]>['findPluginServers'];
    /** Uploads the files of skills the history used, once per code environment of the run. */
    prime: (
      input: Pick<
        PrimeInvokedSkillsForProfilesDeps,
        | 'signal'
        | 'payload'
        | 'skillNames'
        | 'resolvedSkills'
        | 'agentId'
        | 'accessibleSkillIds'
        | 'scopes'
        | 'skillAuthoringAvailable'
        | 'executionProfiles'
      >,
    ) => Promise<PrimeInvokedSkillsResult>;
  };
  initializeAgent: SubagentDeps<ChatAgentContext>['initializeAgent'];
  validateAgentModel: SubagentDeps<ChatAgentContext>['validateAgentModel'];
  loadAgentTools: (load: AgentToolLoad) => ReturnType<LoadTools>;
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
    fileSearchToggle,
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
    loadConversation: (conversationId) =>
      db.getConvo(user.id, conversationId, withContextAnchorRead(appConfig)),
  });

  const enabledCapabilities = new Set<string>(agentsConfig?.capabilities);
  /** Resolves any agent's `instructionsPrompt` link this run encounters — primary,
   *  handoff, subagent, or added-conversation agent. A resumed turn records no
   *  usage at all, including for a lazy subagent spawned for the first time
   *  during that resumed turn: only a fresh turn records usage. */
  const { resolveLinkedInstructions } = deps;
  const recordLinkedPromptUsage = !isResume;

  if (!endpointOption.agent) {
    throw new Error('No agent promise provided');
  }

  const validatePrimaryAgent = async (): Promise<Agent> => {
    const primaryAgent = await endpointOption.agent;
    if (!primaryAgent) {
      throw new AgentNotFoundError();
    }
    await admitResolvedAgent(primaryAgent, admitAgent);

    const validationResult = await deps.validateAgentModel(primaryAgent);
    if (!validationResult.isValid) {
      throw new Error(validationResult.error?.message);
    }

    return primaryAgent;
  };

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

  const resolveProjectContext = () =>
    resolveInitializationProjectContext(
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

  const selectedModelSpec = findModelSpecByName({ list: modelSpecs }, endpointOption.spec) ?? null;
  /** Where the files of the thread are looked up from. A resumed turn starts at its own reply,
   *  which was saved at the pause with the files the turn had made by then. */
  const threadParentId = (isResume && foregroundRunId) || scope.body.parentMessageId;
  const fileSearch = createFileSearch({
    scope,
    rag: deps.rag,
    toggle: fileSearchToggle,
    modelSpec: selectedModelSpec,
    endpoint: endpointOption.endpoint,
    compares: endpointOption.addedConvo != null,
    resolveGrants: deps.resolveToolRoleGrants,
  });
  const admit = () => {
    const project = resolveProjectContext();
    return Promise.all([
      validatePrimaryAgent(),
      requestConversationPromise,
      project,
      fileSearch.find(
        {
          project,
          requestFiles,
          conversationId,
          parentMessageId: threadParentId,
          conversation: requestConversationPromise,
        },
        db,
      ),
    ]);
  };
  /** Settles where the run's code executes and which skills an unsaved agent has. */
  const settle = async (
    [primaryAgent, requestConversation, chatProjectContext, searchable]: Awaited<
      ReturnType<typeof admit>
    >,
    access: RunAccess,
  ) => {
    const { codeEnvAvailable, accessibleSkillIds, statefulSessionsAvailable } = access;
    /** Preserve the owner-scoped fallback for loaders that share this request. */
    scope.resolvedConversation = requestConversation;
    scope.chatProjectContext = chatProjectContext;
    scope.chatProjectContextEnabled = true;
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
    fileSearch.settle(primaryAgent, searchable, access.fileSearchAvailable === true);

    // A key's event run is refused, rather than run without, an MCP server that does not load
    // when its key or the deployment says so.
    await resolveEventMCPStrict(scope, appConfig, db, runContext);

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
    return {
      endpointOption,
      agent: primaryAgent,
      modelSpec: selectedModelSpec,
      requestBody: runtimeRequestBody,
      parentMessageId: threadParentId,
      /**
       * Skill names the user invoked via the `$` popover for this turn. Only flows
       * to the primary agent — handoff agents are follow-up turns that don't see
       * the user's per-submission `$` selections. `extractManualSkills` also
       * drops non-string / empty elements so a crafted payload can't reach the
       * `getSkillByName` DB query with nonsense values.
       */
      manualSkills: extractManualSkills(scope.body),
      requestConversation,
      admittedConversation,
    };
  };

  const loadTools = createToolLoader(signal, deps.loadAgentTools);
  const { getAppConfig, buildAgentToolContext } = deps.subagents;
  const toolContexts: ToolContexts<ChatAgentContext> = {
    byAgentId: agentToolContexts,
    build: buildAgentToolContext,
  };

  /** Where others read the answer, as in Discord, it is shown as text, and the answer of a bound
   *  thread goes to the agent it belongs to. */
  const isRead = !hasOtherReaders(scope) && readEventBinding(scope) == null;
  const {
    access,
    agentConfigs,
    primaryConfig,
    skippedAgentIds,
    connected,
    userMCPAuthMap: discoveredMCPAuthMap,
    turn: { agent: primaryAgent, parentMessageId, requestConversation, admittedConversation },
  } = await prepareAgentRun(
    {
      signal,
      appConfig,
      isResume,
      requestFiles,
      skillsToggle,
      conversationId,
      agentChain: true,
      backgroundEndsWithRun: false,
      drawsVisuals: isRead,
      customVisuals: isRead ? customVisualsOf(appConfig) : undefined,
      user: { id: user.id, role: user.role },
    },
    {
      admit,
      settle,
      skills: {
        getUserById: db.getUserById,
        canCreateSkill: skills.canCreate,
        findAccessibleResources: skills.findAccessible,
        findPluginSkillIds: skills.findPlugins,
        findPluginServers: skills.findPluginServers,
        withDeploymentSkillIds: mergeDeploymentSkillIds,
      },
      loadTools,
      resolveLinkedInstructions,
      initializeAgent: deps.initializeAgent,
      resolveToolRoleGrants: deps.resolveToolRoleGrants,
      discoverConnectedAgents: deps.discoverConnectedAgents,
      resolveMemoryAvailability: deps.resolveMemoryAvailability,
      toolContexts,
    },
  );
  const {
    skillStates,
    memoryAvailable,
    codeEnvAvailable,
    editableSkillIds,
    skillCreateAllowed,
    accessibleSkillIds,
    pluginServers,
    fileSearchAvailable,
    toolIntentsAvailable,
    visualsAvailable,
    customVisuals,
    defaultActiveOnShare,
    ephemeralSkillsToggle,
    skillsCapabilityEnabled,
    backgroundToolsAvailable,
    statefulSessionsAvailable,
  } = access;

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
    allowedProviders: connected.allowedProviders,
    primaryAgentId: primaryConfig.id,
    accessibleSkillIds,
    pluginServers,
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
    visualsAvailable,
    customVisuals,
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
      access,
      signal,
      appConfig,
      connected,
      runContext,
      agentConfigs,
      primaryConfig,
      userMCPAuthMap,
      skippedAgentIds,
      primeAttachments,
      agentToolContexts,
      toolExecuteOptions,
      requestConversation,
      completionWakeupsEnabled,
      endpointTokenConfigByAgentId,
      routing: subagentCodeRouting,
      requestBody: runtimeRequestBody,
      capabilities: enabledCapabilities,
      conversation: admittedConversation,
      listSkillsByAccess: skills.listSkillsByAccess,
      listAlwaysApplySkills: skills.listAlwaysApplySkills,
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

  /** History priming applies the run grant to the user's skills. Earlier turns
   *  can reference skills outside the current agent's selection. Each
   *  selected Code API deployment receives its own upload, and only session
   *  partitions routed to that deployment receive those storage pointers. */
  const executionProfiles = collectCodeExecutionProfileRoutes(agents, {
    userId: user.id,
    conversationId,
  });
  const turnSkills = collectTurnSkills(primaryConfig);
  /** A compaction submits no user turn and loads no skill of its own. */
  const freshSkillNames = scope.body?.compact === true ? undefined : turnSkills.skillNames;
  const primeInvokedSkills: PreparedChatRun['primeInvokedSkills'] = skillsCapabilityEnabled
    ? (payload, skillNames = freshSkillNames) =>
        skills.prime({
          payload,
          skillNames,
          resolvedSkills: turnSkills.resolvedSkills,
          signal,
          agentId: primaryConfig.id,
          ...joinSkillScopes(accessibleSkillIds, agents),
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
  preparePromptSearch(scope, agents, toolExecuteOptions);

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
