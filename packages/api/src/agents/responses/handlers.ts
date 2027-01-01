/**
 * Open Responses API Handlers
 *
 * Semantic event emitters and response tracking for the Open Responses API.
 * Events follow the Open Responses spec with proper lifecycle management.
 */
import type { A2ADroppedFileReason, TFile } from 'librechat-data-provider';
import type { Response as ServerResponse } from 'express';
import type {
  Response,
  ResponseAccounting,
  ResponseContext,
  ResponseError,
  ResponseEvent,
  OutputItem,
  MessageItem,
  FunctionCallItem,
  FunctionCallOutputItem,
  ReasoningItem,
  OutputTextContent,
  ReasoningTextContent,
  ItemStatus,
  ResponseStatus,
  Usage,
} from './types';
import type { McpServerNameResolveContext } from '../mcpIdentity';
import type { SubagentBuffers } from '../aggregation';
import type { UsageRecord } from '../meter';
import { getRemoteAgentFileUrl } from '~/files/remote';
import { DEFAULT_RESPONSE_SETTINGS } from './settings';
import { writeGuarded } from '~/utils/events';

/* =============================================================================
 * RESPONSE TRACKER
 * ============================================================================= */

/**
 * Tracks the state of a response during streaming.
 * Manages items, sequence numbers, and accumulated content.
 */
export interface ResponseTracker {
  /** Current sequence number (monotonically increasing) */
  sequenceNumber: number;
  /** Output items being built */
  items: OutputItem[];
  /** Current message item (if any) */
  currentMessage: MessageItem | null;
  /** Current message content index */
  currentContentIndex: number;
  /** Current reasoning item (if any) */
  currentReasoning: ReasoningItem | null;
  /** Current reasoning content index */
  currentReasoningContentIndex: number;
  /** Map of function call items by call_id */
  functionCalls: Map<string, FunctionCallItem>;
  /** Map of function call outputs by call_id */
  functionCallOutputs: Map<string, FunctionCallOutputItem>;
  /** Accumulated text for current message */
  accumulatedText: string;
  /** Accumulated reasoning text */
  accumulatedReasoningText: string;
  /** Accumulated function call arguments by call_id */
  accumulatedArguments: Map<string, string>;
  /** Server-resolved MCP server names by call_id for canonical persistence */
  mcpServerNames: Map<string, string>;
  /** What the run's subagents did, by the call_id that started each, for canonical persistence */
  subagents: SubagentBuffers;
  /** The context and the cost of the run so far, for canonical persistence */
  readUsage?: () => UsageRecord | undefined;
  /** Token usage */
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens: number;
  };
  /** Response status */
  status: ResponseStatus;
  /** Get next sequence number */
  nextSequence: () => number;
}

/**
 * Create a new response tracker
 */
export function createResponseTracker(): ResponseTracker {
  const tracker: ResponseTracker = {
    sequenceNumber: 0,
    items: [],
    currentMessage: null,
    currentContentIndex: 0,
    currentReasoning: null,
    currentReasoningContentIndex: 0,
    functionCalls: new Map(),
    functionCallOutputs: new Map(),
    accumulatedText: '',
    accumulatedReasoningText: '',
    accumulatedArguments: new Map(),
    mcpServerNames: new Map(),
    subagents: new Map(),
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    },
    status: 'in_progress',
    nextSequence: () => tracker.sequenceNumber++,
  };
  return tracker;
}

/* =============================================================================
 * SSE EVENT WRITING
 * ============================================================================= */

/**
 * Write a semantic SSE event to the response.
 * The `event:` field matches the `type` in the data payload.
 */
export function writeEvent(res: ServerResponse, event: ResponseEvent): void {
  writeGuarded(res, `event: ${event.type}\n`);
  writeGuarded(res, `data: ${JSON.stringify(event)}\n\n`);
}

/**
 * Write the terminal [DONE] event
 */
export function writeDone(res: ServerResponse): void {
  writeGuarded(res, 'data: [DONE]\n\n');
}

/* =============================================================================
 * RESPONSE BUILDING
 * ============================================================================= */

/**
 * Build a Response object from context and tracker
 * Includes all required fields per Open Responses spec
 */
