import { Constants } from 'librechat-data-provider';
import type {
  Usage,
  Response,
  OutputItem,
  UsageTotals,
  ResponseError,
  IncompleteDetails,
} from './types';
import type { EarlyEnding } from '../remote/ending';
import type { ResponseAggregator } from './service';
import {
  composeResponseCalls,
  composeResponseUsage,
  composeResponseSummary,
  composeResponseReasoning,
  composeResponseSubagents,
} from './projectionState';
import {
  responseCacheReset,
  responseContextMeta,
  responsePrivateReasoning,
  responseToolRound,
} from './types';
import { combineResponseAccounting } from './accounting';
import { joinAnswer } from '~/agents/remote/preview';

/** The answer text of a Response: each assistant message, which a tool call ends, is a paragraph. */
export function responseOutputText(response: Pick<Response, 'output'>): string {
  let text = '';
  for (const item of response.output) {
    if (item.type !== 'message' || item.role !== 'assistant') continue;
    let segment = '';
    for (const content of item.content) {
      if (content.type === 'output_text') segment += content.text;
    }
    text = joinAnswer(text, segment);
  }
  return text;
}

/** Leaves out the calls without a result, so no caller takes one for a call to run.
 *  `finished`: the calls that had a result when a Stop arrived. The SDK answers the ones it
 *  interrupts with an error text of its own, which is not a result. */
export function withoutOpenCalls(
  output: OutputItem[],
  finished?: ReadonlySet<string>,
): OutputItem[] {
  const answered = new Set<string>();
  for (const item of output)
    if (item.type === 'function_call_output' && finished?.has(item.call_id) !== false)
      answered.add(item.call_id);
  return output.filter(
    (item) =>
      (item.type !== 'function_call' && item.type !== 'function_call_output') ||
      answered.has(item.call_id),
  );
}

/** What a stopped run leaves behind: its text and finished calls, the item it was cut in marked
 *  `incomplete`. */
export function stoppedOutput(output: OutputItem[], finished?: ReadonlySet<string>): OutputItem[] {
  const last = output[output.length - 1];
  return withoutOpenCalls(output, finished).flatMap((item): OutputItem[] => {
    if (item.type === 'function_call' || item.type === 'function_call_output') return [item];
    if (item.type === 'message' && item.content.length === 0) return [];
    return [item === last ? { ...item, status: 'incomplete' } : item];
  });
}

/** A response as a Stop ends it, with the output it left behind. Private reasoning is dropped: it
 *  belongs to calls that may be gone. */
export function stoppedResponse(
  response: Response,
  output: OutputItem[],
): Response & { status: 'cancelled' } {
  return {
    ...response,
    output,
    status: 'cancelled',
    completed_at: Math.floor(Date.now() / 1000),
    required_action: undefined,
    error: null,
    [responsePrivateReasoning]: undefined,
  };
}

/** A response as a failure ends it, with the output it left behind, like that of a Stop. */
export function failedResponse(
  response: Response,
  output: OutputItem[],
  error: ResponseError,
): Response & { status: 'failed' } {
  return { ...stoppedResponse(response, output), status: 'failed', error };
}

const INCOMPLETE_REASONS: Record<EarlyEnding, IncompleteDetails['reason']> = {
  length: 'max_output_tokens',
  step_limit: 'max_tool_calls',
  content_filter: 'content_filter',
};

/** The response of a run that ended early: what it wrote, with the item it was cut in marked. */
export function incompleteResponse(response: Response, ending: EarlyEnding): Response {
  return {
    ...response,
    output: stoppedOutput(response.output),
    status: 'incomplete',
    completed_at: null,
    incomplete_details: { reason: INCOMPLETE_REASONS[ending] },
  };
}

/** The finish reason of the message that stores a response, in the words of web chat. */
export function storedFinishReason({
  status,
  incomplete_details: details,
}: Pick<Response, 'status' | 'incomplete_details'>): string {
  if (status === 'completed') return 'stop';
  if (status !== 'incomplete') return status;
  if (details?.reason === 'max_tool_calls') return String(Constants.TOOL_CALL_LIMIT_FINISH_REASON);
  if (details?.reason === 'content_filter') return String(Constants.CONTENT_FILTER_FINISH_REASON);
  return 'length';
}

/** The output a run had saved when it paused, for a run that is stopped instead of resumed. */
export function pausedOutput(partialResponseJSON: string | undefined): OutputItem[] {
  if (!partialResponseJSON) return [];
  try {
    const partial: Partial<Response> | null = JSON.parse(partialResponseJSON);
    return Array.isArray(partial?.output) ? stoppedOutput(partial.output) : [];
  } catch {
    return [];
  }
}

