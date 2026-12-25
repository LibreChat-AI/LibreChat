import type { SubagentExecutionContext } from '@librechat/agents';
import type { Agent } from 'librechat-data-provider';
import type { ToolDispatchOptions } from './turnContext/tools';
import type { ToolBatchLoader } from '~/protection/calculator';
import type { CodeExecutionContext } from './execution';
import type { InitializedAgent } from './initialize';
import { isGivenTool, splitUngivenTools } from '~/tools/scope';

type LoadedBatch = Awaited<ReturnType<ToolBatchLoader>>;

/** What an agent's preparation found out about its tools, needed again to run one of them. */
export type PreparedTools = Pick<
  InitializedAgent,
  | 'toolRegistry'
  | 'tool_resources'
  | 'actionsEnabled'
  | 'userMCPAuthMap'
  | 'intentToolNames'
  | 'mcpAvailableTools'
  | 'backgroundToolNames'
  | 'requestScopedConnections'
  | 'accessibleMcpServerNames'
>;

/** What a run keeps of an agent for the tools that the model calls. */
export interface AgentToolContext extends Partial<PreparedTools> {
  agent?: Agent;
  /** What the agent's model was offered, which an agent without tools of its own has too. */
  toolDefinitions?: InitializedAgent['toolDefinitions'];
  /** The agent's dispatcher policy when it reaches deferred tools through the SDK's dispatcher. */
  toolDispatch?: ToolDispatchOptions;
}

/** One batch of tools to load, with what the agent that called them was given. */
export interface ToolBatch<TContext extends AgentToolContext> extends Partial<PreparedTools> {
  toolNames: string[];
  agent?: Agent;
  toolDispatch?: ToolDispatchOptions;
  signal?: AbortSignal;
  callerCapabilityProjection?: Parameters<ToolBatchLoader>[3];
  provisionContext: TContext;
  provisionContexts: ReadonlyMap<string, TContext>;
  /** The code session of an agent that works on shared files, in place of its usual one. */
  runFileCodeExecutionContext?: CodeExecutionContext;
}

export interface ToolBatchHost<TContext extends AgentToolContext> {
  contexts: ReadonlyMap<string, TContext>;
  /** The context of the agent that called the tools. Throws when the call may not go on. */
  getContext: (agentId?: string, execution?: SubagentExecutionContext) => TContext;
  getFileSession: (
    agentId?: string,
    execution?: SubagentExecutionContext,
  ) => CodeExecutionContext | undefined;
  load: (batch: ToolBatch<TContext>) => Promise<LoadedBatch>;
  /** Narrows a loaded batch to what the agent may run. */
  enrich: (input: { result: LoadedBatch; ctx: TContext }) => LoadedBatch | Promise<LoadedBatch>;
}

/**
 * Loads the tools of a batch for the agent that called them, for every entry point. What an agent
 * was given when it was set up reaches the host's loader here and nowhere else, so that a tool
 * finds the same agent, sign-ins and files however the run was started. A tool the agent was not
 * given is not loaded, and is reported as `refused`.
 */
export function createBatchLoader<TContext extends AgentToolContext>({
  contexts,
  getContext,
  getFileSession,
  load,
  enrich,
}: ToolBatchHost<TContext>): ToolBatchLoader {
  const loader: ToolBatchLoader = async (
    toolNames,
    agentId,
    _configurable,
    projection,
    signal,
    execution,
  ) => {
    const ctx = getContext(agentId, execution);
    const scope = splitUngivenTools(toolNames, ctx);
    const result = await load({
      signal,
      toolNames: scope.toolNames,
      agent: ctx.agent,
      provisionContext: ctx,
      provisionContexts: contexts,
      toolRegistry: ctx.toolRegistry,
      tool_resources: ctx.tool_resources,
      actionsEnabled: ctx.actionsEnabled,
      userMCPAuthMap: ctx.userMCPAuthMap,
      intentToolNames: ctx.intentToolNames,
      mcpAvailableTools: ctx.mcpAvailableTools,
      callerCapabilityProjection: projection,
      backgroundToolNames: ctx.backgroundToolNames,
      requestScopedConnections: ctx.requestScopedConnections,
      accessibleMcpServerNames: ctx.accessibleMcpServerNames,
      toolDispatch: ctx.toolDispatch,
      runFileCodeExecutionContext: getFileSession(agentId, execution),
    });
    const enriched = await enrich({ result, ctx });
    return scope.refused ? { ...enriched, refused: scope.refused } : enriched;
  };
  loader.given = (toolNames, agentId, execution) => {
    try {
      const ctx = getContext(agentId, execution);
      return toolNames.filter((name) => isGivenTool(name, ctx));
    } catch {
      // Loading the batch meets the same refusal and reports it.
      return [];
    }
  };
  return loader;
}
