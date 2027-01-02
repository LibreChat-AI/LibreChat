import { logger } from '@librechat/data-schemas';
import { GraphNodeKeys } from '@librechat/agents';
import {
  APPROVAL_EXPIRED_ERROR,
  A2A_STEP_TOOL,
  Constants,
  ContentTypes,
  ErrorTypes,
} from 'librechat-data-provider';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { AssistantRun } from '../protection/assistant';
import type { ThinkingShare } from './completion';
import { bedrockIntervention } from './intervention';
import { readThinkingShare } from './completion';

/**
 * Gemini's raw finish reasons for a call that stopped at its output budget. `CONTINUATION` ends a
 * segment the provider expects the caller to continue. Reaching this handler means continuation
 * is unsupported for the request or cannot proceed because no token was returned, the request was
 * non-streaming, or the run was aborted.
 */
const TRUNCATED_FINISH_REASONS: ReadonlySet<string> = new Set(['MAX_TOKENS', 'CONTINUATION']);

interface ContentBlock {
  type?: string;
  text?: unknown;
}

export interface ModelOutputWithFinishReason {
  content?: string | readonly ContentBlock[];
  tool_calls?: readonly unknown[];
  tool_call_chunks?: readonly unknown[];
  invalid_tool_calls?: readonly unknown[];
  /**
   * Vertex AI (`@langchain/google-common`) reports `finish_reason` and stamps `finishReason: 'stop'`
   * at stream end; Google AI Studio (the `@librechat/agents` genai stream) reports `finishReason`.
   */
  response_metadata?: Record<string, unknown>;
  additional_kwargs?: Record<string, unknown>;
  usage_metadata?: UsageMetadata;
}

/**
 * Gemini's raw finish reasons that end a call without an answer for a known cause: a tool call it
 * could not form, or a content policy. A finish the stock parsers already throw on never gets here.
 */
const TOOL_CALL_FINISH_REASONS: ReadonlySet<string> = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
  'TOO_MANY_TOOL_CALLS',
]);
const POLICY_FINISH_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);
/** Provider finish reasons that directly mean a content filter cut off the reply. */
const CONTENT_FILTER_FINISH_REASONS: ReadonlySet<string> = new Set([
  'content_filter',
  'content_filtered',
]);
/** Finish reasons that mean the call ended normally. */
const NORMAL_FINISH_REASONS: ReadonlySet<string> = new Set(['STOP', 'FINISH_REASON_UNSPECIFIED']);
/** A raw Gemini finish reason; Vertex's lowercase stream-end `stop` stamp never matches. */
const GEMINI_FINISH_REASON = /^[A-Z][A-Z_]{0,63}$/;

/**
 * How an answer call ended: `exhausted` hit the output budget before any answer text, `filtered`
 * stopped due to a provider content filter, and the remaining endings are a call Gemini stopped
 * for another reason before writing any answer.
 */
export type ModelCallEnding =
  | 'complete'
  | 'partial'
  | 'exhausted'
  | 'tool_call_failed'
  | 'refused'
  | 'filtered'
  | 'no_answer';

/** The code-only error part each answerless ending settles into. */
const ENDING_ERRORS: Partial<Record<ModelCallEnding, ErrorTypes>> = {
  exhausted: ErrorTypes.OUTPUT_BUDGET_EXHAUSTED,
  tool_call_failed: ErrorTypes.MODEL_TOOL_CALL_FAILED,
  refused: ErrorTypes.REFUSAL,
  no_answer: ErrorTypes.MODEL_NO_ANSWER,
};

/** The latest answer call's ending per agent node, filled at model end. */
export interface OutputTruncationSink {
  intervention?: 'input' | 'output';
  streamProcessingMode?: string;
  publishBlock?: (block: 'input' | 'output') => Promise<void>;
  calls?: Record<string, ModelCallEnding>;
  /** What the call of an agent that wrote no answer spent on thinking, where that was reported. */
  thinking?: Record<string, ThinkingShare | undefined>;
}

