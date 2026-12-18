import { logger } from '@librechat/data-schemas';
import { GraphNodeKeys } from '@librechat/agents';
import { normalizeServerName } from 'librechat-data-provider';
import type { LCTool, SubagentExecutionContext, SubagentUpdateEvent } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  ToolEndCallback,
  ToolExecuteOptions,
  ToolEndCallbackData,
  EventActorDetachedActionLifecycle,
} from '~/agents/handlers';
import type {
  ProvisionFiles,
  WorkspaceAttachmentDeps,
  WorkspaceAttachmentToolContext,
} from '~/code/attachments';
import type { ProvisionCallbackDeps } from '~/files/provision/callback';
import type { ChatRunFileBindings } from '~/agents/files/binding';
import type { ToolBatchLoader } from '~/protection/calculator';
import type { RunFileToolContext } from '~/agents/files/host';
import type { InitializedAgent } from '~/agents/initialize';
import type { SubagentCodeRouting } from '~/code/targets';
import type { TurnScope } from '~/agents/scope';
import { scheduleExecution } from '~/schedules/authorization/subject';
import { createGeneratedFileQueue } from '~/files/provision/callback';
import { createWorkspaceAttachmentPrimer } from '~/code/attachments';
import { isStableContextEnabled } from '~/agents/promptCache';
import { getMCPRequestContext } from '~/mcp/request';
import { readEventBinding } from './origin';
import { readChatTurnState } from './state';

/** What a run keeps per agent for its tools: the run-file context plus the MCP lookup fields. */
export interface ChatToolContext extends RunFileToolContext, WorkspaceAttachmentToolContext {
  userMCPAuthMap?: Record<string, Record<string, string>>;
  toolRegistry?: ReadonlyMap<string, LCTool & { mcpRawServerName?: string }>;
  mcpAvailableTools?: Record<string, Record<string, { function?: unknown } | undefined>>;
}

type GeneratedFileQueue = ReturnType<typeof createGeneratedFileQueue>;
type BackgroundCompletion = NonNullable<ToolExecuteOptions['backgroundToolCompletion']>;

/** One tool batch the SDK asks the host to load, with the context resolved for it. */
export interface ChatToolLoad {
  ctx: Partial<ChatToolContext>;
  provisionContexts?: ReadonlyMap<string, ChatToolContext>;
  toolNames: string[];
  agentId?: string;
  signal: AbortSignal;
  requestBody: unknown;
  callerCapabilityProjection?: Parameters<ToolBatchLoader>[3];
  runFileCodeExecutionContext: ReturnType<ChatRunFileBindings['getCodeExecutionContext']>;
}

/**
 * The run's values. The functions are read when a tool runs, after setup: each one names a
 * value that does not exist yet, or is replaced, when the tools are created.
 */
export interface ChatToolsRun<TToolContext extends ChatToolContext> {
  req: TurnScope;
  signal: AbortSignal;
  streamId?: string | null;
  conversationId?: string;
  appConfig?: AppConfig;
  turnUsage?: ToolExecuteOptions['turnUsage'];
  runContext?: ToolExecuteOptions['runContext'];
  foregroundRunId?: string;
  ordinaryToolCancellation?: boolean;
  backgroundCompletionResultMaxChars?: number;
  completionWakeupsEnabled?: boolean;
  /** The request body, replaced once the run's own copy is built. */
  requestBody: () => unknown;
  /** The primary agent, initialized after the tools are created. */
  primaryConfig: () => InitializedAgent;
  /** Per-call subagent machine routing, set once the request's code inputs are known. */
  codeRouting: () => SubagentCodeRouting<TToolContext> | undefined;
}

