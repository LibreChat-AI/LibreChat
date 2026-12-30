import { logger } from '@librechat/data-schemas';
import {
  callerMay,
  ResourceType,
  PermissionBits,
  EModelEndpoint,
  hasSubagentCapability,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Agent } from 'librechat-data-provider';
import type {
  ProvisionFiles,
  WorkspaceAttachmentToolContext,
  createWorkspaceAttachmentPrimer,
} from '~/code/attachments';
import type { InitializeAgentParams, InitializedAgent } from '~/agents/initialize';
import type { validateAgentModel as validateModel } from '~/agents/validation';
import type { SubagentThreadTaskStore } from '~/agents/subagentThreads';
import type { SubagentHost, SubagentRun } from '~/agents/subagents/run';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { ConnectedAgentsParams } from '~/agents/prepare';
import type { TurnUsage } from '~/insights/record';
import type { TurnScope } from '~/agents/scope';
import { buildSubagentThreadTaskConfig } from '~/agents/subagentThreads';
import { scheduleExecution } from '~/schedules/authorization/subject';
import { getAuthorizedRunFileSnapshot } from '~/agents/files/session';
import { setUpSubagents } from '~/agents/subagents/run';
import { getMCPRequestContext } from '~/mcp/request';
import { checkMCPLoad } from '~/agents/remote/mcp';
import { detachOnAbort } from '~/utils/promises';

/** How many subagents a chat run lists, or sets up for a team, at a time. */
const SUBAGENT_LOOKUPS = 4;

type SubagentTasks = ReturnType<typeof buildSubagentThreadTaskConfig>;

/** What a web chat run has worked out before its subagents are set up. */
export interface ChatSubagentRun<TToolContext extends WorkspaceAttachmentToolContext>
  extends Pick<
    SubagentRun<TToolContext>,
    | 'access'
    | 'signal'
    | 'routing'
    | 'requestBody'
    | 'capabilities'
    | 'conversation'
    | 'skippedAgentIds'
    | 'userMCPAuthMap'
    | 'agentToolContexts'
    | 'listSkillsByAccess'
    | 'listAlwaysApplySkills'
  > {
  req: TurnScope;
  appConfig: AppConfig;
  /** What every further agent of the run is set up with. */
  connected: ConnectedAgentsParams;
  requestConversation?: { subagentThread?: { depth?: number } | null } | null;
  runContext?: NonNullable<Parameters<typeof buildSubagentThreadTaskConfig>[2]>['runContext'];
  completionWakeupsEnabled?: boolean;
  primaryConfig: GraphSubagentHostConfig;
  agentConfigs: Map<string, GraphSubagentHostConfig>;
  endpointTokenConfigByAgentId: Map<string, InitializedAgent['endpointTokenConfig']>;
  toolExecuteOptions: { subagentTasks?: SubagentTasks; turnUsage?: TurnUsage };
  primeAttachments: ReturnType<typeof createWorkspaceAttachmentPrimer>;
}

/** The app functions subagent setup calls. Setup binds the first three to the run. */
export interface SubagentDeps<TToolContext extends WorkspaceAttachmentToolContext>
  extends Pick<SubagentHost<TToolContext>, 'buildAgentToolContext' | 'primeSkillFiles'>,
    Required<Pick<SubagentHost<TToolContext>, 'getAppConfig'>>,
    Pick<SubagentRun<TToolContext>, 'getAccessibleMcpServerNames'> {
  /** `initializeAgent` with the request and the app's database methods. */
  initializeAgent: (params: Omit<InitializeAgentParams, 'req'>) => Promise<InitializedAgent>;
  /** `validateAgentModel` with the run's config and violation reporter. */
  validateAgentModel: (agent: Agent) => ReturnType<typeof validateModel>;
  /** The run's tool loader for a subagent, which defers its tools. */
  loadTools: (signal: AbortSignal) => InitializeAgentParams['loadTools'];
  loadAgentCopy: (query: { id: string }) => Promise<Agent | null>;
  checkPermission: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceId: Agent['_id'];
    requiredPermission: PermissionBits;
  }) => Promise<boolean>;
  createProvisionFilesCallback: (input: {
    req: TurnScope;
    agentToolContexts: Map<string, TToolContext>;
  }) => ProvisionFiles;
  threadStore: SubagentThreadTaskStore;
}

