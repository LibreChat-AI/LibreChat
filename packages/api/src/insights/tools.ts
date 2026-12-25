import { GraphEvents, Constants as SdkConstants } from '@librechat/agents';
import {
  Tools,
  Constants,
  UNKNOWN_TOOL,
  isMemoryTool,
  isFailedToolOutput,
  parseCommandOutput,
  isMemoryFailureOutput,
} from 'librechat-data-provider';
import type { ToolCallRequest, ToolExecuteResult, EventHandler } from '@librechat/agents';
import type { ToolCause } from 'librechat-data-provider';
import type { TurnUsage } from './record';
import { isInterruptedToolResult } from '~/agents/steering/tools';
import { SEARCH_WORKSPACE_TOOL_NAME } from '~/agents/tools';
import { workspaceCause } from '~/code/workspace';
import { isAbortError } from '~/utils/errors';

const TIMED_OUT =
  /\btimed out\b|\b(?:due to|request) timeout\b|\btimeout of \d+ ?ms exceeded\b|\b(?:ETIMEDOUT|ECONNABORTED)\b/i;
const EMPTY_VALUES = new Set(['', '[]', '{}', 'null', '(No response)']);
/** What our own search tools write when they found nothing. */
const NOTHING_FOUND: Record<string, RegExp | undefined> = {
  [Tools.file_search]: /^No results found\b/,
  [SEARCH_WORKSPACE_TOOL_NAME]: /^No matches found\./,
  [SdkConstants.TOOL_SEARCH]: /^\{\s*"found": 0,|^No tools (?:matched|available to search)\b/m,
};
/** The start of a text holds every sign looked for, so a long one is never scanned whole. */
const HEAD = 2_000;

/** A result that may carry the cause its typed error gave. */
export type CausedResult = Partial<Omit<ToolExecuteResult, 'content'>> & {
  content?: unknown;
  cause?: ToolCause;
};

function textCause(message: string): ToolCause {
  return TIMED_OUT.test(message.slice(0, HEAD)) ? 'timeout' : 'failed';
}

/** Why a call that threw gave no result. */
function errorCause(error: unknown): ToolCause {
  return workspaceCause(error) ?? textCause(error instanceof Error ? error.message : String(error));
}

/** A timeout is a cause; a stop by the user or a message sent meanwhile is not. */
function abortCause(signal: AbortSignal): ToolCause | undefined {
  const { reason } = signal;
  if (!(reason instanceof Error)) return;
  return reason.name === 'TimeoutError' || TIMED_OUT.test(reason.message) ? 'timeout' : undefined;
}

function isEmpty(content: unknown): boolean {
  if (content == null) return true;
  if (Array.isArray(content)) {
    return content.every((part) => part?.type === 'text' && isEmpty(part.text));
  }
  if (typeof content !== 'string') return false;
  return EMPTY_VALUES.has(content.trim());
}

/** An exit code is reported as it is: a search without a match also ends with one. */
function commandCause(output: string): ToolCause | undefined {
  const result = parseCommandOutput(output);
  if (result == null || !result.failed) return;
  if (result.timedOut) return 'timeout';
  return result.outOfMemory ? 'failed' : 'exit';
}

/** Why a tool that ran answered with an error. */
function failureCause({ cause, content, errorMessage }: CausedResult): ToolCause {
  return cause ?? textCause(errorMessage ?? (typeof content === 'string' ? content : ''));
}

function successCause(
  name: string,
  { content, artifact }: CausedResult,
  command: boolean,
): ToolCause | undefined {
  if (command) return typeof content === 'string' ? commandCause(content) : undefined;
  if (isMemoryTool(name) && typeof content === 'string' && isMemoryFailureOutput(name, content)) {
    return 'failed';
  }
  // A search that found nothing may still describe itself in an artifact.
  const nothing = typeof content === 'string' && NOTHING_FOUND[name]?.test(content.slice(0, HEAD));
  return nothing || (artifact == null && isEmpty(content)) ? 'empty' : undefined;
}

interface Call {
  name: string;
  at: Date;
  known: boolean;
  started: boolean;
  command: boolean;
  refused: boolean;
  stopped: boolean;
  reported: boolean;
}

export type CallUsage = NonNullable<ReturnType<typeof createCallUsage>>;

/**
 * Counts how each tool call of one batch ended. Only the tool's name and a fixed cause leave this
 * function, never output, arguments or messages. Absent while usage is not recorded.
 */
export function createCallUsage(
  usage: TurnUsage | undefined,
  requests: readonly ToolCallRequest[],
  signal?: AbortSignal,
) {
  if (!usage) return;
  const calls = new Map<string, Call>();
  for (const { id, name } of requests) {
    calls.set(id, {
      name,
      at: new Date(),
      known: false,
      started: false,
      command: false,
      refused: false,
      stopped: false,
      reported: false,
    });
  }
  const mark = (id: string, facts: Partial<Call>): void => {
    const call = calls.get(id);
    if (call) Object.assign(call, facts);
  };

  function cause(call: Call, result: CausedResult): ToolCause | undefined {
    if (call.refused) return 'unstarted';
    if (result.status !== 'error') return successCause(call.name, result, call.command);
    // A real failure in the same moment as a stop keeps its cause.
    const stopped = call.stopped || !call.started || isInterruptedToolResult(result);
    if (signal?.aborted === true && stopped) return abortCause(signal);
    if (!call.started) return 'unstarted';
    return failureCause(result);
  }

  const report = (result: CausedResult & { toolCallId: string }): void => {
    const call = calls.get(result.toolCallId);
    if (!call || call.reported || call.name === Constants.CHECK_BACKGROUND_TASK) return;
    call.reported = true;
    usage.tool(call.known ? call.name : UNKNOWN_TOOL, cause(call, result));
  };

  return {
    /** The tools that exist. The model made up any other name, so that name is not stored. */
    know(names: Iterable<string>): void {
      const known = new Set(names);
      for (const call of calls.values()) call.known ||= known.has(call.name);
    },
    start: (id: string): void => mark(id, { known: true, started: true }),
    /** An attached-workspace command, the only kind whose exit code can be trusted. */
    command: (id: string): void => mark(id, { command: true }),
    /** Refused with an ordinary answer, for example when no background slot is free. */
    refuse: (id: string): void => mark(id, { refused: true }),
    /** Ended by the stop of its run. */
    stop: (id: string): void => mark(id, { stopped: true }),
    /** A replay of a background call that runs already. */
    skip: (id: string): void => void calls.delete(id),
    report,
    /** The batch broke, for example while its tools were loaded. A call that runs still reports. */
    drop(): void {
      for (const [toolCallId, { started }] of calls) {
        if (!started) report({ toolCallId, status: 'error', content: '' });
      }
    },
    /** A background call was counted when it was sent. Its end adds only a cause. */
    settle(
      id: string,
      execution: Promise<CausedResult>,
      source: () => 'manual' | 'timeout' | 'shutdown' | undefined,
    ): void {
      const call = calls.get(id);
      if (!call) return;
      const { name, at } = call;
      const end = (found?: ToolCause) => usage.settle(name, found, at);
      void execution.then(
        (result) =>
          end(
            result.status === 'error'
              ? failureCause(result)
              : successCause(name, result, call.command),
          ),
        (error) => {
          if (source() === 'timeout') return end('timeout');
          if (source() !== 'manual') end(errorCause(error));
        },
      );
    },
  };
}

const usages = new WeakMap<EventHandler, TurnUsage>();

/** Lets the run find the recorder of its tool handler, for calls the SDK runs itself. */
export function bindToolUsage(handler: EventHandler, usage: TurnUsage | undefined): void {
  if (usage) usages.set(handler, usage);
}

const NOT_STARTED =
  /^(?:Error: (?:Unknown subagent type|Maximum subagent nesting)|Subagent error: (?:Workspace unavailable|Agent not found|Model or provider unavailable|Required tool|Subagent configuration changed|A requested subagent argument|The requested "[^"]*" is |Unable to initialize))/;

/** Whether a subagent's error only says that its run was stopped. */
function isStopped(output: string, { aborted, reason }: AbortSignal): boolean {
  if (!aborted) return false;
  return (
    isAbortError({ message: output }) ||
    (reason instanceof Error && reason.message !== '' && output.includes(reason.message))
  );
}

function subagentCause(output: string): ToolCause | undefined {
  if (output.startsWith('{"status":"rejected"') || NOT_STARTED.test(output)) return 'unstarted';
  if (output.startsWith('Subagent error:') || isFailedToolOutput(output)) return textCause(output);
  return output.trim() === '' || output === 'Task completed' ? 'empty' : undefined;
}

type Handlers = Record<string, EventHandler>;

function isCompletedStep(
  data: unknown,
): data is { result: { tool_call: { name?: string; output?: unknown } } } {
  if (data == null || typeof data !== 'object' || !('result' in data)) return false;
  const { result } = data;
  return (
    result != null && typeof result === 'object' && 'tool_call' in result && !!result.tool_call
  );
}

/** The SDK runs a `subagent` call itself, so its result is seen only when its step completes. */
export function countSubagents(
  handlers: Handlers | undefined,
  execute: EventHandler | undefined,
  signal?: AbortSignal,
): Handlers | undefined {
  const usage = execute && usages.get(execute);
  if (!handlers || !usage) return handlers;

  const count = (data: unknown): void => {
    if (!isCompletedStep(data)) return;
    const { name, output: answer } = data.result.tool_call;
    if (name !== Constants.SUBAGENT) return;
    const output = String(answer ?? '');
    // A declined call was never made.
    if (output.startsWith('Blocked: ')) return;
    usage.tool(
      name,
      signal && isStopped(output, signal) ? abortCause(signal) : subagentCause(output),
    );
  };
  const counted = { ...handlers };
  const completed = handlers[GraphEvents.ON_RUN_STEP_COMPLETED];
  if (completed) {
    counted[GraphEvents.ON_RUN_STEP_COMPLETED] = {
      handle(event, data, metadata, graph) {
        count(data);
        return completed.handle(event, data, metadata, graph);
      },
    };
  }
  const update = handlers[GraphEvents.ON_SUBAGENT_UPDATE];
  if (update) {
    counted[GraphEvents.ON_SUBAGENT_UPDATE] = {
      handle(event, data, metadata, graph) {
        if (data && 'phase' in data && data.phase === 'run_step_completed') count(data.data);
        return update.handle(event, data, metadata, graph);
      },
    };
  }
  return counted;
}

/** The end of a background subagent, whose call was counted when it was sent. */
export function settleSubagent(
  usage: TurnUsage | undefined,
  execution: Promise<{ content: string }>,
  { signal, started }: { signal: AbortSignal; started: () => boolean },
): void {
  if (!usage) return;
  const at = new Date();
  const end = (cause?: ToolCause) => usage.settle(Constants.SUBAGENT, cause, at);
  void execution.then(
    ({ content }) => {
      const cause = subagentCause(content);
      end(cause && signal.aborted ? abortCause(signal) : cause);
    },
    (error) => {
      if (signal.aborted) return end(abortCause(signal));
      end(started() ? (subagentCause(String(error?.message)) ?? 'failed') : 'unstarted');
    },
  );
}