export function buildResponse(
  context: ResponseContext,
  tracker: ResponseTracker,
  status: ResponseStatus = 'in_progress',
  usageOverride?: Usage,
  accounting?: ResponseAccounting,
): Response {
  const isCompleted = status === 'completed';

  return {
    // Required fields
    id: context.responseId,
    object: 'response',
    ...(isCompleted && accounting ? { accounting } : {}),
    created_at: context.createdAt,
    completed_at: isCompleted ? Math.floor(Date.now() / 1000) : null,
    status,
    incomplete_details: null,
    model: context.model,
    previous_response_id: context.previousResponseId ?? null,
    instructions: context.instructions ?? null,
    output: tracker.items,
    error: null,
    tools: context.tools ?? [],
    ...(context.mcp != null && { mcp: context.mcp }),
    ...(context.refusedCalls && { refused_calls: context.refusedCalls }),
    tool_choice: 'auto',
    truncation: 'disabled',
    parallel_tool_calls: true,
    text: { format: { type: 'text' } },
    ...(context.settings ?? DEFAULT_RESPONSE_SETTINGS),
    top_logprobs: 0,
    user: null,
    usage: isCompleted
      ? (usageOverride ?? {
          input_tokens: tracker.usage.inputTokens,
          output_tokens: tracker.usage.outputTokens,
          total_tokens: tracker.usage.inputTokens + tracker.usage.outputTokens,
          input_tokens_details: { cached_tokens: tracker.usage.cachedTokens },
          output_tokens_details: { reasoning_tokens: tracker.usage.reasoningTokens },
        })
      : null,
    max_tool_calls: null,
    store: context.stored === true,
    background: false,
    service_tier: 'default',
    metadata: {},
    safety_identifier: null,
    prompt_cache_key: null,
  };
}

/* =============================================================================
 * ITEM BUILDERS
 * ============================================================================= */

let itemIdCounter = 0;

/**
 * Generate a unique item ID
 */