export interface TruncationSinkJobUpdater {
  updateMetadata?: (
    streamId: string,
    patch: { providerBlock: 'input' | 'output' },
    expectedCreatedAt?: number,
  ) => Promise<unknown>;
}

/** Build the per-turn truncation and guardrail sink from config and job state. */
export function createTruncationSink({
  intervention,
  appConfig,
  streamId,
  jobCreatedAt,
  jobUpdater,
}: {
  intervention?: 'input' | 'output';
  appConfig?: {
    endpoints?: { bedrock?: { guardrailConfig?: { streamProcessingMode?: string } } };
  };
  streamId?: string | null;
  jobCreatedAt?: number;
  jobUpdater?: TruncationSinkJobUpdater;
}): OutputTruncationSink {
  const streamProcessingMode = appConfig?.endpoints?.bedrock?.guardrailConfig?.streamProcessingMode;
  const updateMetadata = jobUpdater?.updateMetadata;
  const publishBlock =
    streamId && typeof updateMetadata === 'function'
      ? async (providerBlock: 'input' | 'output') => {
          await updateMetadata.call(jobUpdater, streamId, { providerBlock }, jobCreatedAt);
        }
      : undefined;
  return {
    ...(intervention && { intervention }),
    ...(streamProcessingMode && { streamProcessingMode }),
    ...(publishBlock && { publishBlock }),
  };
}

/** A response content part as far as settling needs to write one. */
export interface TruncationContentPart {
  type?: string;
  [key: string]: unknown;
}

function isTruncatedFinishReason(value: unknown): boolean {
  return typeof value === 'string' && TRUNCATED_FINISH_REASONS.has(value.trim());
}

/** Graph metadata of a model call, as far as recording needs it. */
export interface ModelCallMetadata {
  langgraph_node?: unknown;
  last_agent_id?: unknown;
  hide_sequential_outputs?: unknown;
}

/** Summarization calls, and non-final sequential agents whose output the user never sees. */
export function isUnseenCall(metadata?: ModelCallMetadata | null): boolean {
  const node = metadata?.langgraph_node;
  if (typeof node === 'string' && node.startsWith(GraphNodeKeys.SUMMARIZE)) {
    return true;
  }
  const last = metadata?.last_agent_id;
  return (
    metadata?.hide_sequential_outputs === true &&
    !(typeof node === 'string' && typeof last === 'string' && node.endsWith(last))
  );
}

/**
 * Whether a Gemini call ended at its output budget instead of finishing. A call with tool calls is
 * not an answer (Gemini sends function calls whole), so it never counts.
 */
export function isModelTruncated(output?: ModelOutputWithFinishReason | null): boolean {
  const meta = output?.response_metadata;
  if (
    !isTruncatedFinishReason(meta?.finish_reason) &&
    !isTruncatedFinishReason(meta?.finishReason)
  ) {
    return false;
  }
  return !hasToolCalls(output);
}

export function hasToolCalls(output?: ModelOutputWithFinishReason | null): boolean {
  return (
    (output?.tool_calls?.length ?? 0) > 0 ||
    (output?.tool_call_chunks?.length ?? 0) > 0 ||
    (output?.invalid_tool_calls?.length ?? 0) > 0
  );
}

/** The raw Gemini reason a call stopped for, when that was not a normal finish or truncation. */
function getStopReason(output?: ModelOutputWithFinishReason | null): string | undefined {
  const meta = output?.response_metadata;
  for (const value of [meta?.finish_reason, meta?.finishReason]) {
    if (
      typeof value === 'string' &&
      GEMINI_FINISH_REASON.test(value) &&
      !NORMAL_FINISH_REASONS.has(value) &&
      !TRUNCATED_FINISH_REASONS.has(value)
    ) {
      return value;
    }
  }
  return undefined;
}

function getStopEnding(reason: string): ModelCallEnding {
  if (TOOL_CALL_FINISH_REASONS.has(reason)) {
    return 'tool_call_failed';
  }
  return POLICY_FINISH_REASONS.has(reason) ? 'refused' : 'no_answer';
}

