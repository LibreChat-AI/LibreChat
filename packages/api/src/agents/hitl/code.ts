import { Constants, GraphEvents } from '@librechat/agents';
import type {
  EventHandler,
  HookRegistry,
  ToolExecuteBatchRequest,
  ProgrammaticHookContext,
} from '@librechat/agents';

/** A batch that carries the run's rules for the tools its code may call. */
export interface CodeToolBatch extends ToolExecuteBatchRequest {
  codeRules?: ProgrammaticHookContext;
}

const runsCode = ({ name }: { name: string }): boolean =>
  name === Constants.BASH_PROGRAMMATIC_TOOL_CALLING || name === Constants.PROGRAMMATIC_TOOL_CALLING;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/**
 * Holds tools that code calls to the rules of the run. The run checks a tool the model calls before
 * it reaches the host, but of a program it sees only the call that starts it. The program's own
 * calls are made by the host, which hands these rules to the sandbox tool. That covers subagents
 * too: they share the host's handler.
 *
 * Code cannot wait for a person, so a tool the rules would ask about is refused. `asks` says that
 * the run can put a question, and then a rule that fails refuses the call instead of passing it.
 * Called once every rule of the run is registered: a run without any keeps its own handler.
 */
export function applyRulesToCode(
  handlers: Record<string, EventHandler> | undefined,
  registry: HookRegistry | undefined,
  asks: boolean,
): Record<string, EventHandler> | undefined {
  const execute = handlers?.[GraphEvents.ON_TOOL_EXECUTE];
  if (!execute || !registry?.hasHookFor('PreToolUse')) return handlers;
  return {
    ...handlers,
    [GraphEvents.ON_TOOL_EXECUTE]: {
      handle(event, data: ToolExecuteBatchRequest, metadata, graph) {
        if (!data.toolCalls.some(runsCode)) {
          return execute.handle(event, data, metadata, graph);
        }
        const batch: CodeToolBatch = {
          ...data,
          codeRules: {
            registry,
            runId: text(data.configurable?.run_id) ?? text(data.metadata?.run_id) ?? '',
            denyOnHookError: asks,
            threadId: text(data.configurable?.thread_id),
            executingAgentId: data.agentId,
            executionContext: data.executionContext,
            /** Marks a call as a subagent's, as the run itself does. */
            ...(data.executionContext && { agentId: data.agentId }),
          },
        };
        return execute.handle(event, batch, metadata, graph);
      },
    },
  };
}