/** How web chat reads, checks and sets up one subagent. */
function createChatHost<TToolContext extends WorkspaceAttachmentToolContext>(
  run: ChatSubagentRun<TToolContext>,
  deps: SubagentDeps<TToolContext>,
): SubagentHost<TToolContext> {
  const { req, access, appConfig, connected, requestBody, capabilities, primaryConfig } = run;
  const { id: userId, role } = req.user;
  return {
    getAppConfig: deps.getAppConfig,
    primeSkillFiles: deps.primeSkillFiles,
    buildAgentToolContext: deps.buildAgentToolContext,
    loadAgent: (id) => deps.loadAgentCopy({ id }),
    canView: async (agent) =>
      !!userId &&
      deps.checkPermission({
        userId,
        role,
        resourceType: ResourceType.AGENT,
        resourceId: agent._id,
        requiredPermission: PermissionBits.VIEW,
      }),
    describeAgent: ({ author, _id }) => ({ author, learningAclId: _id }),
    refuse: (id, reason) =>
      new Error(
        reason === 'access'
          ? `You no longer have access to subagent ${id}.`
          : `Subagent ${id} changed before it could be initialized.`,
      ),
    initializeAgent: async (agent, signal) => {
      const { isValid, error } = await detachOnAbort(deps.validateAgentModel(agent), signal);
      signal.throwIfAborted();
      if (!isValid) {
        throw new Error(error?.message ?? `Subagent ${agent.id} failed model validation.`);
      }
      const accessibleSkillIds = connected.computeAccessibleSkillIds?.(agent);
      return deps.initializeAgent({
        agent,
        useProjectInstructions: callerMay(primaryConfig, 'instructions'),
        signal,
        requestBody,
        accessibleSkillIds,
        pluginServers: connected.computePluginServers?.(agent),
        loadTools: deps.loadTools(signal),
        skillStates: access.skillStates,
        requestFiles: connected.requestFiles,
        namedFileIds: connected.namedFileIds,
        conversationId: connected.conversationId,
        parentMessageId: connected.parentMessageId,
        allowedProviders: connected.allowedProviders,
        memoryAvailable: access.memoryAvailable,
        codeEnvAvailable: access.codeEnvAvailable,
        fileSearchAvailable: access.fileSearchAvailable,
        defaultActiveOnShare: access.defaultActiveOnShare,
        toolIntentsAvailable: access.toolIntentsAvailable,
        backgroundToolsAvailable: access.backgroundToolsAvailable,
        statefulSessionsAvailable: access.statefulSessionsAvailable,
        recordLinkedPromptUsage: connected.recordLinkedPromptUsage,
        resolveLinkedInstructions: connected.resolveLinkedInstructions,
        allowedStatefulCodeEnvironments: connected.allowedStatefulCodeEnvironments,
        endpointOption: { ...connected.endpointOption, endpoint: EModelEndpoint.agents },
        skillAuthoringAvailable: connected.computeSkillAuthoringAvailable?.(
          agent,
          accessibleSkillIds,
        ),
        authorizedRunFiles: getAuthorizedRunFileSnapshot({
          policy: appConfig.endpoints?.agents?.fileSharing,
          capabilities: [...capabilities],
          agent: primaryConfig,
          files: primaryConfig.currentRequestAttachments,
        }),
      });
    },
    prepareAgent: async (config, { signal, toolContext }) => {
      run.endpointTokenConfigByAgentId.set(config.id, config.endpointTokenConfig);
      /** A routed execution keeps its own tool context, so provision against exactly that one. */
      const agentToolContexts = new Map([[config.id, toolContext]]);
      await run.primeAttachments([config], {
        signal,
        toolContexts: agentToolContexts,
        provisionFiles: deps.createProvisionFilesCallback({ req, agentToolContexts }),
      });
      // A subagent loaded once the run started is held to the same readiness before it runs.
      checkMCPLoad(req);
    },
  };
}

