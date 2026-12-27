import { ErrorTypes } from 'librechat-data-provider';
import type { ModelCallMetadata, ModelOutputWithFinishReason } from '../truncation';
import type { ModelOutputWithRefusal } from '../refusal';
import {
  hasToolCalls,
  isUnseenCall,
  getModelCallEnding,
  isOutputTruncationError,
} from '../truncation';
import { isStepLimitError, ModelNoAnswerError } from '../errors';
import { getModelRefusalInfo } from '../refusal';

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

type CallEnding = 'answered' | 'length' | 'content_filter' | ModelNoAnswerError['code'];

/** How one model call ended. A call that asks for a tool is not an answer. */
function readCall(output: ModelOutput | undefined): CallEnding | undefined {
  if (!output || hasToolCalls(output)) return undefined;
  const ending = getModelCallEnding(output);
  if (ending === 'filtered' || ending === 'refused' || getModelRefusalInfo(output)) {
    return 'content_filter';
  }
  if (ending === 'tool_call_failed') return ErrorTypes.MODEL_TOOL_CALL_FAILED;
  if (ending === 'no_answer') return ErrorTypes.MODEL_NO_ANSWER;
  return ending === 'partial' || ending === 'exhausted' || ranOutOfRoom(output)
    ? 'length'
    : 'answered';
}

const EARLY_OR_WHOLE = ['answered', 'length', 'content_filter'] as const;
const SILENT = [ErrorTypes.MODEL_TOOL_CALL_FAILED, ErrorTypes.MODEL_NO_ANSWER] as const;

export interface RunEnding {
  /** Notes how a model call ended. Each agent's latest call counts. */
  record(output: ModelOutput | undefined, metadata?: ModelCallMetadata): void;
  /** Takes the error of a run that only reached a limit, and returns whether it was one. */
  accept(error: unknown): boolean;
  read(): EarlyEnding | undefined;
  /** The failure of a run none of whose agents had an answer in the end. */
  failure(): ModelNoAnswerError | undefined;
}

export function createRunEnding(): RunEnding {
  const calls = new Map<unknown, CallEnding | undefined>();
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
      const endings = new Set(calls.values());
      if (endings.has('content_filter')) return 'content_filter';
      return endings.has('length') ? 'length' : undefined;
    },
    failure() {
      const endings = new Set(calls.values());
      if (limit || EARLY_OR_WHOLE.some((ending) => endings.has(ending))) return undefined;
      const code = SILENT.find((ending) => endings.has(ending));
      return code && new ModelNoAnswerError(code);
    },
  };
}
