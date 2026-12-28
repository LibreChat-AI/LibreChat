import type { DocumentBlock } from '~/types';
import type { UsageRecord } from '../meter';
import { hasNothingToSend, invokesSkill, NOTHING_TO_SEND_MESSAGE } from '../remote/empty';
import { hasNonPersistableDocumentUrl } from '../remote/documentUrl';
import { describeInvalidParameter } from '../remote/ranges';
import { readPartFileIds } from '../remote/fileIds';
/**
 * Open Responses API Service
 *
 * Core service for processing Open Responses API requests.
 * Handles input conversion, message formatting, and request validation.
 */
import { createHash } from 'node:crypto';
import { ContentTypes } from 'librechat-data-provider';
import type { ResponsesToolSchemaLimits } from 'librechat-data-provider';
import type { ProcessedToolCall } from '@librechat/agents';
import type { FilePlace } from '@librechat/data-schemas';
import type { Response as ServerResponse } from 'express';
import type {
  FunctionCallOutputItemParam,
  OutputTextContent,
  Annotation,
  RequestValidationResult,
  FunctionCallItemParam,
  ResponseRequest,
  ResponseContext,
  InputContent,
  ModelContent,
  InputItem,
  ItemStatus,
  Response,
  ResponseAccounting,
  ResponseError,
  Usage,
} from './types';
import type { UsageMetadata } from '~/stream/interfaces/IJobStore';
import type { McpServerNameResolveContext } from '../mcpIdentity';
import type { SubagentBuffers } from '../aggregation';
import type { TextContentFragment } from '~/protection/types';
import { DEFAULT_RESPONSE_SETTINGS } from './settings';
import {
  writeDone,
  writeEvent,
  buildResponse,
  generateItemId,
  emitResponseCompleted,
  emitResponseFailed,
  emitMessageItemAdded,
  emitMessageItemDone,
  emitTextContentPartAdded,
  emitOutputTextDelta,
  emitOutputTextDone,
  emitTextContentPartDone,
  emitFunctionCallItemAdded,
  emitFunctionCallArgumentsDelta,
  emitFunctionCallArgumentsDone,
  emitFunctionCallItemDone,
  emitFunctionCallOutputItem,
  emitReasoningItemAdded,
  emitReasoningContentPartAdded,
  emitReasoningDelta,
  emitReasoningDone,
  emitReasoningContentPartDone,
  emitReasoningItemDone,
  type StreamHandlerConfig,
} from './handlers';
import { declaredClientToolNames, validateClientTools } from './clientTools';
import { isResponseItemId, submittedFiles, submittedResponseItem } from './replayItem';
import { extractFileContent } from '~/protection/adapters/submissions';
import { describeInvalidCodeDecision } from '~/code/decision';
import { createMcpServerNameResolver } from '../mcpIdentity';
import { withRefusedMCP } from '../authority/readiness';
import { ResponseTextBlocks } from './annotations';
import { aggregateCollectedUsage } from '../usage';
import { responseToolRound } from './types';

interface ResponseUsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}

