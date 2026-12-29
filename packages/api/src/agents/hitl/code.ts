import { Constants, GraphEvents } from '@librechat/agents';
import type {
  EventHandler,
  HookRegistry,
  InjectedMessage,
  ToolExecuteResult,
  ToolExecuteBatchRequest,
  ProgrammaticHookContext,
} from '@librechat/agents';

/** A batch that carries the run's rules for the tools its code may call. */
export interface CodeToolBatch extends ToolExecuteBatchRequest {
  /** The rules for one program, by the id of the call that starts it. */
  codeRules?: (callId: string) => ProgrammaticHookContext;
}

/** What the run can hold a call to, or tell about it. The end of a batch is the run's own. */
const EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied'] as const;

const runsCode = ({ name }: { name: string }): boolean =>
  name === Constants.BASH_PROGRAMMATIC_TOOL_CALLING || name === Constants.PROGRAMMATIC_TOOL_CALLING;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

function addNotes(result: ToolExecuteResult, notes: Map<string, Set<string>>): ToolExecuteResult {
  const said = notes.get(result.toolCallId);
  if (!said) return result;
  const note: InjectedMessage = {
    role: 'system',
    source: 'hook',
    content: [...said].join('\n\n'),
  };
  return { ...result, injectedMessages: [...(result.injectedMessages ?? []), note] };
}

/**
 * Holds tools that code calls to the rules of the run. The run checks a tool the model calls before
 * it reaches the host, but of a program it sees only the call that starts it. The program's own
 * calls are made by the host, which hands these rules to the sandbox tool. That covers subagents
 * too: they share the host's handler.
 *
 * What a hook has to say to the model about such a call goes to it with the result of the program.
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
  if (!execute || !registry || !EVENTS.some((event) => registry.hasHookFor(event))) return handlers;
  return {
    ...handlers,
    [GraphEvents.ON_TOOL_EXECUTE]: {
      handle(event, data: ToolExecuteBatchRequest, metadata, graph) {
        if (!data.toolCalls.some(runsCode)) {
          return execute.handle(event, data, metadata, graph);
        }
        const rules: ProgrammaticHookContext = {
          registry,
          runId: text(data.configurable?.run_id) ?? text(data.metadata?.run_id) ?? '',
          denyOnHookError: asks,
          threadId: text(data.configurable?.thread_id),
          executingAgentId: data.agentId,
          executionContext: data.executionContext,
          /** Marks a call as a subagent's, as the run itself does. */
          ...(data.executionContext && { agentId: data.agentId }),
        };
        const notes = new Map<string, Set<string>>();
        const batch: CodeToolBatch = {
          ...data,
          codeRules: (callId) => ({
            ...rules,
            onAdditionalContexts(contexts) {
              const said = notes.get(callId) ?? new Set();
              contexts.forEach((context) => said.add(context));
              notes.set(callId, said);
            },
          }),
          resolve: (results) => data.resolve(results.map((result) => addNotes(result, notes))),
        };
        return execute.handle(event, batch, metadata, graph);
      },
    },
  };
}