/** What `api/` binds: its CommonJS services, and the two fields `request.js` writes after setup. */
export interface ChatToolsDeps<TToolContext extends ChatToolContext> {
  createArtifactToolEnd: (queueGeneratedFile: GeneratedFileQueue) => ToolEndCallback;
  loadForExecution: (load: ChatToolLoad) => ReturnType<ToolBatchLoader>;
  /** Narrows a loaded batch to what the executing agent may run (`skillDeps.js`). */
  enrichLoaded: (input: {
    result: Awaited<ReturnType<ToolBatchLoader>>;
    ctx: Partial<ChatToolContext>;
  }) => ReturnType<ToolBatchLoader> | Awaited<ReturnType<ToolBatchLoader>>;
  /** Read per tool end: the event actor's action recorder, bound after setup. */
  getActionObserver: () => ((data: ToolEndCallbackData) => void) | undefined;
  /** Read per call: the event actor's detached action lifecycle, bound after setup. */
  getDetachedActions: () => EventActorDetachedActionLifecycle | undefined;
  createProvisionFiles: (
    input: Pick<ProvisionCallbackDeps, 'resolvePrimaryAgentId' | 'resolveExecutionContext'> & {
      agentToolContexts: Map<string, TToolContext>;
    },
  ) => ProvisionFiles;
  persistBackgroundCodeResult: ToolExecuteOptions['persistBackgroundCodeResult'];
  backgroundCompletion: Pick<
    BackgroundCompletion,
    'preregister' | 'pending' | 'persist' | 'claim'
  > &
    Pick<BackgroundCompletion, 'recoverDeadClaim'>;
  emitAttachment: ToolExecuteOptions['emitAttachment'];
  emitPtcProgress: ToolExecuteOptions['emitPtcProgress'];
  skillTools: Omit<
    ToolExecuteOptions,
    | 'scheduledMCPExecution'
    | 'runContext'
    | 'runSignal'
    | 'foregroundRunId'
    | 'attachedCommandStepIds'
    | 'skillCalls'
    | 'ordinaryToolCancellation'
    | 'backgroundCompletionResultMaxChars'
    | 'loadTools'
    | 'toolEndCallback'
    | 'eventActorDetachedAction'
    | 'persistBackgroundCodeResult'
    | 'backgroundToolCompletion'
    | 'emitAttachment'
    | 'emitPtcProgress'
    | 'onSkillResolved'
    | 'provisionFiles'
  >;
  primer: Pick<WorkspaceAttachmentDeps, 'getAuthHeaders' | 'digestFile' | 'recordImport'>;
  createRunFiles: (input: {
    contexts: Map<string, TToolContext>;
    getInputs: () => InitializedAgent['currentRequestAttachments'];
  }) => ChatRunFileBindings;
  publishTaskActivity: (
    conversationId: string,
    taskId: string,
    event: SubagentUpdateEvent,
  ) => Promise<void>;
}

/** The child-run activity an event actor's turn reports to its parent thread. */
export interface EventChildActivity {
  runId: string;
  parentRunId: string;
  subagentRunId: string;
  subagentType: string;
  subagentAgentId: string;
  parentAgentId?: string;
  publish: (event: SubagentUpdateEvent) => Promise<void>;
}

/** A run's tool wiring, as `createChatTools` returns it. */
export interface ChatTools<TToolContext extends ChatToolContext> {
  agentToolContexts: Map<string, TToolContext>;
  toolEndCallback: ToolEndCallback;
  resolveMcpServerName: (toolName: unknown, agentId: unknown) => string | undefined;
  endpointTokenConfigByAgentId: Map<string, InitializedAgent['endpointTokenConfig'] | undefined>;
  invokedSkillIdentities: Map<
    string,
    Parameters<NonNullable<ToolExecuteOptions['onSkillResolved']>>[0]
  >;
  toolExecuteOptions: ToolExecuteOptions;
  primeAttachments: ReturnType<typeof createWorkspaceAttachmentPrimer>;
  bindRunFiles: (input: {
    agents: ReadonlyArray<InitializedAgent>;
  }) => Promise<{ runFiles: ChatRunFileBindings; eventChildActivity: EventChildActivity | null }>;
}

/**
 * Creates a web chat run's tool wiring: the per-agent tool contexts, the trusted tool-end
 * callback, and the options the SDK's tool execution reads. Run files do not exist yet;
 * `bindRunFiles` adds them once every agent is initialized.
 */