export function generateItemId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${(itemIdCounter++).toString(36)}`;
}

/**
 * Create a new message item
 */
export function createMessageItem(status: ItemStatus = 'in_progress'): MessageItem {
  return {
    type: 'message',
    id: generateItemId('msg'),
    role: 'assistant',
    status,
    content: [],
  };
}

/**
 * Create a new function call item
 */
export function createFunctionCallItem(
  callId: string,
  name: string,
  status: ItemStatus = 'in_progress',
): FunctionCallItem {
  return {
    type: 'function_call',
    id: generateItemId('fc'),
    call_id: callId,
    name,
    arguments: '',
    status,
  };
}

/**
 * Create a new function call output item
 */
export function createFunctionCallOutputItem(
  callId: string,
  output: string,
  status: ItemStatus = 'completed',
): FunctionCallOutputItem {
  return {
    type: 'function_call_output',
    id: generateItemId('fco'),
    call_id: callId,
    output,
    status,
  };
}

/**
 * Create a new reasoning item
 */
export function createReasoningItem(status: ItemStatus = 'in_progress'): ReasoningItem {
  return {
    type: 'reasoning',
    id: generateItemId('reason'),
    status,
    content: [],
    summary: [],
  };
}

/**
 * Create output text content
 */
export function createOutputTextContent(text: string = ''): OutputTextContent {
  return {
    type: 'output_text',
    text,
    annotations: [],
    logprobs: [],
  };
}

/**
 * Create reasoning text content
 */
export function createReasoningTextContent(text: string = ''): ReasoningTextContent {
  return {
    type: 'reasoning_text',
    text,
  };
}

/* =============================================================================
 * STREAMING EVENT EMITTERS
 * ============================================================================= */

export interface StreamHandlerConfig {
  res: ServerResponse;
  context: ResponseContext;
  tracker: ResponseTracker;
  /**
   * Names the caller declared and executes itself. A call to one of these is
   * never run by the server, so `on_tool_end` cannot terminate its item and the
   * run's own finalization has to. Omitted by every request that declares none,
   * which leaves that request's event stream untouched.
   */
  clientToolNames?: ReadonlySet<string>;
  /** Per-agent tool contexts used to resolve live MCP server identities for persistence. */
  agentToolContexts?: Map<string, McpServerNameResolveContext | undefined>;
  /** Primary agent ID fallback when run-step metadata omits an explicit agent ID. */
  defaultAgentId?: string;
}

/**
 * Emit response.created event
 * This is the first event emitted per the Open Responses spec
 */
export function emitResponseCreated(config: StreamHandlerConfig): void {
  const { res, context, tracker } = config;
  const response = buildResponse(context, tracker, 'in_progress');
  writeEvent(res, {
    type: 'response.created',
    sequence_number: tracker.nextSequence(),
    response,
  });
}

/**
 * Emit response.in_progress event
 */
export function emitResponseInProgress(config: StreamHandlerConfig): void {
  const { res, context, tracker } = config;
  const response = buildResponse(context, tracker, 'in_progress');
  writeEvent(res, {
    type: 'response.in_progress',
    sequence_number: tracker.nextSequence(),
    response,
  });
}

/**
 * Emit the event that ends a stream whose run did not fail
 */
export function emitResponseCompleted(
  config: StreamHandlerConfig,
  usage?: Usage,
  accounting?: ResponseAccounting,
  preparedResponse?: Response,
): void {
  const { res, context, tracker } = config;
  const response =
    preparedResponse ?? buildResponse(context, tracker, 'completed', usage, accounting);
  tracker.status = response.status;
  writeEvent(res, {
    type: response.status === 'incomplete' ? 'response.incomplete' : 'response.completed',
    sequence_number: tracker.nextSequence(),
    response,
  });
}

/**
 * Emit response.output_item.added event for a message
 */
export function emitMessageItemAdded(config: StreamHandlerConfig): MessageItem {
  const { res, tracker } = config;
  const item = createMessageItem('in_progress');
  tracker.currentMessage = item;
  tracker.currentContentIndex = 0;
  tracker.accumulatedText = '';
  tracker.items.push(item);

  writeEvent(res, {
    type: 'response.output_item.added',
    sequence_number: tracker.nextSequence(),
    output_index: tracker.items.length - 1,
    item,
  });

  return item;
}

/**
 * Emit response.output_item.done event for a message
 */
export function emitMessageItemDone(
  config: StreamHandlerConfig,
  status: ItemStatus = 'completed',
): void {
  const { res, tracker } = config;
  if (!tracker.currentMessage) {
    return;
  }

  tracker.currentMessage.status = status;
  const outputIndex = tracker.items.indexOf(tracker.currentMessage);

  writeEvent(res, {
    type: 'response.output_item.done',
    sequence_number: tracker.nextSequence(),
    output_index: outputIndex,
    item: tracker.currentMessage,
  });

  tracker.currentMessage = null;
}

/**
 * Emit response.content_part.added for text content
 */
export function emitTextContentPartAdded(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentMessage) {
    return;
  }

  const part = createOutputTextContent('');
  tracker.currentMessage.content.push(part);
  const outputIndex = tracker.items.indexOf(tracker.currentMessage);

  writeEvent(res, {
    type: 'response.content_part.added',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentMessage.id,
    output_index: outputIndex,
    content_index: tracker.currentContentIndex,
    part,
  });
}

/**
 * Emit response.output_text.delta event
 */
export function emitOutputTextDelta(config: StreamHandlerConfig, delta: string): void {
  const { res, tracker } = config;
  if (!tracker.currentMessage) {
    return;
  }

  tracker.accumulatedText += delta;
  const outputIndex = tracker.items.indexOf(tracker.currentMessage);

  writeEvent(res, {
    type: 'response.output_text.delta',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentMessage.id,
    output_index: outputIndex,
    content_index: tracker.currentContentIndex,
    delta,
    logprobs: [],
  });
}

/**
 * Emit response.output_text.done event
 */
export function emitOutputTextDone(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentMessage) {
    return;
  }

  const outputIndex = tracker.items.indexOf(tracker.currentMessage);
  const contentIndex = tracker.currentContentIndex;

  // Update the content part with final text
  if (tracker.currentMessage.content[contentIndex]) {
    (tracker.currentMessage.content[contentIndex] as OutputTextContent).text =
      tracker.accumulatedText;
  }

  writeEvent(res, {
    type: 'response.output_text.done',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentMessage.id,
    output_index: outputIndex,
    content_index: contentIndex,
    text: tracker.accumulatedText,
    logprobs: [],
  });
}

/**
 * Emit response.content_part.done for text content
 */
export function emitTextContentPartDone(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentMessage) {
    return;
  }

  const outputIndex = tracker.items.indexOf(tracker.currentMessage);
  const contentIndex = tracker.currentContentIndex;
  const part = tracker.currentMessage.content[contentIndex];

  if (part) {
    writeEvent(res, {
      type: 'response.content_part.done',
      sequence_number: tracker.nextSequence(),
      item_id: tracker.currentMessage.id,
      output_index: outputIndex,
      content_index: contentIndex,
      part,
    });
  }

  tracker.currentContentIndex++;
}

/* =============================================================================
 * FUNCTION CALL EVENT EMITTERS
 * ============================================================================= */

/**
 * Emit response.output_item.added for a function call
 */
export function emitFunctionCallItemAdded(
  config: StreamHandlerConfig,
  callId: string,
  name: string,
): FunctionCallItem {
  const { res, tracker } = config;
  const item = createFunctionCallItem(callId, name, 'in_progress');
  tracker.functionCalls.set(callId, item);
  tracker.accumulatedArguments.set(callId, '');
  tracker.items.push(item);

  writeEvent(res, {
    type: 'response.output_item.added',
    sequence_number: tracker.nextSequence(),
    output_index: tracker.items.length - 1,
    item,
  });

  return item;
}

/**
 * Emit response.function_call_arguments.delta event
 */
export function emitFunctionCallArgumentsDelta(
  config: StreamHandlerConfig,
  callId: string,
  delta: string,
): void {
  const { res, tracker } = config;
  const item = tracker.functionCalls.get(callId);
  if (!item) {
    return;
  }

  const accumulated = (tracker.accumulatedArguments.get(callId) ?? '') + delta;
  tracker.accumulatedArguments.set(callId, accumulated);
  item.arguments = accumulated;

  const outputIndex = tracker.items.indexOf(item);

  writeEvent(res, {
    type: 'response.function_call_arguments.delta',
    sequence_number: tracker.nextSequence(),
    item_id: item.id,
    output_index: outputIndex,
    call_id: callId,
    delta,
  });
}

/**
 * Emit response.function_call_arguments.done event
 */
export function emitFunctionCallArgumentsDone(config: StreamHandlerConfig, callId: string): void {
  const { res, tracker } = config;
  const item = tracker.functionCalls.get(callId);
  if (!item) {
    return;
  }

  const outputIndex = tracker.items.indexOf(item);
  const args = tracker.accumulatedArguments.get(callId) ?? '';

  writeEvent(res, {
    type: 'response.function_call_arguments.done',
    sequence_number: tracker.nextSequence(),
    item_id: item.id,
    output_index: outputIndex,
    call_id: callId,
    arguments: args,
  });
}

/**
 * Emit response.output_item.done for a function call
 */
export function emitFunctionCallItemDone(
  config: StreamHandlerConfig,
  callId: string,
  status: ItemStatus = 'completed',
): void {
  const { res, tracker } = config;
  const item = tracker.functionCalls.get(callId);
  if (!item) {
    return;
  }

  item.status = status;
  const outputIndex = tracker.items.indexOf(item);

  writeEvent(res, {
    type: 'response.output_item.done',
    sequence_number: tracker.nextSequence(),
    output_index: outputIndex,
    item,
  });
}

/**
 * Emit function call output item (internal tool result)
 */
export function emitFunctionCallOutputItem(
  config: StreamHandlerConfig,
  callId: string,
  output: string,
): void {
  const { res, tracker } = config;
  const item = createFunctionCallOutputItem(callId, output, 'completed');
  tracker.functionCallOutputs.set(callId, item);
  tracker.items.push(item);

  // Emit added
  writeEvent(res, {
    type: 'response.output_item.added',
    sequence_number: tracker.nextSequence(),
    output_index: tracker.items.length - 1,
    item,
  });

  // Immediately emit done since it's already complete
  writeEvent(res, {
    type: 'response.output_item.done',
    sequence_number: tracker.nextSequence(),
    output_index: tracker.items.length - 1,
    item,
  });
}

/* =============================================================================
 * REASONING EVENT EMITTERS
 * ============================================================================= */

/**
 * Emit response.output_item.added for reasoning
 */
export function emitReasoningItemAdded(config: StreamHandlerConfig): ReasoningItem {
  const { res, tracker } = config;
  const item = createReasoningItem('in_progress');
  tracker.currentReasoning = item;
  tracker.currentReasoningContentIndex = 0;
  tracker.accumulatedReasoningText = '';
  tracker.items.push(item);

  writeEvent(res, {
    type: 'response.output_item.added',
    sequence_number: tracker.nextSequence(),
    output_index: tracker.items.length - 1,
    item,
  });

  return item;
}

/**
 * Emit response.content_part.added for reasoning
 */
export function emitReasoningContentPartAdded(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentReasoning) {
    return;
  }

  const part = createReasoningTextContent('');
  if (!tracker.currentReasoning.content) {
    tracker.currentReasoning.content = [];
  }
  tracker.currentReasoning.content.push(part);
  const outputIndex = tracker.items.indexOf(tracker.currentReasoning);

  writeEvent(res, {
    type: 'response.content_part.added',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentReasoning.id,
    output_index: outputIndex,
    content_index: tracker.currentReasoningContentIndex,
    part,
  });
}

/**
 * Emit response.reasoning.delta event
 */
export function emitReasoningDelta(config: StreamHandlerConfig, delta: string): void {
  const { res, tracker } = config;
  if (!tracker.currentReasoning) {
    return;
  }

  tracker.accumulatedReasoningText += delta;
  const outputIndex = tracker.items.indexOf(tracker.currentReasoning);

  writeEvent(res, {
    type: 'response.reasoning.delta',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentReasoning.id,
    output_index: outputIndex,
    content_index: tracker.currentReasoningContentIndex,
    delta,
  });
}

/**
 * Emit response.reasoning.done event
 */
export function emitReasoningDone(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentReasoning || !tracker.currentReasoning.content) {
    return;
  }

  const outputIndex = tracker.items.indexOf(tracker.currentReasoning);
  const contentIndex = tracker.currentReasoningContentIndex;

  // Update the content part with final text
  if (tracker.currentReasoning.content[contentIndex]) {
    (tracker.currentReasoning.content[contentIndex] as ReasoningTextContent).text =
      tracker.accumulatedReasoningText;
  }

  writeEvent(res, {
    type: 'response.reasoning.done',
    sequence_number: tracker.nextSequence(),
    item_id: tracker.currentReasoning.id,
    output_index: outputIndex,
    content_index: contentIndex,
    text: tracker.accumulatedReasoningText,
  });
}

/**
 * Emit response.content_part.done for reasoning
 */
export function emitReasoningContentPartDone(config: StreamHandlerConfig): void {
  const { res, tracker } = config;
  if (!tracker.currentReasoning || !tracker.currentReasoning.content) {
    return;
  }

  const outputIndex = tracker.items.indexOf(tracker.currentReasoning);
  const contentIndex = tracker.currentReasoningContentIndex;
  const part = tracker.currentReasoning.content[contentIndex];

  if (part) {
    writeEvent(res, {
      type: 'response.content_part.done',
      sequence_number: tracker.nextSequence(),
      item_id: tracker.currentReasoning.id,
      output_index: outputIndex,
      content_index: contentIndex,
      part,
    });
  }

  tracker.currentReasoningContentIndex++;
}

/**
 * Emit response.output_item.done for reasoning
 */
export function emitReasoningItemDone(
  config: StreamHandlerConfig,
  status: ItemStatus = 'completed',
): void {
  const { res, tracker } = config;
  if (!tracker.currentReasoning) {
    return;
  }

  tracker.currentReasoning.status = status;
  const outputIndex = tracker.items.indexOf(tracker.currentReasoning);

  writeEvent(res, {
    type: 'response.output_item.done',
    sequence_number: tracker.nextSequence(),
    output_index: outputIndex,
    item: tracker.currentReasoning,
  });

  tracker.currentReasoning = null;
}

/* =============================================================================
 * ERROR HANDLING
 * ============================================================================= */

/**
 * Emit response.failed event, the end of a stream whose run failed. The response keeps what the
 * caller has already received; items that were still open are incomplete.
 */
export function emitResponseFailed(config: StreamHandlerConfig, error: ResponseError): void {
  const { res, context, tracker } = config;
  tracker.status = 'failed';
  const reasoning = tracker.currentReasoning?.content?.[tracker.currentReasoningContentIndex];
  if (reasoning?.type === 'reasoning_text') reasoning.text = tracker.accumulatedReasoningText;
  for (const item of tracker.items) if (item.status === 'in_progress') item.status = 'incomplete';
  writeEvent(res, {
    type: 'response.failed',
    sequence_number: tracker.nextSequence(),
    response: { ...buildResponse(context, tracker, 'failed'), error },
  });
}

/* =============================================================================
 * LIBRECHAT EXTENSION EVENTS
 * Custom events prefixed with 'librechat:' per Open Responses spec
 * @see https://openresponses.org/specification#extending-streaming-events
 * ============================================================================= */

/**
 * Attachment data for librechat:attachment events
 */
export interface AttachmentData {
  /** File ID in LibreChat storage */
  file_id?: string;
  /** Original filename */
  filename?: string;
  /** MIME type */
  type?: string;
  /** URL to access the file */
  url?: string;
  /** Base64-encoded image data (for inline images) */
  image_url?: string;
  /** Width for images */
  width?: number;
  /** Height for images */
  height?: number;
  /** Associated tool call ID */
  tool_call_id?: string;
  /**
   * Inline text or sanitized HTML preview (sized to MAX_TEXT_CACHE_BYTES).
   * Populated by `extractCodeArtifactText` for tool-output files: raw text
   * for plain-text artifacts, sanitized rich HTML for office formats
   * (DOCX/XLSX/CSV/PPTX). The frontend feeds HTML through the Sandpack
   * `static` template via `index.html`. Null if extraction was unavailable
   * (binary, oversized, or unsupported).
   */
  text?: string | null;
  /**
   * Format of the `text` field — `'html'` if `text` is a complete
   * sanitized HTML document the client is permitted to inject into the
   * iframe via `index.html`, `'text'` if it's plain text. Clients MUST
   * gate office-bucket routing on `textFormat === 'html'`; legacy
   * attachments and RAG-extracted plain text don't have this set and
   * must default to safe (markdown-escaped) rendering. Codex P1 review
   * on PR #12934.
   */
  textFormat?: 'html' | 'text' | null;
  /** Stable drop reason when a remote A2A returned file could not be stored */
  droppedReason?: A2ADroppedFileReason;
  /** Additional metadata */
  [key: string]: unknown;
}

/**
 * A stored file as a `librechat:attachment` event carries it. Its `url` accepts the credential the
 * run was made with; `filepath` is a browser route or a storage address. A code output that could
 * not be stored has no record, only the browser's download route.
 */
export function toAttachmentData(
  file: Partial<
    Pick<
      TFile,
      | 'file_id'
      | 'filename'
      | 'type'
      | 'filepath'
      | 'width'
      | 'height'
      | 'text'
      | 'textFormat'
      | 'status'
      | 'previewError'
    >
  > & {
    workspaceChange?: unknown;
    toolCallId?: string;
    droppedReason?: A2ADroppedFileReason;
  },
  toolCallId: string | undefined = file.toolCallId,
): AttachmentData {
  return {
    file_id: file.file_id,
    filename: file.filename,
    type: file.type,
    url: file.file_id ? getRemoteAgentFileUrl(file.file_id) : file.filepath,
    width: file.width,
    height: file.height,
    tool_call_id: toolCallId,
    text: file.text ?? null,
    textFormat: file.textFormat ?? null,
    status: file.status,
    previewError: file.previewError,
    ...(file.droppedReason !== undefined ? { droppedReason: file.droppedReason } : {}),
    workspaceChange: file.workspaceChange,
  };
}

/**
 * Emit librechat:attachment event for file/image attachments
 * This is a LibreChat extension to the Open Responses streaming protocol.
 * External clients can safely ignore these events.
 */
export function emitAttachment(
  config: StreamHandlerConfig,
  attachment: AttachmentData,
  options?: {
    messageId?: string;
    conversationId?: string;
  },
): void {
  const { res, tracker } = config;

  writeEvent(res, {
    type: 'librechat:attachment',
    sequence_number: tracker.nextSequence(),
    attachment,
    message_id: options?.messageId,
    conversation_id: options?.conversationId,
  });
}

/**
 * Write attachment event directly to response (for use outside streaming context)
 * Useful when attachment processing happens asynchronously
 */
export function writeAttachmentEvent(
  res: ServerResponse,
  sequenceNumber: number,
  attachment: AttachmentData,
  options?: {
    messageId?: string;
    conversationId?: string;
  },
): void {
  writeEvent(res, {
    type: 'librechat:attachment',
    sequence_number: sequenceNumber,
    attachment,
    message_id: options?.messageId,
    conversation_id: options?.conversationId,
  });
}