interface ModelUsageMetadata {
  input_tokens?: number;
  output_tokens?: number;
  input_token_details?: {
    cache_creation?: number;
    cache_read?: number;
  };
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

/** The SDK owns result filtering/serialization; never serialize raw tool artifacts here. */
function completedRunStepTool(
  data: unknown,
): (Pick<ProcessedToolCall, 'id' | 'output'> & { args?: string }) | undefined {
  if (data == null || typeof data !== 'object' || !('result' in data)) return undefined;
  const result = data.result;
  if (result == null || typeof result !== 'object' || !('tool_call' in result)) return undefined;
  const call = result.tool_call;
  if (
    call == null ||
    typeof call !== 'object' ||
    !('id' in call) ||
    !('output' in call) ||
    typeof call.id !== 'string' ||
    typeof call.output !== 'string'
  )
    return undefined;
  /** These arguments are the dispatcher's, which the caller has not seen under the tool's name. */
  const forwarded = 'dispatched' in call && call.dispatched != null;
  return {
    id: call.id,
    output: call.output,
    ...(!forwarded && 'args' in call && typeof call.args === 'string' ? { args: call.args } : {}),
  };
}

function accumulateResponseUsage(
  target: ResponseUsageAccumulator,
  usage: ModelUsageMetadata,
): void {
  target.inputTokens += usage.input_tokens ?? 0;
  target.outputTokens += usage.output_tokens ?? 0;
  target.cachedTokens +=
    (usage.input_token_details?.cache_read ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

/* =============================================================================
 * REQUEST VALIDATION
 * ============================================================================= */

/**
 * Validate a request body
 */
export function validateResponseRequest(
  body: unknown,
  options: {
    deferStoredToolOutputs?: boolean;
    toolSchemaLimits?: Partial<ResponsesToolSchemaLimits>;
    /** The agent asked for, which decides what a system message of the caller is. */
    agent?: Parameters<typeof hasNothingToSend>[1];
  } = {},
): RequestValidationResult {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body is required' };
  }

  const request = body as Record<string, unknown>;
  const decisionError = describeInvalidCodeDecision(request);
  if (decisionError) return { valid: false, error: decisionError };

  // Required: model
  if (!request.model || typeof request.model !== 'string') {
    return { valid: false, error: 'model is required and must be a string' };
  }

  // Required: input (string or array)
  if (request.input === undefined || request.input === null) {
    return { valid: false, error: 'input is required' };
  }

  if (typeof request.input !== 'string' && !Array.isArray(request.input)) {
    return { valid: false, error: 'input must be a string or array of items' };
  }

  if (
    request.include !== undefined &&
    (!Array.isArray(request.include) || request.include.some((field) => typeof field !== 'string'))
  ) {
    return { valid: false, error: 'include must be an array of strings' };
  }

  // Optional validations
  if (request.stream !== undefined && typeof request.stream !== 'boolean') {
    return { valid: false, error: 'stream must be a boolean' };
  }
  if (request.store !== undefined && typeof request.store !== 'boolean') {
    return { valid: false, error: 'store must be a boolean' };
  }
  if (request.background !== undefined && typeof request.background !== 'boolean') {
    return { valid: false, error: 'background must be a boolean' };
  }
  if (request.background === true && request.store === false) {
    return { valid: false, error: 'background responses require store: true' };
  }

  if (request.store !== false && hasNonPersistableDocumentUrl(request.input)) {
    return {
      valid: false,
      error:
        'Stored Responses require document URLs without query strings, credentials or fragments.',
    };
  }
  const { reasoning } = request;
  const parameterError = describeInvalidParameter(request, {
    limits: ['max_output_tokens'],
    effort: {
      name: 'reasoning.effort',
      value:
        reasoning != null && typeof reasoning === 'object'
          ? Reflect.get(reasoning, 'effort')
          : undefined,
    },
  });
  if (parameterError) return { valid: false, error: parameterError };

  if (
    request.previous_response_id !== undefined &&
    typeof request.previous_response_id !== 'string'
  ) {
    return { valid: false, error: 'previous_response_id must be a string' };
  }

  const clientToolsError = validateClientTools(request.tools, options.toolSchemaLimits);
  if (clientToolsError !== undefined) {
    return { valid: false, error: clientToolsError };
  }

  if (Array.isArray(request.input)) {
    if (
      request.input.some((item) => item == null || typeof item !== 'object' || Array.isArray(item))
    ) {
      return { valid: false, error: 'input items must be objects' };
    }
    const toolExchangeError = validateInputToolExchanges(
      request.input as InputItem[],
      declaredClientToolNames(request.tools),
      options.deferStoredToolOutputs === true &&
        typeof request.previous_response_id === 'string' &&
        request.previous_response_id.startsWith('resp_'),
    );
    if (toolExchangeError !== undefined) {
      return { valid: false, error: toolExchangeError };
    }
  }

  /** An earlier response brings its conversation, so only a first turn can be judged here. */
  if (
    !request.previous_response_id &&
    !invokesSkill(request) &&
    hasNothingToSend(
      convertInputToMessages(request.input as ResponseRequest['input']),
      options.agent,
    )
  ) {
    return { valid: false, error: NOTHING_TO_SEND_MESSAGE };
  }

  return { valid: true, request: request as unknown as ResponseRequest };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * A `function_call_output.output` is a string or an array of `input_text`,
 * `input_image` and `input_file` parts. A part that would reach the provider
 * without its content (an image with no URL, text that is not a string) is
 * refused here rather than silently dropped during conversion.
 */
function validateFunctionCallOutput(output: unknown): string | undefined {
  if (typeof output === 'string') {
    return undefined;
  }
  if (!Array.isArray(output)) {
    return 'requires output as a string or an array of input_text, input_image or input_file parts';
  }
  for (let index = 0; index < output.length; index++) {
    const part = output[index] as Partial<Record<string, unknown>> | null;
    if (part == null || typeof part !== 'object' || Array.isArray(part)) {
      return `output[${index}] must be a content part object`;
    }
    if (part.type === 'input_text') {
      if (typeof part.text !== 'string') {
        return `output[${index}] input_text requires text as a string`;
      }
      continue;
    }
    if (part.type === 'input_image') {
      if (!isNonEmptyString(part.image_url)) {
        return `output[${index}] input_image requires a non-empty image_url`;
      }
      continue;
    }
    if (part.type === 'input_file') {
      continue;
    }
    return `output[${index}] has unsupported type; expected input_text, input_image or input_file`;
  }
  return undefined;
}

/**
 * Validates the replayed tool exchanges in `input`.
 *
 * The execution payload must contain both the `function_call` and its
 * `function_call_output`. Stored continuation admission can defer orphan-output
 * checks until the owned pending calls have been resolved; it then revalidates
 * the normalized payload strictly. For a tool the caller executes, an unpaired
 * half is the caller's error rather than something to hand to the provider — an
 * unanswered tool call reaches the model as a malformed conversation and comes
 * back as an opaque upstream failure.
 *
 * A call to a tool the server owns is not held to that rule: older responses
 * may contain its call without a result the caller can supply. Such unmatched
 * server calls are dropped in {@link convertInputToMessages} instead of refused.
 *
 * @returns An error message, or `undefined` when every exchange is well formed.
 */
export function validateInputToolExchanges(
  input: InputItem[],
  clientToolNames: ReadonlySet<string> = new Set<string>(),
  deferStoredOutputs = false,
): string | undefined {
  const callIds = new Set<string>();
  const clientCallIds = new Set<string>();
  const outputCallIds = new Set<string>();

  for (const item of input) {
    if (item == null || typeof item !== 'object') {
      continue;
    }

    if (item.type === 'function_call') {
      const call = item as Partial<FunctionCallItemParam>;
      if (!isNonEmptyString(call.call_id)) {
        return 'each function_call requires a non-empty string call_id';
      }
      if (!isNonEmptyString(call.name)) {
        return `function_call ${call.call_id} requires a non-empty string name`;
      }
      if (typeof call.arguments !== 'string') {
        return `function_call ${call.call_id} requires arguments as a JSON string`;
      }
      if (callIds.has(call.call_id)) {
        return `duplicate function_call call_id: ${call.call_id}`;
      }
      callIds.add(call.call_id);
      if (clientToolNames.has(call.name)) {
        clientCallIds.add(call.call_id);
      }
      continue;
    }

    if (item.type === 'function_call_output') {
      const output = item as Partial<FunctionCallOutputItemParam>;
      if (!isNonEmptyString(output.call_id)) {
        return 'each function_call_output requires a non-empty string call_id';
      }
      const outputError = validateFunctionCallOutput(output.output);
      if (outputError !== undefined) {
        return `function_call_output ${output.call_id} ${outputError}`;
      }
      if (outputCallIds.has(output.call_id)) {
        return `duplicate function_call_output call_id: ${output.call_id}`;
      }
      outputCallIds.add(output.call_id);
    }
  }

  for (const callId of clientCallIds) {
    if (!outputCallIds.has(callId)) {
      return `function_call ${callId} has no function_call_output in input; replay both items to continue a tool exchange`;
    }
  }

  for (const callId of outputCallIds) {
    if (!callIds.has(callId) && !deferStoredOutputs) {
      return `function_call_output ${callId} has no matching function_call in input`;
    }
  }

  return undefined;
}

/**
 * Check if validation failed
 */
export function isValidationFailure(
  result: RequestValidationResult,
): result is { valid: false; error: string } {
  return !result.valid;
}

/* =============================================================================
 * INPUT CONVERSION
 * ============================================================================= */

/** A text or image content part in the shape LibreChat persists. */
export type InternalContentPart = {
  type: string;
  text?: string;
  image_url?: string | { url?: string; detail?: string };
  detail?: string;
};

/** A replayed tool exchange, in the content-part shape LibreChat persists. */
export type InternalToolCallPart = {
  type: ContentTypes.TOOL_CALL;
  responseItemId?: string;
  tool_call: {
    id: string;
    name: string;
    /** Raw JSON string as the caller sent it; `formatAgentMessages` parses it. */
    args: string;
    /** The caller's result for this call. Present on every replayed pair. */
    output: string | InternalContentPart[];
  };
};

/**
 * Internal message format (LibreChat-compatible).
 *
 * There is deliberately no `tool` role and no `tool_call_id`: a tool result
 * belongs to the `tool_call` part of the assistant turn that made the call.
 * `formatMessage` has no branch for a tool role, so such a message formats as a
 * SystemMessage and breaks the conversation for providers that accept a system
 * message only in first position.
 */
export type InternalMessage = {
  [submittedResponseItem]?: string;
  [submittedFiles]?: FilePlace[];
  messageId?: string;
  role: 'system' | 'user' | 'assistant';
  content: string | Array<InternalContentPart | InternalToolCallPart>;
  name?: string;
  clientToolOrigin?: { responseId: string; callIds: string[] };
  responseFileReplay?: string;
};

function isInputMessage(
  item: InputItem | null | undefined,
): item is Extract<InputItem, { role: string }> {
  if (item?.type === 'message') return true;
  if (item == null || item.type !== undefined || !('role' in item)) return false;
  return (
    item.role === 'user' ||
    item.role === 'assistant' ||
    item.role === 'system' ||
    item.role === 'developer'
  );
}

/** Version 1 is retained for terminal receipts prepared before role-only input was supported. */
export function convertInputToMessages(
  input: string | InputItem[],
  version: 1 | 2 = 2,
  files?: ReadonlyMap<object, DocumentBlock | InternalContentPart>,
): InternalMessage[] {
  // Simple string input becomes a user message
  if (typeof input === 'string') {
    return [{ role: 'user', content: input }];
  }

  const messages: InternalMessage[] = [];
  const outputsByCallId = collectFunctionCallOutputs(input, files);
  /**
   * The assistant message collecting the current run of consecutive
   * `function_call` items. A parallel batch arrives as several calls in a row
   * and belongs on ONE assistant turn, so providers that pair tool results
   * against the calls of a single turn see the batch as it was issued.
   */
  let pendingToolCallMessage: InternalMessage | null = null;

  for (const item of input) {
    if (item.type === 'item_reference') {
      // Skip item references - they're handled by previous_response_id
      continue;
    }

    if (item.type !== 'function_call') {
      pendingToolCallMessage = null;
    }

    if (isInputMessage(item) && (version === 2 || item.type === 'message')) {
      const messageItem = item;

      let content: InternalMessage['content'];
      let named: FilePlace[] = [];

      if (typeof messageItem.content === 'string') {
        content = messageItem.content;
      } else if (Array.isArray(messageItem.content)) {
        content = convertContentParts(messageItem.content, files);
        named = messageItem.role === 'user' ? readFilePlaces(messageItem.content) : [];
      } else {
        content = '';
      }

      // Map developer role to system (LibreChat convention)
      let role: InternalMessage['role'];
      if (messageItem.role === 'developer') {
        role = 'system';
      } else if (messageItem.role === 'user') {
        role = 'user';
      } else if (messageItem.role === 'assistant') {
        role = 'assistant';
      } else if (messageItem.role === 'system') {
        role = 'system';
      } else {
        role = 'user';
      }

      messages.push({
        role,
        content,
        ...(named.length && { [submittedFiles]: named }),
        ...(messageItem.role === 'assistant' &&
          isResponseItemId(messageItem.id) && { [submittedResponseItem]: messageItem.id }),
      });
    }

    /**
     * A replayed call and its result become ONE `tool_call` content part on an
     * assistant message, which is how LibreChat persists a tool exchange and
     * the only shape `formatAgentMessages` reads: it emits the provider's
     * tool-use block from the part and the paired tool result from
     * `tool_call.output`. The OpenAI-style `{ role: 'tool' }` message this
     * used to produce has no branch in `formatMessage`, which turned it into a
     * SystemMessage mid-conversation — rejected outright by providers that
     * allow a system message only as the first one.
     *
     * `function_call_output` items are consumed here through `outputsByCallId`,
     * not emitted on their own; ingress validation has already established
     * that a caller-executed call has exactly one output and vice versa.
     *
     * A call with no output is one of the server's own, replayed from a
     * previous response that never carried a result for it. It is dropped:
     * replaying it with an empty result would put an unanswered tool call in
     * front of the provider, which is what the pairing rule exists to prevent.
     */
    if (item.type === 'function_call') {
      const fcItem = item as FunctionCallItemParam;
      const output = outputsByCallId.get(fcItem.call_id);
      if (output === undefined) {
        continue;
      }
      const part: InternalToolCallPart = {
        type: ContentTypes.TOOL_CALL,
        ...(version === 2 && {
          responseItemId: isNonEmptyString(fcItem.id)
            ? fcItem.id
            : `fc_${createHash('sha256').update(fcItem.call_id).digest('hex').slice(0, 32)}`,
        }),
        tool_call: {
          id: fcItem.call_id,
          name: fcItem.name,
          args: fcItem.arguments,
          output,
        },
      };

      if (pendingToolCallMessage != null && Array.isArray(pendingToolCallMessage.content)) {
        pendingToolCallMessage.content.push(part);
      } else {
        pendingToolCallMessage = { role: 'assistant', content: [part] };
        messages.push(pendingToolCallMessage);
      }
    }

    // Reasoning items are typically not passed back as input
    // They're model-generated and may be encrypted
  }

  return messages;
}

/** The stored files that content parts name, by their places in what `convertContentParts` makes. */
function readFilePlaces(parts: (InputContent | ModelContent)[]): FilePlace[] {
  let part = 0;
  return parts.flatMap((source) => {
    if (!convertContentParts([source]).length) return [];
    const named = readPartFileIds([source]).map((file_id) => ({ file_id, part }));
    part += 1;
    return named;
  });
}

/** Maps Open Responses content parts to the content parts LibreChat persists. */
function convertContentParts(
  parts: (InputContent | ModelContent)[],
  files?: ReadonlyMap<object, DocumentBlock | InternalContentPart>,
): InternalContentPart[] {
  return parts
    .filter((part): part is InputContent | ModelContent => part != null)
    .map((part): InternalContentPart | null => {
      if (part.type === 'input_text' || part.type === 'output_text') {
        return { type: 'text', text: (part as { text?: string }).text ?? '' };
      }
      if (part.type === 'refusal') {
        return { type: 'text', text: (part as { refusal?: string }).refusal ?? '' };
      }
      if (part.type === 'input_image') {
        const resolved = files?.get(part);
        if (resolved) return resolved;
        const imageUrl = (part as { image_url?: string }).image_url;
        if (!imageUrl) {
          return { type: 'text', text: '[Image]' };
        }
        return {
          type: 'image_url',
          image_url: {
            url: imageUrl,
            detail: (part as { detail?: string }).detail,
          },
        };
      }
      if (part.type === 'input_file') {
        const document = files?.get(part);
        if (document) return document;
        const filePart = part as { filename?: string };
        return { type: 'text', text: `[File: ${filePart.filename ?? 'unknown'}]` };
      }
      return null;
    })
    .filter((part): part is InternalContentPart => part != null);
}

/**
 * File-policy fragments for the media parts in `input`: each file name and each
 * non-inline image URL, whether it arrives in a `message` or in a
 * `function_call_output` content array. Conversion turns these parts into text
 * and `image_url` blocks, so the message traversal alone never sees them as files.
 */
export function extractResponseInputFileContent(
  input: string | InputItem[] | undefined,
): TextContentFragment[] {
  const fragments: TextContentFragment[] = [];
  if (!Array.isArray(input)) {
    return fragments;
  }
  for (const item of input) {
    let parts: unknown;
    if (isInputMessage(item)) {
      parts = item.content;
    } else if (item?.type === 'function_call_output') {
      parts = (item as { output?: unknown }).output;
    }
    if (!Array.isArray(parts)) {
      continue;
    }
    for (const part of parts as Array<Partial<InputContent> | null>) {
      if (part?.type === 'input_file') {
        fragments.push(...extractFileContent({ name: part.filename, uri: part.file_url }));
        continue;
      }
      if (
        part?.type === 'input_image' &&
        typeof part.image_url === 'string' &&
        !part.image_url.startsWith('data:')
      ) {
        fragments.push(...extractFileContent({ uri: part.image_url }));
      }
    }
  }
  return fragments;
}

/**
 * A tool output with a native Responses file, in Responses parts throughout: the provider takes
 * such a list only when every part uses its vocabulary. Any other output is returned unchanged.
 */
export function toToolOutput(parts: InternalContentPart[]): InternalContentPart[] {
  if (!parts.some((part) => part.type === 'input_file')) {
    return parts;
  }
  return parts.map((part) => {
    if (part.type === 'text') {
      return { type: 'input_text', text: part.text };
    }
    if (part.type !== 'image_url' || typeof part.image_url !== 'object') {
      return part;
    }
    const { url, detail } = part.image_url;
    return { type: 'input_image', image_url: url, detail: detail ?? 'auto' };
  });
}

/** Indexes every `function_call_output` in the input by its `call_id`. */
function collectFunctionCallOutputs(
  input: InputItem[],
  files?: ReadonlyMap<object, DocumentBlock | InternalContentPart>,
): Map<string, InternalToolCallPart['tool_call']['output']> {
  const outputs = new Map<string, InternalToolCallPart['tool_call']['output']>();
  for (const item of input) {
    if (item.type === 'function_call_output') {
      const fcoItem = item as FunctionCallOutputItemParam;
      if (typeof fcoItem.output === 'string') {
        outputs.set(fcoItem.call_id, fcoItem.output);
        continue;
      }
      outputs.set(fcoItem.call_id, toToolOutput(convertContentParts(fcoItem.output, files)));
    }
  }
  return outputs;
}

/* =============================================================================
 * ERROR RESPONSE
 * ============================================================================= */

/**
 * Send an error response in Open Responses format
 */
export function sendResponsesErrorResponse(
  res: ServerResponse,
  statusCode: number,
  message: string,
  type: string = 'invalid_request',
  code?: string,
  /** The failure answered: a run refused for an MCP server it needs names each server's state. */
  cause?: unknown,
): void {
  res.status(statusCode).json(
    withRefusedMCP(
      {
        error: {
          type,
          message,
          code: code ?? null,
          param: null,
        },
      },
      cause,
    ),
  );
}

/* =============================================================================
 * RESPONSE CONTEXT
 * ============================================================================= */

/**
 * Generate a unique response ID
 */
export function generateResponseId(): string {
  return `resp_${Date.now().toString(36)}${Math.random().toString(36).substring(2, 8)}`;
}

/**
 * Create a response context from request
 */
export function createResponseContext(
  request: ResponseRequest,
  responseId?: string,
): ResponseContext {
  return {
    responseId: responseId ?? generateResponseId(),
    model: request.model,
    createdAt: Math.floor(Date.now() / 1000),
    previousResponseId: request.previous_response_id,
    instructions: request.instructions,
  };
}

/* =============================================================================
 * STREAMING SETUP
 * ============================================================================= */

export { setupStreamingResponse } from '../sse';

/* =============================================================================
 * STREAM HANDLER FACTORY
 * ============================================================================= */

/**
 * State for tracking streaming progress
 */
interface StreamState {
  messageStarted: boolean;
  messageContentStarted: boolean;
  reasoningStarted: boolean;
  reasoningContentStarted: boolean;
  activeToolCalls: Set<string>;
  completedToolCalls: Set<string>;
  /** Calls to a caller-executed tool — the subset the run has to terminate itself. */
  clientToolCalls: Set<string>;
}

/**
 * One streamed fragment, as the agents SDK forwards LangChain tool call chunks. The chunk that
 * opens a call carries its `id` and `name`; the ones that continue it carry only arguments.
 */
interface ToolCallChunk {
  id?: string;
  name?: string;
  index?: number;
  args?: string;
}

/**
 * Arguments as they appear on a completed model message, keyed by call id.
 *
 * The agents SDK only streams argument fragments when the provider sends the call in pieces; a
 * call that arrives whole is dispatched with its arguments already parsed and no deltas follow.
 * The completed message carries both cases, so it is the reliable source for any call whose
 * arguments never arrived as fragments.
 */
function completedToolCallArguments(data: unknown): Array<{ id: string; args: string }> {
  const endData = data as { output?: { tool_calls?: Array<{ id?: string; args?: unknown }> } };
  const toolCalls = endData?.output?.tool_calls;
  if (!Array.isArray(toolCalls)) {
    return [];
  }

  const resolved: Array<{ id: string; args: string }> = [];
  for (const tc of toolCalls) {
    const id = tc.id ?? '';
    if (!id || tc.args == null) {
      continue;
    }
    resolved.push({ id, args: typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args) });
  }
  return resolved;
}

function completedToolRound(
  calls: ReadonlyArray<{ id: string }>,
  read: (id: string) => string | undefined,
): string | undefined {
  for (const call of calls) {
    const round = read(call.id);
    if (round) return round;
  }
  return calls[0]?.id;
}

/**
 * Whether streamed argument text is a whole JSON value. A provider's own fragments are kept when
 * they are; text that is not was cut short, because its continuation chunks never reached a call
 * the run knew, and the completed message has to supply it.
 */
function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

interface ToolCallChunkResolver {
  registerStep: (stepId: string, callIds: string[]) => void;
  resolve: (stepId: string, chunk: ToolCallChunk, invocation?: string) => string | undefined;
}

/**
 * The model call a streamed chunk came from, read from the metadata the SDK dispatches it with.
 *
 * Once a tool call is marked as invoked the SDK starts a new run step partway through the model
 * call, so the step cannot say which call an index-only chunk continues; the graph node and step
 * that issued the model call still can.
 */
function invocationScope(metadata: unknown): string | undefined {
  const meta = metadata as
    | {
        run_id?: unknown;
        thread_id?: unknown;
        langgraph_node?: unknown;
        langgraph_step?: unknown;
        langgraph_checkpoint_ns?: unknown;
        checkpoint_ns?: unknown;
      }
    | null
    | undefined;
  if (typeof meta?.langgraph_node !== 'string' || typeof meta.langgraph_step !== 'number') {
    return undefined;
  }
  return JSON.stringify([
    meta.run_id ?? '',
    meta.thread_id ?? '',
    meta.langgraph_node,
    meta.langgraph_step,
    meta.langgraph_checkpoint_ns ?? meta.checkpoint_ns ?? '',
  ]);
}

/**
 * Matches a streamed argument fragment to the tool call it belongs to.
 *
 * A chunk's `index` is provider-relative: Anthropic numbers content blocks, so thinking and text
 * blocks consume values, and the numbering restarts on every step. It is therefore not an offset
 * into the run's tool calls, and using it as one appends arguments to the wrong call as soon as a
 * run makes more than one. Chunks are matched by id, falling back to the index recorded alongside
 * that id within the same step, then within the same model call when the SDK has moved the chunk
 * to a new step, and finally to a step that holds exactly one call.
 */
function createToolCallChunkResolver(): ToolCallChunkResolver {
  const indexToCallId = new Map<string, Map<number, string>>();
  const invocationIndexToCallId = new Map<string, Map<number, string>>();
  const stepCallIds = new Map<string, string[]>();
  const indexes = (scopes: Map<string, Map<number, string>>, key: string): Map<number, string> => {
    let byIndex = scopes.get(key);
    if (!byIndex) {
      byIndex = new Map<number, string>();
      scopes.set(key, byIndex);
    }
    return byIndex;
  };

  return {
    registerStep: (stepId: string, callIds: string[]): void => {
      stepCallIds.set(stepId, callIds);
    },

    resolve: (stepId: string, chunk: ToolCallChunk, invocation?: string): string | undefined => {
      const byIndex = indexes(indexToCallId, stepId);
      const byInvocation =
        invocation === undefined ? undefined : indexes(invocationIndexToCallId, invocation);

      if (chunk.id != null && chunk.id !== '') {
        if (chunk.index != null) {
          byIndex.set(chunk.index, chunk.id);
          byInvocation?.set(chunk.index, chunk.id);
        }
        return chunk.id;
      }

      if (chunk.index != null) {
        const mapped = byIndex.get(chunk.index) ?? byInvocation?.get(chunk.index);
        if (mapped != null) {
          return mapped;
        }
      }

      const callIds = stepCallIds.get(stepId);
      return callIds?.length === 1 ? callIds[0] : undefined;
    },
  };
}

/** Why a stream ends without a completed response. */
export type ResponseStreamFailure = Pick<ResponseError, 'message' | 'code'> &
  Partial<Pick<ResponseError, 'type'>>;

/**
 * Create LibreChat event handlers that emit Open Responses events
 */
export function createResponsesEventHandlers(config: StreamHandlerConfig): {
  handlers: Record<string, { handle: (event: string, data: unknown, metadata?: unknown) => void }>;
  state: StreamState;
  finalizeStream: (usage?: Usage, accounting?: ResponseAccounting, response?: Response) => void;
  /** `openItems`: how the items that are still open end, `completed` when left out. */
  prepareStreamResponse: (
    usage?: Usage,
    accounting?: ResponseAccounting,
    openItems?: ItemStatus,
  ) => Response;
  failStream: (failure: ResponseStreamFailure) => void;
  emitClientToolDeferral: (callId: string, output: string) => void;
} {
  const resolveMcpServerName = config.agentToolContexts
    ? createMcpServerNameResolver(config.agentToolContexts)
    : null;
  const resolveStepAgentId = (metadata: unknown): string | undefined => {
    const meta = metadata as { agent_id?: unknown; agentId?: unknown } | null | undefined;
    if (typeof meta?.agent_id === 'string') {
      return meta.agent_id;
    }
    if (typeof meta?.agentId === 'string') {
      return meta.agentId;
    }
    return config.defaultAgentId;
  };
  const state: StreamState = {
    messageStarted: false,
    messageContentStarted: false,
    reasoningStarted: false,
    reasoningContentStarted: false,
    activeToolCalls: new Set(),
    completedToolCalls: new Set(),
    clientToolCalls: new Set(),
  };

  const chunkResolver = createToolCallChunkResolver();
  const completeToolCall = (callId: string, output: string, args?: string): void => {
    if (!state.activeToolCalls.has(callId) || state.completedToolCalls.has(callId)) return;
    const streamed = config.tracker.accumulatedArguments.get(callId) ?? '';
    if (args != null && args.startsWith(streamed) && args.length > streamed.length)
      emitFunctionCallArgumentsDelta(config, callId, args.slice(streamed.length));
    else if (args != null && args !== streamed) {
      config.tracker.accumulatedArguments.set(callId, args);
      const item = config.tracker.functionCalls.get(callId);
      if (item) item.arguments = args;
    }
    state.completedToolCalls.add(callId);
    emitFunctionCallArgumentsDone(config, callId);
    emitFunctionCallItemDone(config, callId);
    emitFunctionCallOutputItem(config, callId, output);
  };
  let modelEndedClientCalls: Set<string> | undefined;
  let pendingClientToolDeferrals: Map<string, string> | undefined;

  /**
   * Ensure message item is started
   */
  const ensureMessageStarted = (): void => {
    if (!state.messageStarted) {
      emitMessageItemAdded(config);
      state.messageStarted = true;
    }
  };

  const textBlocks = new ResponseTextBlocks();
  const acceptText = (index: number, text: string, annotations: Annotation[]) => {
    ensureMessageStarted();
    const tracker = config.tracker;
    const message = tracker.currentMessage!;
    tracker.currentContentIndex = index;
    if (message.content[index] == null) emitTextContentPartAdded(config);
    state.messageContentStarted = true;
    const part = message.content[index] as OutputTextContent;
    tracker.accumulatedText = part.text;
    if (text) {
      emitOutputTextDelta(config, text);
      part.text = tracker.accumulatedText;
    }
    for (const annotation of annotations) {
      const annotationIndex = part.annotations.push(annotation) - 1;
      writeEvent(config.res, {
        type: 'response.output_text.annotation.added',
        sequence_number: tracker.nextSequence(),
        item_id: message.id,
        output_index: tracker.items.indexOf(message),
        content_index: index,
        annotation_index: annotationIndex,
        annotation,
      });
    }
  };

  /**
   * Ensure reasoning item is started
   */
  const ensureReasoningStarted = (): void => {
    if (!state.reasoningStarted) {
      emitReasoningItemAdded(config);
      state.reasoningStarted = true;
    }
  };

  /**
   * Ensure reasoning content part is started
   */
  const ensureReasoningContentStarted = (): void => {
    ensureReasoningStarted();
    if (!state.reasoningContentStarted) {
      emitReasoningContentPartAdded(config);
      state.reasoningContentStarted = true;
    }
  };

  /**
   * Closes a caller-executed call that the server answered itself, and emits
   * the answer as a `function_call_output` item.
   *
   * Without the output item the call is indistinguishable from one handed back
   * for the caller to run, so a caller would execute a tool the model was told
   * to re-issue — and a side-effecting tool would run twice.
   */
  const deliverClientToolDeferral = (callId: string, output: string): void => {
    if (state.completedToolCalls.has(callId)) {
      return;
    }
    state.completedToolCalls.add(callId);
    emitFunctionCallArgumentsDone(config, callId);
    emitFunctionCallItemDone(config, callId);
    emitFunctionCallOutputItem(config, callId, output);
  };

  const emitClientToolDeferral = (callId: string, output: string): void => {
    if (!state.activeToolCalls.has(callId) || state.completedToolCalls.has(callId)) {
      return;
    }
    // A tool-execute event can beat the model-end event that contains the
    // authoritative arguments. Keep the result pending until they arrive.
    if (modelEndedClientCalls?.has(callId)) {
      deliverClientToolDeferral(callId, output);
      return;
    }
    (pendingClientToolDeferrals ??= new Map()).set(callId, output);
  };

  /**
   * Terminate the still-open calls to a caller-executed tool.
   *
   * `on_tool_end` terminates a call the server ran, which a caller-executed
   * tool never is — the whole point is that the server hands it back. Without
   * this, a streaming caller gets `output_item.added` plus argument deltas and
   * then `response.completed`, with no `function_call_arguments.done` to mark
   * the arguments final, and the item it is expected to act on stays
   * `in_progress` inside a response that claims to be completed. A caller that
   * waits for the terminating event before running the tool, as the streaming
   * lifecycle tells it to, would wait forever.
   *
   * Server-owned calls close only on SDK-reported completion. Finalization must
   * not fabricate a result for a tool that never finished.
   *
   * Idempotent in both directions: a call already closed by `on_tool_end` is
   * skipped, and marking it closed keeps `on_tool_end` from emitting a second
   * pair afterwards. Arguments are complete by this point — `on_chat_model_end`
   * backfills a delta for any call whose arguments the provider sent whole
   * rather than streamed.
   */
  const closeOpenClientToolCalls = (): void => {
    for (const callId of state.clientToolCalls) {
      if (state.completedToolCalls.has(callId)) {
        continue;
      }
      state.completedToolCalls.add(callId);
      emitFunctionCallArgumentsDone(config, callId);
      emitFunctionCallItemDone(config, callId);
    }
  };

  /**
   * End the calls that a run left without a result when it ended early. The response leaves them
   * out, so a caller that was told of one has to hear that it is over. Their arguments may be cut
   * off and are never announced as done.
   */
  const closeUnfinishedCalls = (): void => {
    for (const [callId, { status }] of config.tracker.functionCalls) {
      if (status !== 'in_progress') continue;
      state.completedToolCalls.add(callId);
      emitFunctionCallItemDone(config, callId, 'incomplete');
    }
  };

  /**
   * Close any open content streams
   */
  const closeOpenStreams = (status?: ItemStatus): void => {
    // Close message content if open
    if (state.messageContentStarted) {
      for (const [index, part] of config.tracker.currentMessage!.content.entries()) {
        if (part.type !== 'output_text') continue;
        config.tracker.currentContentIndex = index;
        config.tracker.accumulatedText = part.text;
        emitOutputTextDone(config);
        emitTextContentPartDone(config);
      }
      textBlocks.clear();
      state.messageContentStarted = false;
    }

    // Close message item if open
    if (state.messageStarted) {
      emitMessageItemDone(config, status);
      state.messageStarted = false;
    }

    // Close reasoning content if open
    if (state.reasoningContentStarted) {
      emitReasoningDone(config);
      emitReasoningContentPartDone(config);
      state.reasoningContentStarted = false;
    }

    // Close reasoning item if open
    if (state.reasoningStarted) {
      emitReasoningItemDone(config, status);
      state.reasoningStarted = false;
    }
  };

  /**
   * Opens the `function_call` item for a call the model has announced.
   *
   * A run step announces a call, and so does the delta that opens one: once a
   * caller-executed call is marked as invoked, the SDK starts a new step for the
   * rest of the turn and every later call arrives as a delta alone.
   */
  const announceToolCall = (callId: string, name: string, agentId: string | undefined): void => {
    const isClientTool = config.clientToolNames?.has(name) === true;
    if (resolveMcpServerName && !isClientTool && name) {
      const serverName = resolveMcpServerName(name, agentId);
      if (serverName) {
        config.tracker.mcpServerNames?.set(callId, serverName);
      }
    }

    if (!state.activeToolCalls.has(callId)) {
      state.activeToolCalls.add(callId);
      /* Recorded at announcement, while the name is in hand: the
         terminating events are emitted much later, from finalization,
         where only the call id is available. */
      if (isClientTool) {
        state.clientToolCalls.add(callId);
      }
      emitFunctionCallItemAdded(config, callId, name);
    }
  };

  const handlers = {
    /**
     * Handle text message deltas
     */
    on_message_delta: {
      handle: (_event: string, data: unknown): void => {
        textBlocks.read(data, acceptText);
      },
    },

    /**
     * Handle reasoning deltas
     */
    on_reasoning_delta: {
      handle: (_event: string, data: unknown): void => {
        const deltaData = data as {
          delta?: { content?: Array<{ type: string; text?: string; think?: string }> };
        };
        const content = deltaData?.delta?.content;

        if (Array.isArray(content)) {
          for (const part of content) {
            const text = part.think || part.text;
            if (text) {
              ensureReasoningContentStarted();
              emitReasoningDelta(config, text);
            }
          }
        }
      },
    },

    /**
     * Handle run step (tool call initiation)
     */
    on_run_step: {
      handle: (_event: string, data: unknown, metadata?: unknown): void => {
        const stepData = data as {
          id?: string;
          roundId?: string;
          stepDetails?: { type: string; tool_calls?: Array<{ id?: string; name?: string }> };
        };
        const stepDetails = stepData?.stepDetails;

        if (stepDetails?.type === 'tool_calls' && stepDetails.tool_calls) {
          // Close any open message/reasoning before tool calls
          closeOpenStreams();

          const agentId = resolveMcpServerName ? resolveStepAgentId(metadata) : undefined;
          const stepCallIds: string[] = [];
          for (const tc of stepDetails.tool_calls) {
            const callId = tc.id ?? '';

            if (!callId) {
              continue;
            }

            stepCallIds.push(callId);
            announceToolCall(callId, tc.name ?? '', agentId);
            const call = config.tracker.functionCalls.get(callId);
            if (call && stepData.roundId) call[responseToolRound] = stepData.roundId;
          }
          chunkResolver.registerStep(stepData?.id ?? '', stepCallIds);
        }
      },
    },

    /**
     * Handle run step delta (tool call argument streaming)
     */
    on_run_step_delta: {
      handle: (_event: string, data: unknown, metadata?: unknown): void => {
        const deltaData = data as {
          id?: string;
          delta?: { type: string; tool_calls?: ToolCallChunk[] };
        };
        const delta = deltaData?.delta;

        if (delta?.type === 'tool_calls' && delta.tool_calls) {
          const invocation = invocationScope(metadata);
          for (const tc of delta.tool_calls) {
            /* A call after the first of a streamed batch can be opened by this chunk alone. */
            if (tc.id && tc.name && !state.activeToolCalls.has(tc.id)) {
              closeOpenStreams();
              announceToolCall(
                tc.id,
                tc.name,
                resolveMcpServerName ? resolveStepAgentId(metadata) : undefined,
              );
            }
            // Resolved before the empty-args check so an id-bearing opening chunk is recorded.
            const callId = chunkResolver.resolve(deltaData?.id ?? '', tc, invocation);
            const args = typeof tc.args === 'string' ? tc.args : '';
            if (!args || !callId || state.completedToolCalls.has(callId)) {
              continue;
            }

            emitFunctionCallArgumentsDelta(config, callId, args);
          }
        }
      },
    },

    /**
     * Handle tool end (tool execution complete)
     */
    on_tool_end: {
      handle: (_event: string, data: unknown): void => {
        const toolData = data as { tool_call_id?: string; output?: string };
        const callId = toolData?.tool_call_id;
        const output = toolData?.output ?? '';

        if (callId) completeToolCall(callId, output);
      },
    },

    on_run_step_completed: {
      handle: (_event: string, data: unknown): void => {
        const call = completedRunStepTool(data);
        if (call) completeToolCall(call.id, call.output, call.args);
      },
    },

    /**
     * Handle chat model end (usage collection)
     */
    on_chat_model_end: {
      handle: (_event: string, data: unknown): void => {
        const endData = data as {
          output?: {
            usage_metadata?: ModelUsageMetadata;
          };
        };

        const usage = endData?.output?.usage_metadata;
        if (usage) {
          accumulateResponseUsage(config.tracker.usage, usage);
        }

        const completed = completedToolCallArguments(data);
        const round = completedToolRound(
          completed,
          (id) => config.tracker.functionCalls.get(id)?.[responseToolRound],
        );
        for (const { id, args } of completed) {
          const call = config.tracker.functionCalls.get(id);
          if (call) call[responseToolRound] = round;
          if (!state.activeToolCalls.has(id) || state.completedToolCalls.has(id)) {
            continue;
          }
          const streamed = config.tracker.accumulatedArguments.get(id) ?? '';
          // An early handoff mark changes the SDK's step key. If a later
          // index-only chunk lands on that new step, recover just the missing
          // suffix without duplicating fragments already sent over SSE.
          if (args.startsWith(streamed)) {
            if (args.length > streamed.length) {
              emitFunctionCallArgumentsDelta(config, id, args.slice(streamed.length));
            }
          } else if (!isCompleteJson(streamed)) {
            // The provider formatted its fragments differently from the finished message, so the
            // suffix cannot be told apart. A delta cannot be taken back; the terminating events
            // and the item carry the finished arguments instead.
            config.tracker.accumulatedArguments.set(id, args);
            const item = config.tracker.functionCalls.get(id);
            if (item) item.arguments = args;
          }
          if (state.clientToolCalls.has(id)) {
            (modelEndedClientCalls ??= new Set()).add(id);
            const deferred = pendingClientToolDeferrals?.get(id);
            if (deferred !== undefined) {
              pendingClientToolDeferrals?.delete(id);
              deliverClientToolDeferral(id, deferred);
            }
          }
        }
      },
    },
  };

  /**
   * Finalize the stream - close open items and emit completed
   */
  const prepareStreamResponse = (
    usage?: Usage,
    accounting?: ResponseAccounting,
    openItems?: ItemStatus,
  ): Response => {
    closeOpenStreams(openItems);
    for (const [callId, output] of pendingClientToolDeferrals ?? []) {
      deliverClientToolDeferral(callId, output);
    }
    if (openItems === 'incomplete') closeUnfinishedCalls();
    // A later step can announce a sibling before its arguments or deferral
    // are settled. Only terminate handoffs after the run has completed.
    closeOpenClientToolCalls();
    return buildResponse(config.context, config.tracker, 'completed', usage, accounting);
  };
  const finalizeStream = (
    usage?: Usage,
    accounting?: ResponseAccounting,
    response?: Response,
  ): void => {
    const prepared = response ?? prepareStreamResponse(usage, accounting);
    emitResponseCompleted(config, usage, accounting, prepared);
    writeDone(config.res);
  };

  /** Ends the stream once: a later failure of the same run has nobody left to tell. */
  const failStream = ({ type = 'server_error', message, code }: ResponseStreamFailure): void => {
    if (config.tracker.status === 'in_progress') {
      // OpenAI clients read the code, which their types require.
      emitResponseFailed(config, { type, message, code: code ?? type });
      writeDone(config.res);
    }
    config.res.end();
  };
  return {
    handlers,
    state,
    finalizeStream,
    prepareStreamResponse,
    failStream,
    emitClientToolDeferral,
  };
}

/* =============================================================================
 * NON-STREAMING AGGREGATOR
 * ============================================================================= */

/**
 * Aggregator for non-streaming responses
 */
export interface ResponseAggregator {
  textParts?: OutputTextContent[];
  textChunks: string[];
  reasoningChunks: string[];
  toolCalls: Map<
    string,
    {
      id: string;
      name: string;
      arguments: string;
      textEnd?: number;
      roundId?: string;
    }
  >;
  toolOutputs: Map<string, string>;
  /** Server-resolved MCP server names by call_id for canonical persistence */
  mcpServerNames: Map<string, string>;
  /** What the run's subagents did, by the call_id that started each, for canonical persistence */
  subagents: SubagentBuffers;
  /** The context and the cost of the run so far, for canonical persistence */
  readUsage?: () => UsageRecord | undefined;
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
  };
  addText: (text: string) => void;
  addReasoning: (text: string) => void;
  getText: () => string;
  getReasoning: () => string;
}

/**
 * Create an aggregator for non-streaming responses
 */
export function createResponseAggregator(): ResponseAggregator {
  const aggregator: ResponseAggregator = {
    textChunks: [],
    reasoningChunks: [],
    toolCalls: new Map(),
    toolOutputs: new Map(),
    mcpServerNames: new Map(),
    subagents: new Map(),
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    },
    addText: (text: string) => {
      aggregator.textChunks.push(text);
    },
    addReasoning: (text: string) => {
      aggregator.reasoningChunks.push(text);
    },
    getText: () => aggregator.textChunks.join(''),
    getReasoning: () => aggregator.reasoningChunks.join(''),
  };
  return aggregator;
}