export function createChatTools<TToolContext extends ChatToolContext>(
  run: ChatToolsRun<TToolContext>,
  deps: ChatToolsDeps<TToolContext>,
): ChatTools<TToolContext> {
  const { req, signal, streamId, conversationId, appConfig, runContext } = run;
  const agentToolContexts = new Map<string, TToolContext>();
  const getRoutedToolContext = (
    agentId: string | undefined,
    executionContext: SubagentExecutionContext | undefined,
  ) => run.codeRouting()?.getToolContext(agentId, executionContext);
  let runFileBindings: ChatRunFileBindings | undefined;
  const artifactToolEndCallback = deps.createArtifactToolEnd(
    createGeneratedFileQueue({
      agentToolContexts,
      resolvePrimaryAgentId: () => run.primaryConfig()?.id,
      resolveExecutionContext: getRoutedToolContext,
      resolveSharedContext: (agentId, executionContext) =>
        requireRunFiles().getContext(agentId ?? '', executionContext),
    }),
  );
  const requireRunFiles = (): ChatRunFileBindings => {
    if (runFileBindings == null) {
      throw new Error('Run files are bound before any tool runs');
    }
    return runFileBindings;
  };
  const resolveMcpServerName = (toolName: unknown, agentId: unknown): string | undefined => {
    if (typeof toolName !== 'string' || typeof agentId !== 'string') {
      return undefined;
    }
    const context = agentToolContexts.get(agentId);
    const registered = context?.toolRegistry?.get?.(toolName);
    if (typeof registered?.mcpRawServerName === 'string') {
      return normalizeServerName(registered.mcpRawServerName);
    }
    for (const [serverName, tools] of Object.entries(context?.mcpAvailableTools ?? {})) {
      if (tools?.[toolName]?.function) {
        return normalizeServerName(serverName);
      }
    }
    return undefined;
  };
  /** Attach only the host-resolved route for the actually executing agent.
   * Runnable metadata is transport data and may contain caller-controlled
   * keys, so discard any incoming route context before resolving from the
   * server-owned per-agent map. This covers both traditional TOOL_END events
   * and event-driven ON_TOOL_EXECUTE callbacks. */
  const toolEndCallback: ToolEndCallback = async (data, metadata = {}) => {
    /** Event-actor action receipt: recorded in graph context at execution time
     * so fork classification never races the asynchronously populated run-step
     * collection. Observational only — a recorder failure must not disturb the
     * tool result path. */
    const observeAction = deps.getActionObserver();
    if (typeof observeAction === 'function') {
      try {
        observeAction(data);
      } catch (observerError) {
        logger.warn('[toolEndCallback] Event actor action observer failed', observerError);
      }
    }
    /** Policy-withheld outputs exist solely as execution evidence for the
     * observer above; nothing may flow to artifact processing. */
    if (data?.outputFiltered === true) {
      return;
    }
    const node = typeof metadata.langgraph_node === 'string' ? metadata.langgraph_node : '';
    const nodeAgentId = node.startsWith(GraphNodeKeys.TOOLS)
      ? node.slice(GraphNodeKeys.TOOLS.length)
      : undefined;
    const executingAgentId =
      metadata.executingAgentId ?? metadata.agentId ?? metadata.agent_id ?? nodeAgentId;
    const soleContext =
      agentToolContexts.size === 1 ? agentToolContexts.values().next().value : null;
    const trustedContext =
      getRoutedToolContext(
        typeof executingAgentId === 'string' ? executingAgentId : undefined,
        metadata.executionContext,
      ) ??
      (typeof executingAgentId === 'string' ? agentToolContexts.get(executingAgentId) : null) ??
      soleContext;
    const callbackMetadata = { ...metadata };
    delete callbackMetadata.codeExecutionContext;
    if (trustedContext?.codeExecutionContext) {
      callbackMetadata.codeExecutionContext = trustedContext.codeExecutionContext;
    }
    return requireRunFiles().deliverToolEnd(artifactToolEndCallback, data, callbackMetadata);
  };
  const endpointTokenConfigByAgentId = new Map<
    string,
    InitializedAgent['endpointTokenConfig'] | undefined
  >();

  const invokedSkillIdentities = new Map<
    string,
    Parameters<NonNullable<ToolExecuteOptions['onSkillResolved']>>[0]
  >();
  const provisionFiles = deps.createProvisionFiles({
    agentToolContexts,
    resolvePrimaryAgentId: () => run.primaryConfig()?.id,
    resolveExecutionContext: getRoutedToolContext,
  });
  const toolExecuteOptions: ToolExecuteOptions = {
    turnUsage: run.turnUsage,
    scheduledMCPExecution: scheduleExecution(getMCPRequestContext(req)),
    runContext,
    // Keep foreground cancellation owned by this request even when the agents
    // SDK rebuilds a graph for approval resume. The SDK event's breaker signal
    // is composed with this authoritative job signal by the handler.
    runSignal: signal,
    foregroundRunId: run.foregroundRunId,
    attachedCommandStepIds: new Set(),
    skillCalls: new Map(),
    ordinaryToolCancellation: run.ordinaryToolCancellation,
    backgroundCompletionResultMaxChars: run.backgroundCompletionResultMaxChars,
    loadTools: async (
      toolNames,
      agentId,
      _configurable,
      callerCapabilityProjection,
      runSignal,
      executionContext,
    ) => {
      const ctx: Partial<ChatToolContext> =
        getRoutedToolContext(agentId, executionContext) ??
        requireRunFiles().getContext(agentId ?? '', executionContext) ??
        {};
      logger.debug(`[ON_TOOL_EXECUTE] ctx found: ${!!ctx.userMCPAuthMap}, agent: ${ctx.agent?.id}`);
      logger.debug(`[ON_TOOL_EXECUTE] toolRegistry size: ${ctx.toolRegistry?.size ?? 'undefined'}`);

      const result = await deps.loadForExecution({
        ctx,
        provisionContexts: agentToolContexts,
        toolNames,
        agentId,
        signal: runSignal ?? signal,
        requestBody: run.requestBody(),
        callerCapabilityProjection,
        runFileCodeExecutionContext: requireRunFiles().getCodeExecutionContext(
          agentId ?? '',
          executionContext,
        ),
      });

      logger.debug(`[ON_TOOL_EXECUTE] loaded ${result.loadedTools?.length ?? 0} tools`);
      /** Per-agent narrowed flag (admin capability AND agent.tools
       *  includes execute_code), captured in `agentToolContexts` when
       *  the agent initialized. Falls back to `false` on any stray
       *  ctx miss so a skills-only agent never gains sandbox access
       *  even if capability lookup somehow skips. */
      return deps.enrichLoaded({ result, ctx });
    },
    toolEndCallback,
    /** Bound later by request.js once the authenticated Event Actor owner and
     * generation fence are known. Ordinary background calls remain unchanged. */
    eventActorDetachedAction: {
      reserve: (input) =>
        deps.getDetachedActions()?.reserve(input) ?? Promise.resolve({ status: 'ignored' }),
      markRunning: (input) =>
        deps.getDetachedActions()?.markRunning(input) ?? Promise.resolve(false),
      settle: (input) => deps.getDetachedActions()?.settle(input) ?? Promise.resolve(false),
      wake: (input) => deps.getDetachedActions()?.wake(input) ?? Promise.resolve(),
    },
    persistBackgroundCodeResult: deps.persistBackgroundCodeResult,
    backgroundToolCompletion: {
      ...(run.completionWakeupsEnabled
        ? { preregister: deps.backgroundCompletion.preregister }
        : {}),
      /** Deliveries admitted before wake-ups were disabled still drain and still count. */
      pending: deps.backgroundCompletion.pending,
      persist: deps.backgroundCompletion.persist,
      claim: deps.backgroundCompletion.claim,
      recoverDeadClaim: deps.backgroundCompletion.recoverDeadClaim,
    },
    emitAttachment: deps.emitAttachment,
    emitPtcProgress: deps.emitPtcProgress,
    onSkillResolved: (skill, { agentId }) => {
      if (agentId === run.primaryConfig().id) {
        invokedSkillIdentities.set(skill.id, skill);
      }
    },
    ...deps.skillTools,
    provisionFiles,
  };

  const primeAttachments = createWorkspaceAttachmentPrimer({
    toolContexts: agentToolContexts,
    getProvisionFiles: () => toolExecuteOptions.provisionFiles,
    deps: {
      userId: req.user.id,
      conversationId,
      getAuthHeaders: deps.primer.getAuthHeaders,
      digestFile: deps.primer.digestFile,
      recordImport: deps.primer.recordImport,
      codeApiMaxRetryWaitMs: appConfig?.endpoints?.agents?.codeApiMaxRetryWaitMs,
      timeoutMs: appConfig?.endpoints?.agents?.workspaceAttachments?.timeoutMs,
      concurrency: appConfig?.endpoints?.agents?.workspaceAttachments?.concurrency,
      uploadOrder: isStableContextEnabled(appConfig),
    },
  });

  /**
   * Binds the run's shared files once every agent is initialized, then primes each agent's
   * workspace attachments. Returns the event child activity for the handlers.
   */
  const bindRunFiles = async ({
    agents,
  }: {
    agents: ReadonlyArray<InitializedAgent>;
  }): Promise<{ runFiles: ChatRunFileBindings; eventChildActivity: EventChildActivity | null }> => {
    const primaryConfig = run.primaryConfig();
    const eventTaskId = readChatTurnState(req).task;
    const eventBinding = readEventBinding(req);
    const eventChildActivity =
      eventBinding?.parentConversationId != null &&
      typeof conversationId === 'string' &&
      conversationId !== '' &&
      typeof eventTaskId === 'string' &&
      eventTaskId !== ''
        ? {
            runId: streamId ?? eventTaskId,
            parentRunId: eventBinding.parentConversationId,
            subagentRunId: eventTaskId,
            subagentType: primaryConfig.id,
            subagentAgentId: primaryConfig.id,
            parentAgentId: eventBinding.parentAgentId,
            publish: (event: SubagentUpdateEvent) =>
              deps.publishTaskActivity(conversationId, eventTaskId, event),
          }
        : null;

    const bindings = deps.createRunFiles({
      contexts: agentToolContexts,
      getInputs: () => primaryConfig.currentRequestAttachments,
    });
    runFileBindings = bindings;
    toolExecuteOptions.runFiles = bindings.session;
    toolExecuteOptions.provisionFiles = bindings.wrapProvision(provisionFiles);
    await primeAttachments(agents, { signal });
    return { runFiles: bindings, eventChildActivity };
  };

  return {
    agentToolContexts,
    toolEndCallback,
    resolveMcpServerName,
    endpointTokenConfigByAgentId,
    invokedSkillIdentities,
    toolExecuteOptions,
    primeAttachments,
    bindRunFiles,
  };
}
