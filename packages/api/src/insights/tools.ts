import { GraphEvents, GraphNodeKeys, Constants as SdkConstants } from '@librechat/agents';
import {
  StepEvents,
  Tools,
  Constants,
  UNKNOWN_TOOL,
  isMemoryTool,
  isEphemeralAgentId,
  isFailedToolOutput,
  parseCommandOutput,
  isBlockedToolOutput,
  isMemoryFailureOutput,
} from 'librechat-data-provider';
import type { EventHandler, ToolExecuteResult, ToolExecuteBatchRequest } from '@librechat/agents';
import type { ToolCause, ToolFault, ToolRatingEvent } from 'librechat-data-provider';
import type { RatedCall } from '~/agents/rating/evidence';
import type { ToolRater } from '~/agents/rating/rater';
import type { EndedCall, TurnUsage } from './record';
import type { ActionFailure } from '~/actions/save';
import { isInterruptedToolResult } from '~/agents/steering/tools';
import { isAbortError, isOwnedAbortError } from '~/utils/errors';
import { SEARCH_WORKSPACE_TOOL_NAME } from '~/agents/tools';
import { isToolRefusalError } from '~/tools/approval';
import { observeActionFailure } from '~/actions/save';
import { isMCPToolResultError } from '~/mcp/status';
import { workspaceCause } from '~/code/workspace';
import { readFault } from './faults';

const TIMED_OUT =
  /\btimed out\b|\b(?:due to|request) timeout\b|\btimeout of \d+ ?ms exceeded\b|\b(?:ETIMEDOUT|ECONNABORTED)\b/i;
const EMPTY_VALUES = new Set(['', '[]', '{}', 'null', '(No response)']);
/** What our own search tools write when they found nothing. */
const NOTHING_FOUND = new Map<string, RegExp>([
  [Tools.file_search, /^No results found\b/],
  [Tools.web_search, /^\s*$/],
  [SEARCH_WORKSPACE_TOOL_NAME, /^No matches found\./],
  [SdkConstants.TOOL_SEARCH, /^\{\s*"found": 0,|^No tools (?:matched|available to search)\b/m],
]);
/** How the SDK's search tools say in an ordinary answer that they failed. */
const SEARCH_FAILED = new Map<string, RegExp>([
  [Tools.web_search, /^Search failed: /],
  [SdkConstants.TOOL_SEARCH, /^Tool search failed: /],
]);
/** The start of a text holds every sign looked for, so a long one is never scanned whole. */
const HEAD = 2_000;

/** A result that may carry the cause and fault its typed error gave. */
export type CausedResult = Partial<Omit<ToolExecuteResult, 'content'>> & {
  content?: unknown;
  cause?: ToolCause;
  fault?: ToolFault;
};

function textCause(message: string): ToolCause {
  return TIMED_OUT.test(message.slice(0, HEAD)) ? 'timeout' : 'failed';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why a call that threw gave no result. */
function errorCause(error: unknown): ToolCause {
  return workspaceCause(error) ?? textCause(errorText(error));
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

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part?.type === 'text' ? String(part.text) : '')).join('\n');
}

/** Why a tool that ran answered with an error. */
function failureCause({ cause, content, errorMessage }: CausedResult): ToolCause {
  return cause ?? textCause(errorMessage ?? contentText(content));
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
  const head = typeof content === 'string' ? content.slice(0, HEAD) : undefined;
  if (head != null && SEARCH_FAILED.get(name)?.test(head)) return textCause(head);
  // A search that found nothing may still describe itself in an artifact.
  const nothing = head != null && NOTHING_FOUND.get(name)?.test(head);
  return nothing || (artifact == null && isEmpty(content)) ? 'empty' : undefined;
}

/** How a call ended. `call` is absent for one whose agent is not known, such as a subagent's. */
interface Ending {
  cause?: ToolCause;
  call?: EndedCall;
}

/** How the calls of a run ended, by the step of each call, until that step closes. */
type Endings = Map<string, Ending>;

/** A step shows one call, so one that made several keeps no cause. */
function keep(endings: Endings, stepId: string | undefined, ending: Ending): void {
  if (stepId) endings.set(stepId, endings.has(stepId) ? {} : ending);
}