/** The items of everything aggregated so far, in the order a response lists them. */
export function buildAggregatedOutput(aggregator: ResponseAggregator): Response['output'] {
  const output: Response['output'] = [];

  // Add reasoning item if present
  const reasoningText = aggregator.getReasoning();
  if (reasoningText) {
    output.push({
      type: 'reasoning',
      id: `reason_${Date.now().toString(36)}`,
      status: 'completed',
      content: [{ type: 'reasoning_text', text: reasoningText }],
      summary: [],
    });
  }

  const text = aggregator.textParts ? undefined : aggregator.getText();
  const parts =
    aggregator.textParts ??
    (text ? [{ type: 'output_text' as const, text, annotations: [], logprobs: [] }] : []);
  let offset = 0;
  const emitText = (end: number): void => {
    output.push({
      type: 'message',
      id: generateItemId('msg'),
      role: 'assistant',
      status: 'completed',
      content: parts.slice(offset, end),
    });
    offset = end;
  };

  for (const [callId, tc] of aggregator.toolCalls) {
    if (tc.textEnd != null && tc.textEnd > offset) emitText(tc.textEnd);
    output.push({
      type: 'function_call',
      id: generateItemId('fc'),
      call_id: callId,
      name: tc.name,
      arguments: tc.arguments,
      status: 'completed',
      ...(tc.roundId && { [responseToolRound]: tc.roundId }),
    });
    if (aggregator.toolOutputs.has(callId)) {
      output.push({
        type: 'function_call_output',
        id: generateItemId('fco'),
        call_id: callId,
        output: aggregator.toolOutputs.get(callId) ?? '',
        status: 'completed',
      });
    }
  }
  if (offset < parts.length || output.length === 0) emitText(parts.length);
  return output;
}