/** Whether the model of any of these agents could call a subagent. */
function hasSpawnableSubagent(configs: GraphSubagentHostConfig[]): boolean {
  return configs.some(
    ({ subagents, subagentAgentConfigs, lazySubagentConfigs, subagentGraphConfigs }) =>
      subagents?.enabled === true &&
      (subagents.allowSelf !== false ||
        !!subagentAgentConfigs?.length ||
        !!lazySubagentConfigs?.length ||
        !!subagentGraphConfigs?.length),
  );
}

/**
 * Sets up a web chat run's subagents, and the tasks that let them run in the background. Writes
 * the subagent fields of `primaryConfig` and `agentConfigs`, and `req.codeWorkspaceInheritance`.
 */
export async function prepareSubagents<TToolContext extends WorkspaceAttachmentToolContext>(
  run: ChatSubagentRun<TToolContext>,
  deps: SubagentDeps<TToolContext>,
): Promise<{ subagentTasks?: SubagentTasks }> {
  const { req, access, connected, capabilities, toolExecuteOptions } = run;
  const { conversationId } = connected;
  const { threadStore } = deps;
  const rootConfigs = [run.primaryConfig, ...run.agentConfigs.values()];
  const available =
    hasSubagentCapability([...capabilities]) &&
    threadStore.canCreateChildThread(run.requestConversation?.subagentThread?.depth ?? 0);

  if (available) {
    await setUpSubagents<TToolContext>(
      {
        req,
        access,
        rootConfigs,
        capabilities,
        conversationId,
        signal: run.signal,
        routing: run.routing,
        appConfig: run.appConfig,
        requestBody: run.requestBody,
        conversation: run.conversation,
        userMCPAuthMap: run.userMCPAuthMap,
        skippedAgentIds: run.skippedAgentIds,
        agentToolContexts: run.agentToolContexts,
        listSkillsByAccess: run.listSkillsByAccess,
        listAlwaysApplySkills: run.listAlwaysApplySkills,
        getAccessibleMcpServerNames: deps.getAccessibleMcpServerNames,
        allowedStatefulCodeEnvironments: connected.allowedStatefulCodeEnvironments,
        /** A subagent in the background goes on after the turn. */
        endsWithRun: false,
        rules: { limit: 'loaded', strict: false, placeOwnTeams: true, lookups: SUBAGENT_LOOKUPS },
      },
      createChatHost(run, deps),
    );
  } else {
    req.codeWorkspaceInheritance = undefined;
    /** On every agent: a handoff agent could otherwise still call itself during the run. */
    for (const config of rootConfigs) {
      config.subagents = undefined;
      config.subagentAgentConfigs = undefined;
      config.lazySubagentConfigs = undefined;
      config.subagentGraphConfigs = undefined;
    }
    run.primaryConfig.subagentAgentConfigs = [];
  }

  if (!access.backgroundToolsAvailable || !req.user.id || !conversationId) return {};

  /** Build detached execution only for an attributable owner/thread. New
   * tasks still require a spawnable child, while an existing registered live
   * task keeps its poll/control seam after agent configuration changes. The
   * SDK receives only this trusted host scope; models can select a child
   * `threadId`, never the owner or parent-thread namespace. */
  const { id: userId, tenantId } = req.user;
  const subagentTasks = buildSubagentThreadTaskConfig(
    threadStore,
    { userId, parentConversationId: conversationId, ...(tenantId ? { tenantId } : {}) },
    {
      agentUsage: toolExecuteOptions.turnUsage?.agents,
      turnUsage: toolExecuteOptions.turnUsage,
      completionWakeups: run.completionWakeupsEnabled,
      requestScopedConnections: getMCPRequestContext(req),
      scheduleMCPIdentity: scheduleExecution(getMCPRequestContext(req))?.identity,
      runContext: run.runContext,
    },
  );
  if (!available || !hasSpawnableSubagent(rootConfigs)) {
    try {
      if (!(await threadStore.hasTasks(subagentTasks.scopeId))) return {};
    } catch (error) {
      /** Keep the poll/control tool visible when the owner directory is briefly
       * unavailable. The tool then returns an honest `unavailable` status
       * instead of making a live task look nonexistent. */
      logger.warn('[prepareSubagents] Failed to inspect routed subagent tasks', error);
    }
  }
  toolExecuteOptions.subagentTasks = subagentTasks;
  return { subagentTasks };
}
