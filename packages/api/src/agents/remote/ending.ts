import type { ModelCallMetadata, ModelOutputWithFinishReason } from '../truncation';
import type { ModelOutputWithRefusal } from '../refusal';
import {
  hasToolCalls,
  isUnseenCall,
  getModelCallEnding,
  isOutputTruncationError,
} from '../truncation';
import { getModelRefusalInfo } from '../refusal';
import { isStepLimitError } from '../errors';

/** Why a run stopped before it was done, without anything having gone wrong: its agent used up its
 *  steps, the model its output tokens, or the provider withheld the rest. */
export type EarlyEnding = 'step_limit' | 'length' | 'content_filter';

export type ModelOutput = ModelOutputWithFinishReason &
  ModelOutputWithRefusal<{ stop_reason?: string }>;

/** What providers call an answer that ran out of room, in lower case. */
const LENGTH_REASONS: ReadonlySet<unknown> = new Set([
  'length',
  'max_tokens',
  'max_output_tokens',
  'model_context_window_exceeded',
]);

const at = (value: unknown, key: string): unknown =>
  value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;

/** Whether the provider reports that the answer ran out of room, under any of its names. */
function ranOutOfRoom({ response_metadata: meta }: ModelOutput): boolean {
  return [
    meta?.finish_reason,
    meta?.finishReason,
    meta?.stop_reason,
    meta?.stopReason,
    at(meta?.messageStop, 'stopReason'),
    at(meta?.incomplete_details, 'reason'),
  ].some((reason) => typeof reason === 'string' && LENGTH_REASONS.has(reason.trim().toLowerCase()));
}

/** How one model call ended early. A call that asks for a tool is not an answer. */
function readCall(output: ModelOutput | undefined): EarlyEnding | undefined {
  if (!output || hasToolCalls(output)) return undefined;
  const ending = getModelCallEnding(output);
  if (ending === 'filtered' || ending === 'refused' || getModelRefusalInfo(output)) {
    return 'content_filter';
  }
  return ending === 'partial' || ending === 'exhausted' || ranOutOfRoom(output)
    ? 'length'
    : undefined;
}

export interface RunEnding {
  /** Notes how a model call ended. Each agent's latest call counts. */
  record(output: ModelOutput | undefined, metadata?: ModelCallMetadata): void;
  /** Takes the error of a run that only reached a limit, and returns whether it was one. */
  accept(error: unknown): boolean;
  read(): EarlyEnding | undefined;
}

export function createRunEnding(): RunEnding {
  const calls = new Map<unknown, EarlyEnding | undefined>();
  let limit: EarlyEnding | undefined;
  return {
    record(output, metadata) {
      if (!isUnseenCall(metadata)) calls.set(metadata?.langgraph_node, readCall(output));
    },
    accept(error) {
      if (isStepLimitError(error)) limit = 'step_limit';
      else if (isOutputTruncationError(error)) limit = 'length';
      return limit != null;
    },
    read() {
      if (limit) return limit;
      const endings = [...calls.values()];
      return endings.find((ending) => ending === 'content_filter') ?? endings.find(Boolean);
    },
  };
}