/**
 * Build a non-streaming response from aggregator
 * Includes all required fields per Open Responses spec
 */
export function buildAggregatedResponse(
  context: ResponseContext,
  aggregator: ResponseAggregator,
  usageOverride?: Usage,
  accounting?: ResponseAccounting,
): Response {
  const output = buildAggregatedOutput(aggregator);
  return {
    // Required fields per Open Responses spec
    id: context.responseId,
    object: 'response',
    ...(accounting ? { accounting } : {}),
    created_at: context.createdAt,
    completed_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    incomplete_details: null,
    model: context.model,
    previous_response_id: context.previousResponseId ?? null,
    instructions: context.instructions ?? null,
    output,
    error: null,
    tools: context.tools ?? [],
    ...(context.mcp != null && { mcp: context.mcp }),
    /** Not forwarded to the model, so reporting the request's ask would misstate the run. */
    tool_choice: 'auto',
    truncation: 'disabled',
    parallel_tool_calls: true,
    text: { format: { type: 'text' } },
    ...(context.settings ?? DEFAULT_RESPONSE_SETTINGS),
    top_logprobs: 0,
    user: null,
    usage: usageOverride ?? {
      input_tokens: aggregator.usage.inputTokens,
      output_tokens: aggregator.usage.outputTokens,
      total_tokens: aggregator.usage.inputTokens + aggregator.usage.outputTokens,
      input_tokens_details: { cached_tokens: aggregator.usage.cachedTokens },
      output_tokens_details: { reasoning_tokens: aggregator.usage.reasoningTokens },
    },
    max_tool_calls: null,
    store: context.stored === true,
    background: false,
    service_tier: 'default',
    metadata: {},
    safety_identifier: null,
    prompt_cache_key: null,
  };
}