function getAnswerText(content: ModelOutputWithFinishReason['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  let text = '';
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text += block.text;
    }
  }
  return text;
}

function isContentFilterReason(value: unknown): boolean {
  return typeof value === 'string' && CONTENT_FILTER_FINISH_REASONS.has(value.trim().toLowerCase());
}

/** Whether an Azure `content_filter_results` object reports any category as filtered. */
function hasFilteredContentResults(results: unknown): boolean {
  if (results == null || typeof results !== 'object' || Array.isArray(results)) {
    return false;
  }
  for (const entry of Object.values(results as Record<string, unknown>)) {
    if (
      entry != null &&
      typeof entry === 'object' &&
      (entry as { filtered?: unknown }).filtered === true
    ) {
      return true;
    }
  }
  return false;
}

/** Whether OpenAI / Azure metadata reports that a content filter cut off the call. */
function isProviderContentFiltered(output?: ModelOutputWithFinishReason | null): boolean {
  const meta = output?.response_metadata;
  const incompleteDetails = meta?.incomplete_details;
  const incompleteReason =
    incompleteDetails != null && typeof incompleteDetails === 'object'
      ? (incompleteDetails as { reason?: unknown }).reason
      : undefined;
  return (
    isContentFilterReason(meta?.finish_reason) ||
    isContentFilterReason(meta?.finishReason) ||
    isContentFilterReason(incompleteReason) ||
    hasFilteredContentResults(meta?.content_filter_results) ||
    hasFilteredContentResults(output?.additional_kwargs?.content_filter_results)
  );
}

/** Whether Google metadata carries a non-empty prompt `blockReason`. */
function hasGoogleBlockReason(meta?: Record<string, unknown>): boolean {
  const promptFeedback = meta?.promptFeedback;
  const candidates = [
    meta?.blockReason,
    promptFeedback != null && typeof promptFeedback === 'object'
      ? (promptFeedback as { blockReason?: unknown }).blockReason
      : undefined,
  ];
  for (const value of candidates) {
    if (
      typeof value === 'string' &&
      GEMINI_FINISH_REASON.test(value) &&
      value !== 'BLOCK_REASON_UNSPECIFIED' &&
      value !== 'NONE'
    ) {
      return true;
    }
  }
  return false;
}

/**
 * How one model call ended, judged from that call's own output. A call that stopped for an
 * unusual reason still counts as complete when it wrote an answer or asked for a tool, except
 * content-filter stops which are surfaced even after partial text.
 */
export function getModelCallEnding(output?: ModelOutputWithFinishReason | null): ModelCallEnding {
  if (isProviderContentFiltered(output)) {
    return 'filtered';
  }
  const blank = getAnswerText(output?.content).trim() === '';
  if (isModelTruncated(output)) {
    return blank ? 'exhausted' : 'partial';
  }
  const reason = getStopReason(output);
  if (
    (reason != null && POLICY_FINISH_REASONS.has(reason)) ||
    hasGoogleBlockReason(output?.response_metadata)
  ) {
    if (!blank) {
      return 'filtered';
    }
    return hasToolCalls(output) ? 'complete' : 'refused';
  }
  if (reason == null || !blank || hasToolCalls(output)) {
    return 'complete';
  }
  return getStopEnding(reason);
}

export function recordIntervention(
  sink: OutputTruncationSink,
  output?: ModelOutputWithFinishReason | null,
  metadata?: ModelCallMetadata | null,
): void {
  const name = metadata?.langgraph_node;
  if (typeof name === 'string' && name.startsWith(GraphNodeKeys.SUMMARIZE)) return;
  // A later tool round or handoff must not erase a block earlier in the run.
  const meta = output?.response_metadata;
  const intervention = hasGoogleBlockReason(meta)
    ? 'input'
    : bedrockIntervention(meta, output?.usage_metadata?.output_tokens, sink.streamProcessingMode);
  if (intervention === 'input' || (intervention && !sink.intervention)) {
    sink.intervention = intervention;
  }
}