/** Restore tool state only; prior text/reasoning and item IDs remain immutable in the saved prefix. */
export function seedResponseAggregator(aggregator: ResponseAggregator, previous: Response): void {
  for (const item of previous.output) {
    if (item.type === 'function_call')
      aggregator.toolCalls.set(item.call_id, {
        id: item.call_id,
        name: item.name,
        arguments: item.arguments,
        roundId: item[responseToolRound],
      });
    else if (item.type === 'function_call_output')
      aggregator.toolOutputs.set(item.call_id, item.output);
  }
}

function add(left: number, right: number): number {
  const result = left + right;
  if (
    !Number.isSafeInteger(left) ||
    left < 0 ||
    !Number.isSafeInteger(right) ||
    right < 0 ||
    !Number.isSafeInteger(result)
  )
    throw new Error('Response segment usage is invalid');
  return result;
}

function totals(left: UsageTotals, right: UsageTotals): UsageTotals {
  return {
    input_tokens: add(left.input_tokens, right.input_tokens),
    output_tokens: add(left.output_tokens, right.output_tokens),
    total_tokens: add(left.total_tokens, right.total_tokens),
  };
}

function usage(left: Usage | null, right: Usage | null): Usage | null {
  if (!left || !right) return null;
  return {
    ...totals(left, right),
    input_tokens_details: {
      cached_tokens: add(
        left.input_tokens_details.cached_tokens,
        right.input_tokens_details.cached_tokens,
      ),
    },
    output_tokens_details: {
      reasoning_tokens: add(
        left.output_tokens_details.reasoning_tokens,
        right.output_tokens_details.reasoning_tokens,
      ),
    },
    ...(left.primary && right.primary ? { primary: totals(left.primary, right.primary) } : {}),
    ...(left.subagent && right.subagent ? { subagent: totals(left.subagent, right.subagent) } : {}),
  };
}

function callKey(item: OutputItem): string | undefined {
  return item.type === 'function_call' || item.type === 'function_call_output'
    ? `${item.type}:${item.call_id}`
    : undefined;
}

/** What either part of a paused run went without, each agent's server once. */
function composeResponseMCP(previous: Response, current: Response, result: Response): void {
  if (!previous.mcp?.length) return;
  const key = ({ agentId, server }: NonNullable<Response['mcp']>[number]) =>
    JSON.stringify([agentId, server]);
  const later = new Set(current.mcp?.map(key));
  result.mcp = [...previous.mcp.filter((item) => !later.has(key(item))), ...(current.mcp ?? [])];
}

/** Compose a new provider segment once with its saved prefix; never send old usage back to billing. */
export function combineResponseSegments(
  previous: Response,
  current: Response,
  segmentId: string,
): Response {
  if (previous.id !== current.id || previous.model !== current.model || !segmentId)
    throw new Error('Response segment identity changed');
  const output = [...previous.output];
  const calls = new Map<string, number>();
  const ids = new Set<string>();
  for (let index = 0; index < output.length; index++) {
    const item = output[index];
    ids.add(item.id);
    const key = callKey(item);
    if (key) calls.set(key, index);
  }
  for (const item of current.output) {
    const key = callKey(item);
    const index = key == null ? undefined : calls.get(key);
    if (index != null) {
      const prior = output[index];
      if (
        prior.type === 'function_call_output' &&
        item.type === 'function_call_output' &&
        prior.output !== item.output
      )
        throw new Error('Response tool result changed across segments');
      output[index] = {
        ...item,
        id: prior.id,
        ...(prior.type === 'function_call' &&
        item.type === 'function_call' &&
        prior[responseToolRound]
          ? { [responseToolRound]: prior[responseToolRound] }
          : {}),
      };
      continue;
    }
    if (
      item.type === 'message' &&
      item.role === 'assistant' &&
      item.content.length === 0 &&
      output.length > 0
    )
      continue;
    const id = ids.has(item.id) ? `${item.id}_${segmentId}` : item.id;
    if (ids.has(id)) throw new Error('Response segment item identity collided');
    if (key) calls.set(key, output.length);
    output.push({ ...item, id });
    ids.add(id);
  }
  const result = {
    ...current,
    created_at: previous.created_at,
    output,
    usage: usage(previous.usage, current.usage),
    accounting: combineResponseAccounting(previous.accounting, current.accounting),
  };
  composeResponseReasoning(previous, current, result);
  composeResponseSummary(previous, current, result);
  composeResponseSubagents(previous, current, result);
  composeResponseCalls(previous, current, result);
  composeResponseUsage(previous, current, result);
  composeResponseMCP(previous, current, result);
  /** The later part started from the state of the one before it. */
  const contextMeta = current[responseContextMeta] ?? previous[responseContextMeta];
  if (contextMeta) result[responseContextMeta] = contextMeta;
  const cacheReset = previous[responseCacheReset];
  if (cacheReset) result[responseCacheReset] = cacheReset;
  return result;
}