/** Build provider-normalized Responses API usage from every billed call. */
export function buildResponsesUsage(
  collectedUsage: ReadonlyArray<UsageMetadata | null | undefined>,
): Usage {
  const { total, primary, subagent } = aggregateCollectedUsage(collectedUsage);
  return {
    input_tokens: total.inputTokens,
    output_tokens: total.outputTokens,
    total_tokens: total.totalTokens,
    input_tokens_details: { cached_tokens: total.cacheReadTokens },
    output_tokens_details: { reasoning_tokens: total.reasoningTokens },
    primary: {
      input_tokens: primary.inputTokens,
      output_tokens: primary.outputTokens,
      total_tokens: primary.totalTokens,
    },
    subagent: {
      input_tokens: subagent.inputTokens,
      output_tokens: subagent.outputTokens,
      total_tokens: subagent.totalTokens,
    },
  };
}

export interface AggregatorHandlerOptions {
  agentToolContexts?: Map<string, McpServerNameResolveContext | undefined>;
  defaultAgentId?: string;
  clientToolNames?: ReadonlySet<string>;
}

/**
 * Create event handlers for non-streaming aggregation
 */
export function createAggregatorEventHandlers(
  aggregator: ResponseAggregator,
  options?: AggregatorHandlerOptions,
): Record<
  string,
  {
    handle: (event: string, data: unknown, metadata?: unknown) => void;
  }