/**
 * Records a model call's ending under its agent node, so each agent keeps only its latest call: a
 * later call that completes clears that agent's earlier truncation, parallel agents do not
 * overwrite each other, and summarization calls and hidden sequential agents are skipped. Recording never fails the run, so a
 * truncated agent cannot cut off the agents running beside or after it.
 */
export function recordModelTruncation(
  sink: OutputTruncationSink | null | undefined,
  output: ModelOutputWithFinishReason | null | undefined,
  metadata?: ModelCallMetadata | null,
): void | Promise<void> {
  if (sink == null) return;
  const previous = sink.intervention;
  recordIntervention(sink, output, metadata);
  const published =
    sink.intervention && previous !== sink.intervention
      ? sink.publishBlock?.(sink.intervention).catch(() => {
          logger.warn('[recordModelTruncation] Could not update the paused run metadata');
        })
      : undefined;
  if (isUnseenCall(metadata)) return published;
  const node = typeof metadata?.langgraph_node === 'string' ? metadata.langgraph_node : '';
  const ending = getModelCallEnding(output);
  const thinking = ending === 'exhausted' ? readThinkingShare(output?.usage_metadata) : undefined;
  sink.calls = { ...sink.calls, [node]: ending };
  if (thinking || sink.thinking) sink.thinking = { ...sink.thinking, [node]: thinking };
  return published;
}

/**
 * Settles a finished run's output truncation into its response, returning the fields the response
 * row persists. An agent whose latest call wrote no answer text adds an error part with the code
 * for why (`output_budget_exhausted`, or a Gemini stop such as a malformed tool call), one per
 * distinct code, after the reasoning already in `contentParts`. When one agent alone ran out, the
 * part also says what went into thinking. Otherwise an answer cut off mid-way finishes as
 * `length`, which offers Continue. A continued row finishes as `stop` in every other case, so a
 * finish reason stored by the segment it continues does not survive the continuation.
 */
export function settleOutputTruncation(
  sink: OutputTruncationSink | null | undefined,
  contentParts: TruncationContentPart[],
  { continued = false, run }: { continued?: boolean; run?: AssistantRun } = {},
): { finish_reason: string } | undefined {
  const endings = Object.values(sink?.calls ?? {});
  const codes = new Set<ErrorTypes>();
  for (const ending of endings) {
    const code = ENDING_ERRORS[ending];
    if (code != null) {
      codes.add(code);
    }
  }
  const alone = endings.filter((ending) => ending === 'exhausted').length === 1;
  const thinking = alone ? Object.values(sink?.thinking ?? {}).find(Boolean) : undefined;
  for (const code of codes) {
    const share = code === ErrorTypes.OUTPUT_BUDGET_EXHAUSTED ? thinking : undefined;
    contentParts.push({
      type: ContentTypes.ERROR,
      [ContentTypes.ERROR]: JSON.stringify({ type: code, ...share }),
    });
  }
  if (endings.includes('filtered')) {
    return { finish_reason: String(Constants.CONTENT_FILTER_FINISH_REASON) };
  }
  if (codes.size === 0 && endings.includes('partial')) {
    return { finish_reason: 'length' };
  }
  // A successful batch must replace the display-only finish reason of a disconnect snapshot.
  return continued || run?.Graph?.providerTextProtection?.batching != null
    ? { finish_reason: 'stop' }
    : undefined;
}

/** The values by which `@librechat/agents` knows that a call stopped at its output limit. */
const LENGTH_STOP = /^(?:max_?tokens?|max_output_tokens|length)$/i;

/** Whether a call stopped at its output limit with a tool call open, which the SDK then throws on. */
export function isToolCallTruncated(output?: ModelOutputWithFinishReason | null): boolean {
  const meta = output?.response_metadata;
  const nested = (value: unknown, key: string): unknown =>
    value != null && typeof value === 'object' ? Reflect.get(value, key) : undefined;
  return (
    hasToolCalls(output) &&
    [
      meta?.stopReason,
      meta?.stop_reason,
      meta?.finish_reason,
      meta?.finishReason,
      nested(meta?.messageStop, 'stopReason'),
      nested(meta?.incomplete_details, 'reason'),
      output?.additional_kwargs?.stop_reason,
    ].some((reason) => typeof reason === 'string' && LENGTH_STOP.test(reason.trim()))
  );
}