interface Call {
  name: string;
  stepId?: string;
  at: Date;
  known: boolean;
  started: boolean;
  command: boolean;
  refused: boolean;
  stopped: boolean;
  reported: boolean;
}

/** What is known of the calls of one run. `usage` is absent while usage is not recorded. */
export interface CallTrack {
  endings: Endings;
  usage?: TurnUsage;
}

/**
 * Finds out how each tool call of one batch ended, for the chat and for the usage counts. Only the
 * tool's name, its agent and the names of fixed lists leave this function, never output, arguments
 * or messages.
 */
export function trackCalls(
  { endings, usage }: CallTrack,
  { toolCalls, agentId, signal }: Pick<ToolExecuteBatchRequest, 'toolCalls' | 'agentId' | 'signal'>,
) {
  const calls = new Map<string, Call>();
  for (const { id, name, stepId } of toolCalls) {
    calls.set(id, {
      name,
      stepId,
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
    if (result.status !== 'error') {
      return result.cause ?? successCause(call.name, result, call.command);
    }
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
    const found = cause(call, result);
    const name = call.known ? call.name : UNKNOWN_TOOL;
    keep(endings, call.stepId, { cause: found, call: { name, agentId, at: new Date() } });
    usage?.tool(name, found, {
      agentId,
      fault: result.fault ?? readFault(found, result.errorMessage ?? result.content),
    });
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
    report: (result: CausedResult & { toolCallId: string }): void => report(result),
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
      failure?: () => Pick<CausedResult, 'cause' | 'fault'> | undefined,
    ): void {
      const call = calls.get(id);
      if (!call || !usage) return;
      const { name, at } = call;
      const end = (found?: ToolCause, text?: unknown, fault?: ToolFault) =>
        usage.settle(name, found, at, { agentId, fault: fault ?? readFault(found, text) });
      void execution.then(
        (result) => {
          const observed = failure?.();
          const merged = observed ? { ...result, ...observed } : result;
          end(
            merged.status === 'error'
              ? failureCause(merged)
              : (merged.cause ?? successCause(name, merged, call.command)),
            merged.errorMessage ?? merged.content,
            merged.fault,
          );
        },
        (error) => {
          if (source() === 'timeout') return end('timeout');
          if (source() !== 'manual') end(errorCause(error), errorText(error));
        },
      );
    },
  };
}

/** Counts inner tool calls invoked by a programmatic tool-calling run for the executing agent. */
export interface ProgramCallTracker {
  refused(name: string, excluded?: boolean): void;
  run<T>(
    name: string,
    invoke: () => Promise<T>,
    options?: { excluded?: boolean; contentAndArtifact?: boolean },
  ): Promise<T>;
}

function isToolMessageLike(value: unknown): value is {
  status?: 'success' | 'error';
  content?: unknown;
  artifact?: unknown;
} {
  return (
    value != null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'content' in value &&
    ('status' in value || 'tool_call_id' in value)
  );
}

function normalizeProgramResult(value: unknown, contentAndArtifact: boolean): CausedResult {
  if (Array.isArray(value) && value.length === 2) {
    const [head, artifact] = value;
    if (isToolMessageLike(head)) {
      return {
        status: head.status === 'error' ? 'error' : 'success',
        content: head.content,
        artifact: head.artifact ?? artifact,
      };
    }
    if (isMCPToolResultError(value)) {
      return { status: 'error', content: head, artifact };
    }
    if (contentAndArtifact) {
      return { status: 'success', content: head, artifact };
    }
  }
  if (isToolMessageLike(value)) {
    return {
      status: value.status === 'error' ? 'error' : 'success',
      content: value.content,
      artifact: value.artifact,
    };
  }
  return { status: 'success', content: value };
}

/**
 * Creates a usage recorder for inner calls made inside a program (`run_tools_with_bash` or
 * `run_tools_with_code`). Returns `undefined` when usage recording is off.
 */
export function createProgramCallTracker(
  usage: TurnUsage | undefined,
  agentId?: string,
  signal?: AbortSignal,
): ProgramCallTracker | undefined {
  if (!usage) return;
  return {
    refused(name: string, excluded = false): void {
      usage.tool(excluded ? UNKNOWN_TOOL : name, 'unstarted', { agentId });
    },
    async run<T>(
      name: string,
      invoke: () => Promise<T>,
      { excluded = false, contentAndArtifact = false } = {},
    ): Promise<T> {
      const storedName = excluded ? UNKNOWN_TOOL : name;
      try {
        let failure: ActionFailure | undefined;
        const value = await observeActionFailure(invoke, (found) => {
          failure = found;
        });
        const normalized = normalizeProgramResult(value, contentAndArtifact);
        const found =
          normalized.status === 'error'
            ? failureCause(normalized)
            : (failure?.cause ?? successCause(name, normalized, false));
        const fault =
          failure?.fault ?? readFault(found, normalized.errorMessage ?? normalized.content);
        usage.tool(storedName, found, { agentId, fault });
        return value;
      } catch (error) {
        if (isToolRefusalError(error)) {
          usage.tool(storedName, 'unstarted', { agentId });
        } else if (isOwnedAbortError(error, signal)) {
          usage.tool(storedName, abortCause(signal!), { agentId });
        } else {
          const found = errorCause(error);
          usage.tool(storedName, found, { agentId, fault: readFault(found, errorText(error)) });
        }
        throw error;
      }
    },
  };
}

const tracks = new WeakMap<EventHandler, CallTrack>();

/** Lets the run find what its tool handler learned about the calls. */
export function bindCallTrack(handler: EventHandler, track: CallTrack): void {
  tracks.set(handler, track);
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

/** The SDK does not know this event, so its own type of a handler has no payload for it. */
interface RatingHandler {
  handle(event: string, data: Data | ToolRatingEvent, ...rest: Rest): void | Promise<void>;
}
type HandlerArgs = Parameters<EventHandler['handle']>;
type Data = HandlerArgs[1];
type Rest = [HandlerArgs[2], HandlerArgs[3]];

function isCompletedStep(
  data: unknown,
): data is { result: { id?: string; tool_call: Partial<Omit<RatedCall, 'stepId'>> } } {
  if (data == null || typeof data !== 'object' || !('result' in data)) return false;
  const { result } = data;
  return (
    result != null && typeof result === 'object' && 'tool_call' in result && !!result.tool_call
  );
}

function isClosedStep(data: unknown): data is { id: string } {
  return data != null && typeof data === 'object' && 'id' in data && typeof data.id === 'string';
}

function savedCaller(id: unknown): string | undefined {
  return typeof id === 'string' && id !== '' && !isEphemeralAgentId(id) ? id : undefined;
}

function metadataAgentId(metadata: unknown): string | undefined {
  if (metadata == null || typeof metadata !== 'object') return;
  for (const key of ['executingAgentId', 'agentId', 'agent_id'] as const) {
    const found = savedCaller(Reflect.get(metadata, key));
    if (found) return found;
  }
  const node = Reflect.get(metadata, 'langgraph_node');
  if (typeof node !== 'string') return;
  if (node.startsWith(GraphNodeKeys.TOOLS)) {
    return savedCaller(node.slice(GraphNodeKeys.TOOLS.length));
  }
  if (node.startsWith(GraphNodeKeys.AGENT)) {
    return savedCaller(node.slice(GraphNodeKeys.AGENT.length));
  }
}

/**
 * Adds the cause of a call to the event that closes its step, which the chat, a stored message and
 * the Agents API all read. The SDK runs a `subagent` call itself, so how that one ended is seen
 * only when its step completes. A call that gave a result is then rated, if the run has a rater.
 * The rating event is LibreChat's own: its handler stays here, since a remote SDK runtime refuses a
 * run that names an event it does not know.
 */
export function reportCauses(
  given: Handlers | undefined,
  execute: EventHandler | undefined,
  signal?: AbortSignal,
  rater?: ToolRater,
): Handlers | undefined {
  if (!given) return;
  const { [StepEvents.ON_TOOL_RATING]: own, ...handlers } = given;
  const track = execute && tracks.get(execute);
  if (!track) return handlers;
  const { endings, usage } = track;

  const complete = (data: unknown, callerId?: string): void => {
    if (!isCompletedStep(data)) return;
    const { id, tool_call } = data.result;
    const { name, output: answer } = tool_call;
    if (name !== Constants.SUBAGENT) return;
    const output = String(answer ?? '');
    // A declined call was never made.
    if (isBlockedToolOutput(output)) return;
    const cause = signal && isStopped(output, signal) ? abortCause(signal) : subagentCause(output);
    const agentId = savedCaller(callerId);
    const call: EndedCall | undefined =
      agentId != null ? { name: String(name), agentId, at: new Date() } : undefined;
    keep(endings, id, { cause, ...(call != null && { call }) });
    usage?.tool(
      String(name),
      cause,
      agentId != null ? { agentId, fault: readFault(cause, output) } : undefined,
    );
  };
  const rating: RatingHandler | undefined = own;
  /** The results to rate, by step, until that step closes. */
  const results = new Map<string, RatedCall | undefined>();
  const collect = (data: unknown): void => {
    if (!rater || !rating || !isCompletedStep(data)) return;
    const { id: stepId, tool_call } = data.result;
    const { name } = tool_call;
    if (!stepId || !name) return;
    results.set(stepId, results.has(stepId) ? undefined : { ...tool_call, name, stepId });
  };
  /** Follows the close of the step, so neither the run nor the model's next turn waits for it. */
  const rate = (result: RatedCall, call: Ending['call'], ...rest: Rest): void => {
    void rater?.rate(result, (found) => {
      if (call) usage?.rating(call, found);
      return rating?.handle(
        StepEvents.ON_TOOL_RATING,
        { id: result.stepId, rating: found },
        ...rest,
      );
    });
  };
  const close = <T>(data: T): T => {
    if (!isClosedStep(data)) return data;
    const cause = endings.get(data.id)?.cause;
    endings.delete(data.id);
    return cause ? { ...data, cause } : data;
  };
  const reporting = { ...handlers };
  const completed = handlers[GraphEvents.ON_RUN_STEP_COMPLETED];
  if (completed) {
    reporting[GraphEvents.ON_RUN_STEP_COMPLETED] = {
      handle(event, data, metadata, graph) {
        complete(data, metadataAgentId(metadata));
        collect(data);
        return completed.handle(event, data, metadata, graph);
      },
    };
  }
  const closed = handlers[GraphEvents.ON_RUN_STEP_CLOSED];
  if (closed) {
    reporting[GraphEvents.ON_RUN_STEP_CLOSED] = {
      async handle(event, data, metadata, graph) {
        const id = isClosedStep(data) ? data.id : '';
        const result = results.get(id);
        results.delete(id);
        const ending = endings.get(id);
        await closed.handle(event, close(data), metadata, graph);
        /** A call without a cause gave a result, and only a result can be rated. */
        if (result && ending && !ending.cause) rate(result, ending.call, metadata, graph);
      },
    };
  }
  const update = handlers[GraphEvents.ON_SUBAGENT_UPDATE];
  if (update) {
    reporting[GraphEvents.ON_SUBAGENT_UPDATE] = {
      handle(event, data, metadata, graph) {
        if (!data || !('phase' in data)) return update.handle(event, data, metadata, graph);
        if (data.phase === 'run_step_completed') {
          complete(
            data.data,
            savedCaller('memberAgentId' in data ? data.memberAgentId : undefined) ??
              savedCaller('subagentAgentId' in data ? data.subagentAgentId : undefined),
          );
        }
        const step = data.phase === 'run_step_closed' ? close(data.data) : data.data;
        const seen = step === data.data ? data : { ...data, data: step };
        return update.handle(event, seen, metadata, graph);
      },
    };
  }
  return reporting;
}

/** The end of a background subagent, whose call was counted when it was sent. */
export function settleSubagent(
  usage: TurnUsage | undefined,
  execution: Promise<{ content: string }>,
  { signal, started, agentId }: { signal: AbortSignal; started: () => boolean; agentId?: string },
): void {
  if (!usage) return;
  const at = new Date();
  const caller = savedCaller(agentId);
  const end = (cause?: ToolCause, text?: unknown) =>
    usage.settle(
      Constants.SUBAGENT,
      cause,
      at,
      caller != null ? { agentId: caller, fault: readFault(cause, text) } : undefined,
    );
  void execution.then(
    ({ content }) => {
      const cause = subagentCause(content);
      end(cause && signal.aborted ? abortCause(signal) : cause, content);
    },
    (error) => {
      if (signal.aborted) return end(abortCause(signal));
      const text = String(error?.message);
      end(started() ? (subagentCause(text) ?? 'failed') : 'unstarted', text);
    },
  );
}