> {
  const textBlocks = new ResponseTextBlocks();
  const activeToolCalls = new Set<string>();
  const chunkResolver = createToolCallChunkResolver();
  const resolveMcpServerName = options?.agentToolContexts
    ? createMcpServerNameResolver(options.agentToolContexts)
    : null;
  const resolveStepAgentId = (metadata: unknown): string | undefined => {
    const meta = metadata as { agent_id?: unknown; agentId?: unknown } | null | undefined;
    if (typeof meta?.agent_id === 'string') {
      return meta.agent_id;
    }
    if (typeof meta?.agentId === 'string') {
      return meta.agentId;
    }
    return options?.defaultAgentId;
  };

  /** Records a call the model has announced, from a run step or from the delta that opens it. */
  const announceToolCall = (
    callId: string,
    name: string,
    agentId: string | undefined,
    args?: unknown,
    roundId?: string,
  ): void => {
    if (resolveMcpServerName && options?.clientToolNames?.has(name) !== true && name) {
      const serverName = resolveMcpServerName(name, agentId);
      if (serverName) {
        aggregator.mcpServerNames?.set(callId, serverName);
      }
    }

    if (!activeToolCalls.has(callId)) {
      activeToolCalls.add(callId);
      // A provider that does not stream its arguments delivers them here instead.
      const seeded = typeof args === 'string' ? args : '';
      aggregator.toolCalls.set(callId, {
        id: callId,
        name,
        arguments: seeded,
        textEnd: aggregator.textParts?.length,
        roundId,
      });
    }
  };

  return {
    on_message_delta: {
      handle: (_event: string, data: unknown): void => {
        textBlocks.read(data, (index, text, annotations) => {
          const parts = (aggregator.textParts ??= []);
          const part = (parts[index] ??= {
            type: 'output_text',
            text: '',
            annotations: [],
            logprobs: [],
          });
          if (text) {
            aggregator.addText(text);
            part.text += text;
          }
          for (const annotation of annotations) part.annotations.push(annotation);
        });
      },
    },

    on_reasoning_delta: {
      handle: (_event: string, data: unknown): void => {
        const deltaData = data as {
          delta?: { content?: Array<{ type: string; text?: string; think?: string }> };
        };
        const content = deltaData?.delta?.content;

        if (Array.isArray(content)) {
          for (const part of content) {
            const text = part.think || part.text;
            if (text) {
              aggregator.addReasoning(text);
            }
          }
        }
      },
    },

    on_run_step: {
      handle: (_event: string, data: unknown, metadata?: unknown): void => {
        const stepData = data as {
          id?: string;
          roundId?: string;
          stepDetails?: {
            type: string;
            tool_calls?: Array<{ id?: string; name?: string; args?: unknown }>;
          };
        };
        const stepDetails = stepData?.stepDetails;

        if (stepDetails?.type === 'tool_calls' && stepDetails.tool_calls) {
          const agentId = resolveMcpServerName ? resolveStepAgentId(metadata) : undefined;
          const stepCallIds: string[] = [];
          for (const tc of stepDetails.tool_calls) {
            const callId = tc.id ?? '';

            if (!callId) {
              continue;
            }

            stepCallIds.push(callId);
            announceToolCall(callId, tc.name ?? '', agentId, tc.args, stepData.roundId);
          }
          chunkResolver.registerStep(stepData?.id ?? '', stepCallIds);
        }
      },
    },

    on_run_step_delta: {
      handle: (_event: string, data: unknown, metadata?: unknown): void => {
        const deltaData = data as {
          id?: string;
          delta?: { type: string; tool_calls?: ToolCallChunk[] };
        };
        const delta = deltaData?.delta;

        if (delta?.type === 'tool_calls' && delta.tool_calls) {
          const invocation = invocationScope(metadata);
          for (const tc of delta.tool_calls) {
            /* A call after the first of a streamed batch can be opened by this chunk alone. */
            if (tc.id && tc.name && !activeToolCalls.has(tc.id)) {
              announceToolCall(
                tc.id,
                tc.name,
                resolveMcpServerName ? resolveStepAgentId(metadata) : undefined,
              );
            }
            // Resolved before the empty-args check so an id-bearing opening chunk is recorded.
            const callId = chunkResolver.resolve(deltaData?.id ?? '', tc, invocation);
            const args = typeof tc.args === 'string' ? tc.args : '';
            if (!args || !callId || aggregator.toolOutputs.has(callId)) {
              continue;
            }

            const existing = aggregator.toolCalls.get(callId);
            if (existing) {
              existing.arguments += args;
            }
          }
        }
      },
    },

    on_tool_end: {
      handle: (_event: string, data: unknown): void => {
        const toolData = data as { tool_call_id?: string; output?: string };
        const callId = toolData?.tool_call_id;
        const output = toolData?.output ?? '';

        if (callId && !aggregator.toolOutputs.has(callId)) {
          aggregator.toolOutputs.set(callId, output);
        }
      },
    },

    on_run_step_completed: {
      handle: (_event: string, data: unknown): void => {
        const call = completedRunStepTool(data);
        if (call && aggregator.toolCalls.has(call.id) && !aggregator.toolOutputs.has(call.id)) {
          if (call.args != null) aggregator.toolCalls.get(call.id)!.arguments = call.args;
          aggregator.toolOutputs.set(call.id, call.output);
        }
      },
    },

    on_chat_model_end: {
      handle: (_event: string, data: unknown): void => {
        const endData = data as {
          output?: {
            usage_metadata?: ModelUsageMetadata;
          };
        };

        const usage = endData?.output?.usage_metadata;
        if (usage) {
          accumulateResponseUsage(aggregator.usage, usage);
        }

        const completed = completedToolCallArguments(data);
        const round = completedToolRound(completed, (id) => aggregator.toolCalls.get(id)?.roundId);
        textBlocks.finishModelTurn();
        for (const { id, args } of completed) {
          const existing = aggregator.toolCalls.get(id);
          if (existing) {
            existing.textEnd = aggregator.textParts?.length;
            existing.roundId = round;
          }
          /* Continuation chunks can be lost when a mark moves them onto a new step, so the
             completed message supplies what the stream did not. */
          if (existing && !isCompleteJson(existing.arguments)) {
            existing.arguments = args;
          }
        }
      },
    },
  };
}