const MAX_TRUNCATION_CAUSE_DEPTH = 4;

function readErrorProperty(error: object, property: PropertyKey): unknown {
  try {
    return Reflect.get(error, property);
  } catch {
    return undefined;
  }
}

/**
 * Whether `error` is `@librechat/agents`'s `OutputTruncationError`, thrown when a model stream hits
 * its output token limit mid-tool-call before arguments are complete. Matches `name` across a
 * bounded cause chain because the SDK does not export the class from its package entry point and
 * the constructor assigns `this.name = 'OutputTruncationError'` explicitly.
 */
export function isOutputTruncationError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_TRUNCATION_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current !== 'object') {
      return false;
    }
    if (readErrorProperty(current, 'name') === 'OutputTruncationError') {
      return true;
    }
    current = readErrorProperty(current, 'cause');
  }
  return false;
}

type ToolCallRecord = Record<string, unknown>;

function readToolCall(part: unknown): ToolCallRecord | undefined {
  if (part == null || typeof part !== 'object') {
    return undefined;
  }
  const candidate = part as { type?: unknown; tool_call?: unknown };
  if (
    candidate.type !== ContentTypes.TOOL_CALL ||
    candidate.tool_call == null ||
    typeof candidate.tool_call !== 'object'
  ) {
    return undefined;
  }
  return candidate.tool_call as ToolCallRecord;
}

function isLegacyAssistantsToolCall(call: ToolCallRecord): boolean {
  if (call.type === 'code_interpreter' || call.type === 'file_search') {
    return true;
  }
  const fn = call.function;
  return fn != null && typeof fn === 'object' && (fn as { output?: unknown }).output != null;
}

/** Whether a `tool_call` part never completed execution (no output, not completed, not delegated). */
export function isUnexecutedToolCall(part: unknown): boolean {
  const call = readToolCall(part);
  if (call == null || call.clientToolCall === true || isLegacyAssistantsToolCall(call)) {
    return false;
  }
  if (call.output !== undefined && call.output !== null) {
    return false;
  }
  if (call.runStepStatus === 'completed') {
    return false;
  }
  if (typeof call.progress === 'number' && call.progress >= 1) {
    return false;
  }
  return true;
}

/**
 * Whether an unexecuted `tool_call` part closed `failed` with empty/absent args and no approval
 * metadata (the exact shape left by `OutputTruncationError`, including when assistant output
 * protection replaces the `tool_call_truncated` notice with `assistant_output_withheld`).
 */
export function isFailedEmptyToolCall(part: unknown): boolean {
  if (!isUnexecutedToolCall(part)) {
    return false;
  }
  const call = readToolCall(part);
  if (call == null || call.runStepStatus !== 'failed' || call.approval != null) {
    return false;
  }
  return call.args === undefined || call.args === null || call.args === '';
}

/**
 * Whether a persisted `tool_call` part was closed `failed` or `cancelled` without ever producing an
 * output. Replaying such a part through `formatAgentMessages` turns empty/incomplete args into
 * `{ input: "" }` paired with an empty `ToolMessage("")`, telling the model the call ran and
 * returned nothing.
 */
function isUnresolvedClosedToolCall(part: unknown): boolean {
  if (!isUnexecutedToolCall(part)) {
    return false;
  }
  const status = readToolCall(part)?.runStepStatus;
  return status === 'failed' || status === 'cancelled';
}

/**
 * Whether a stored call is for our own models to see. The steps of a remote agent are not: they are
 * its words, and a model would take them for the results of tools of ours.
 */
const isWithheldToolCall = (part: unknown): boolean =>
  readToolCall(part)?.name === A2A_STEP_TOOL || isUnresolvedClosedToolCall(part);

export function getToolCallId(part: unknown): string | undefined {
  const id = readToolCall(part)?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function cleanTextToolCallIds(
  part: TruncationContentPart,
  droppedIds: ReadonlySet<string>,
  mutate: boolean,
): TruncationContentPart {
  if (part.type !== ContentTypes.TEXT || !Array.isArray(part.tool_call_ids)) {
    return part;
  }
  const remaining = part.tool_call_ids.filter(
    (id) => typeof id !== 'string' || !droppedIds.has(id),
  );
  if (remaining.length === part.tool_call_ids.length) {
    return part;
  }
  if (mutate) {
    if (remaining.length === 0) {
      delete part.tool_call_ids;
    } else {
      part.tool_call_ids = remaining;
    }
    return part;
  }
  if (remaining.length === 0) {
    const { tool_call_ids: _omitted, ...rest } = part;
    return rest;
  }
  return { ...part, tool_call_ids: remaining };
}

function withoutUnresolvedToolCallParts(content: unknown[]): unknown[] {
  const droppedIds = new Set<string>();
  let hasDrop = false;
  for (const part of content) {
    if (!isWithheldToolCall(part)) {
      continue;
    }
    hasDrop = true;
    const id = getToolCallId(part);
    if (id != null) {
      droppedIds.add(id);
    }
  }
  // Only the final notice belongs to this turn. A rerun may retain an older notice.
  const last = content[content.length - 1];
  if (
    last &&
    typeof last === 'object' &&
    'type' in last &&
    last.type === ContentTypes.ERROR &&
    'error' in last &&
    last.error === APPROVAL_EXPIRED_ERROR
  ) {
    let replay: unknown[] | undefined;
    for (let i = content.length - 2; i >= 0; i--) {
      const part = content[i];
      const call = readToolCall(part);
      if (!call || !part || typeof part !== 'object') break;
      if (!isUnexecutedToolCall(part) || isWithheldToolCall(part)) continue;
      replay ??= [...content];
      replay[i] = {
        ...part,
        tool_call: {
          ...call,
          output:
            call.awaitingApproval === true && !Array.isArray(call.subagent_content)
              ? 'The tool did not run because nobody answered in time'
              : 'The tool stopped because nobody answered in time. Some steps may have run',
        },
      };
    }
    content = replay ?? content;
  }
  if (!hasDrop) {
    return content;
  }
  const filtered: unknown[] = [];
  for (const part of content) {
    if (isWithheldToolCall(part)) {
      continue;
    }
    if (droppedIds.size > 0 && part != null && typeof part === 'object') {
      filtered.push(cleanTextToolCallIds(part as TruncationContentPart, droppedIds, false));
    } else {
      filtered.push(part);
    }
  }
  return filtered;
}

/**
 * Points a model-facing message copy at content free of unresolved failed/cancelled `tool_call`
 * parts, and of the steps of a remote agent, without mutating the stored content array or its
 * parts. Mirrors `dropUnusableSummaryParts`.
 */
export function dropUnresolvedToolCallParts(message: { content?: unknown }): boolean {
  const content = message?.content;
  if (!Array.isArray(content)) {
    return false;
  }
  const filtered = withoutUnresolvedToolCallParts(content);
  if (filtered === content) {
    return false;
  }
  message.content = filtered;
  return true;
}

/**
 * Returns a payload of messages free of unresolved failed/cancelled `tool_call` parts and of the
 * steps of a remote agent, leaving the input untouched and returning the same reference when
 * nothing needed dropping.
 */
export function stripUnresolvedToolCallParts<T extends { content?: unknown }>(payload: T[]): T[] {
  if (!Array.isArray(payload)) {
    return payload;
  }
  let changed = false;
  const result = payload.map((message) => {
    const content = message?.content;
    if (!Array.isArray(content)) {
      return message;
    }
    const filtered = withoutUnresolvedToolCallParts(content);
    if (filtered === content) {
      return message;
    }
    changed = true;
    return { ...message, content: filtered };
  });
  return changed ? result : payload;
}
