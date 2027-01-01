/**
 * Open Responses API Types
 *
 * Types following the Open Responses specification for building multi-provider,
 * interoperable LLM interfaces. Items are the fundamental unit of context,
 * and streaming uses semantic events rather than simple deltas.
 *
 * @see https://openresponses.org/specification
 */

import type {
  Agents,
  ResponseAccounting,
  ScheduleMCPOutcome,
  ChannelRunFailureCode,
  ToolCause,
  ToolRating,
} from 'librechat-data-provider';
import type { IAgentEventActorContextMeta, StoredResponseRecord } from '@librechat/data-schemas';
import type { ProcessedToolCall, SummaryContentBlock } from '@librechat/agents';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { SubagentBuffer } from '../aggregation';
import type { RefusedCall } from '../hitl/refusals';
import type { UsageRecord } from '../meter';

export type ResponseResumeAdmissionResult =
  | {
      ok: true;
      record: StoredResponseRecord;
      status: 'ready' | 'attached';
      checkpointNamespace: string;
    }
  | { ok: false; code: 'response_resume_unavailable' };

export type {
  AccountingBasis,
  AccountingModelSource,
  ResponseAccountingCall,
  ResponseAccounting,
} from 'librechat-data-provider';

/* =============================================================================
 * ENUMS
 * ============================================================================= */

/** Item status lifecycle */
export type ItemStatus = 'in_progress' | 'incomplete' | 'completed';

/** Response status lifecycle */
export type ResponseStatus =
  | 'queued'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'incomplete'
  | 'cancelled';

/** Message roles */
export type MessageRole = 'user' | 'assistant' | 'system' | 'developer';

/** Tool choice options */
export type ToolChoiceValue = 'none' | 'auto' | 'required';

/** Truncation options */
export type TruncationValue = 'auto' | 'disabled';

/** Service tier options */
export type ServiceTier = 'auto' | 'default' | 'flex' | 'priority';

/** Reasoning effort levels */
export type ReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Reasoning summary options */
export type ReasoningSummary = 'concise' | 'detailed' | 'auto';

/* =============================================================================
 * INPUT CONTENT TYPES
 * ============================================================================= */

/** Text input content */
export interface InputTextContent {
  type: 'input_text';
  text: string;
}

/** Image input content */
export interface InputImageContent {
  type: 'input_image';
  image_url?: string;
  file_id?: string;
  detail?: 'auto' | 'low' | 'high';
}

/** File input content */
export interface InputFileContent {
  type: 'input_file';
  file_url?: string;
  detail?: 'auto' | 'low' | 'high';
  file_id?: string;
  file_data?: string;
  filename?: string;
}

/** Union of all input content types */
export type InputContent = InputTextContent | InputImageContent | InputFileContent;

/* =============================================================================
 * OUTPUT CONTENT TYPES
 * ============================================================================= */

/** Log probability for a token */
export interface LogProb {
  token: string;
  logprob: number;
  bytes?: number[];
  top_logprobs?: TopLogProb[];
}

/** Top log probability entry */
export interface TopLogProb {
  token: string;
  logprob: number;
  bytes?: number[];
}

/** Text output content */
export interface OutputTextContent {
  type: 'output_text';
  text: string;
  annotations: Annotation[];
  logprobs: LogProb[];
}

/** Refusal content */
export interface RefusalContent {
  type: 'refusal';
  refusal: string;
}

/** Union of model output content types */
export type ModelContent = OutputTextContent | RefusalContent;

/* =============================================================================
 * ANNOTATIONS
 * ============================================================================= */

/** URL citation annotation */
export interface UrlCitationAnnotation {
  type: 'url_citation';
  url: string;
  title?: string;
  start_index: number;
  end_index: number;
}

/** File citation annotation */
export interface FileCitationAnnotation {
  type: 'file_citation';
  file_id: string;
  start_index: number;
  end_index: number;
}

/** Union of annotation types */
export type Annotation =
  | UrlCitationAnnotation
  | FileCitationAnnotation
  | { type: 'file_citation'; file_id: string; filename: string; index: number }
  | {
      type: 'container_file_citation';
      file_id: string;
      container_id: string;
      filename: string;
      start_index: number;
      end_index: number;
    }
  | { type: 'file_path'; file_id: string; index: number };

/* =============================================================================
 * REASONING CONTENT
 * ============================================================================= */

/** Reasoning text content */
export interface ReasoningTextContent {
  type: 'reasoning_text';
  text: string;
}

/** Summary text content */
export interface SummaryTextContent {
  type: 'summary_text';
  text: string;
}

/** Reasoning content union */
export type ReasoningContent = ReasoningTextContent;

/* =============================================================================
 * INPUT ITEMS (for request)
 * ============================================================================= */

/** System message input item */
export interface SystemMessageItemParam {
  type?: 'message';
  role: 'system';
  content: string | InputContent[];
}

/** Developer message input item */
export interface DeveloperMessageItemParam {
  type?: 'message';
  role: 'developer';
  content: string | InputContent[];
}

/** User message input item */
export interface UserMessageItemParam {
  type?: 'message';
  role: 'user';
  content: string | InputContent[];
}

/** Assistant message input item */
export interface AssistantMessageItemParam {
  id?: string;
  type?: 'message';
  role: 'assistant';
  content: string | ModelContent[];
}

/** Function call input item (for providing context) */
export interface FunctionCallItemParam {
  type: 'function_call';
  id?: string;
  call_id: string;
  name: string;
  arguments: string;
  status?: ItemStatus;
}

/** Function call output input item (for providing tool results) */
export interface FunctionCallOutputItemParam {
  type: 'function_call_output';
  call_id: string;
  /** The tool result: plain text, or content parts as the Open Responses spec allows. */
  output: string | InputContent[];
  status?: ItemStatus;
}

/** Reasoning input item */
export interface ReasoningItemParam {
  type: 'reasoning';
  id?: string;
  content?: ReasoningContent[];
  encrypted_content?: string;
  summary?: SummaryTextContent[];
  status?: ItemStatus;
}

/** Item reference (for referencing existing items) */
export interface ItemReferenceParam {
  type: 'item_reference';
  id: string;
}

/** Union of all input item types */
export type InputItem =
  | SystemMessageItemParam
  | DeveloperMessageItemParam
  | UserMessageItemParam
  | AssistantMessageItemParam
  | FunctionCallItemParam
  | FunctionCallOutputItemParam
  | ReasoningItemParam
  | ItemReferenceParam;

/* =============================================================================
 * OUTPUT ITEMS (in response)
 * ============================================================================= */

/** Message output item */
export interface MessageItem {
  type: 'message';
  id: string;
  role: 'assistant';
  status: ItemStatus;
  content: ModelContent[];
}

/** Internal round metadata stays off the Responses wire. */
export const responseToolRound: unique symbol = Symbol('responseToolRound');
/** Terminal Slack cards restored only for the authorized channel projection. */
export const responseHandoffs: unique symbol = Symbol('responseHandoffs');

/** Function call output item */
export interface FunctionCallItem {
  /** Internal SDK round identity used by the canonical message formatter. */
  [responseToolRound]?: string;
  type: 'function_call';
  id: string;
  call_id: string;
  name: string;
  arguments: string;
  status: ItemStatus;
}

/** Function call output result item (internal tool execution result) */
export interface FunctionCallOutputItem {
  type: 'function_call_output';
  id: string;
  call_id: string;
  output: string;
  status: ItemStatus;
}

/** Reasoning output item */
export interface ReasoningItem {
  type: 'reasoning';
  id: string;
  status?: ItemStatus;
  content?: ReasoningContent[];
  encrypted_content?: string;
  /** Required per Open Responses spec - summary content parts */
  summary: SummaryTextContent[];
}

/** Union of all output item types */
export type OutputItem = MessageItem | FunctionCallItem | FunctionCallOutputItem | ReasoningItem;

/* =============================================================================
 * TOOLS
 * ============================================================================= */

/** Function tool definition */
export interface FunctionTool {
  type: 'function';
  name: string;
  description?: string | null;
  parameters?: Record<string, unknown> | null;
  strict?: boolean | null;
}

/** Hosted tool (provider-specific) */
export interface HostedTool {
  type: string; // e.g., 'librechat:web_search'
  [key: string]: unknown;
}

/** Union of tool types */
export type Tool = FunctionTool | HostedTool;

/** Specific function tool choice */
export interface FunctionToolChoice {
  type: 'function';
  name: string;
}

/** Tool choice parameter */
export type ToolChoice = ToolChoiceValue | FunctionToolChoice;

/* =============================================================================
 * REQUEST
 * ============================================================================= */

/** Reasoning configuration */
export interface ReasoningConfig {
  effort?: ReasoningEffort;
  summary?: ReasoningSummary;
}

/** Text output configuration */
export interface TextConfig {
  format?: {
    type: 'text' | 'json_object' | 'json_schema';
    json_schema?: Record<string, unknown>;
  };
}

/** Stream options */
export interface StreamOptions {
  include_usage?: boolean;
}

/** Metadata (key-value pairs) */
export type Metadata = Record<string, string>;

/** Open Responses API Request */
export interface ResponseRequest {
  /** Additional protocol fields requested by the caller. */
  include?: string[];
  /** Immutable attached-environment choice (LibreChat extension). */
  code_environment_mode?: import('librechat-data-provider').CodeEnvironmentMode;
  /** Explicit registered workspaces for attached agents (LibreChat extension). */
  code_workspaces?: import('librechat-data-provider').CodeWorkspaceSelection[];
  /** The person's IANA time zone, for the dates the agent is told (LibreChat extension). */
  timezone?: string;
  /** Keeps the person's memories out of this run, for reading and writing (LibreChat extension). */
  memory?: 'none';
  /** The caller draws `visual` blocks, so the agent may write them (LibreChat extension). */
  visuals?: boolean;
  /** Model/agent ID to use */
  model: string;

  /** Input context - string or array of items */
  input: string | InputItem[];

  /** Previous response ID for conversation continuation */
  previous_response_id?: string;

  /** Tools available to the model */
  tools?: Tool[];

  /** Tool choice configuration */
  tool_choice?: ToolChoice;

  /** Whether to stream the response */
  stream?: boolean;

  /** Execute independently of the HTTP connection; requires durable storage. */
  background?: boolean;

  /** Stream options */
  stream_options?: StreamOptions;

  /** Additional instructions */
  instructions?: string;

  /** Maximum output tokens */
  max_output_tokens?: number | null;

  /** Maximum tool calls */
  max_tool_calls?: number;

  /** Sampling temperature */
  temperature?: number | null;

  /** Top-p sampling */
  top_p?: number;

  /** Presence penalty */
  presence_penalty?: number;

  /** Frequency penalty */
  frequency_penalty?: number;

  /** Reasoning configuration */
  reasoning?: ReasoningConfig;

  /** Text output configuration */
  text?: TextConfig;

  /** Truncation behavior */
  truncation?: TruncationValue;

  /** Service tier */
  service_tier?: ServiceTier;

  /** Whether to store the response */
  store?: boolean;

  /** Metadata */
  metadata?: Metadata;

  /** Whether model can call multiple tools in parallel */
  parallel_tool_calls?: boolean;

  /** User identifier for safety */
  user?: string;
}

/* =============================================================================
 * RESPONSE
 * ============================================================================= */

/** Token usage details */
export interface InputTokensDetails {
  cached_tokens: number;
}

/** Output tokens details */
export interface OutputTokensDetails {
  reasoning_tokens: number;
}

export interface UsageTotals {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

/** Token usage statistics */
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details: InputTokensDetails;
  output_tokens_details: OutputTokensDetails;
  /** LibreChat extension for parent, handoff, and summarization model calls. */
  primary?: UsageTotals;
  /** LibreChat extension for isolated subagent child model calls. */
  subagent?: UsageTotals;
}

/** Incomplete details */
export interface IncompleteDetails {
  reason: 'max_output_tokens' | 'max_tool_calls' | 'content_filter' | 'other';
}

/** Error object */
export interface ResponseError {
  type:
    | 'server_error'
    | 'invalid_request'
    | 'not_found'
    | 'model_error'
    | 'too_many_requests'
    | 'insufficient_quota';
  code?: string;
  message: string;
  param?: string;
}

/** Text field configuration */
export interface TextField {
  format?: {
    type: 'text' | 'json_object' | 'json_schema';
    json_schema?: Record<string, unknown>;
  };
}

/** Private provider receipts survive local response copies and are omitted by JSON serialization. */
export const responsePrivateReasoning: unique symbol = Symbol('responsePrivateReasoning');
export interface ResponseReasoningReceipt {
  id: string;
  encrypted_content: string;
}

/** The summary that a run made of a conversation too long for its model. */
export interface RunSummary {
  part: SummaryContentBlock;
  /** The last tool call before it, whose result it covers; absent when it came first. */
  afterCallId?: string;
}

/** Kept with the reply for the next turn, and omitted by JSON serialization: no caller sees it. */
export const responseSummary: unique symbol = Symbol('responseSummary');

/** What the run's subagents did, by the call that started each, for the message that stores the
 *  reply. Omitted by JSON serialization: no caller sees it. */
export const responseSubagents: unique symbol = Symbol('responseSubagents');

/** Why the run's tool calls gave no result, by call, for the message that stores the reply.
 *  Omitted by JSON serialization: no caller sees it. */
export const responseCauses: unique symbol = Symbol('responseCauses');

/** Whether the results of the run's tool calls deliver, by call, for the message that stores the
 *  reply. Omitted by JSON serialization: no caller sees it. */
export const responseRatings: unique symbol = Symbol('responseRatings');

/** A call that reached its tool through the dispatcher tool (`call_tool`), as the model made it. */
export type ForwardedCall = Required<Pick<ProcessedToolCall, 'args' | 'dispatched'>>;

/** The forwarded calls of the run, by call: the next turn has to repeat them as the model made
 *  them. Omitted by JSON serialization: a caller sees the calls as they were streamed. */
export const responseForwards: unique symbol = Symbol('responseForwards');

/** What tools asked during the run and what the owner answered, by call. The chat shows it under the
 *  call. Omitted by JSON serialization: no caller sees it. */
export const responseInputs: unique symbol = Symbol('responseInputs');

/** How the run counted and shortened its context, for the next turn. Omitted by JSON serialization:
 *  no caller sees it. */
export const responseContextMeta: unique symbol = Symbol('responseContextMeta');

/** The signatures Gemini gave with the reply, which it reads again in the next turn. Omitted by JSON
 *  serialization: no caller sees them. */
export const responseSignatures: unique symbol = Symbol('responseSignatures');

/** The context and the cost of the run, which a chat shows with the reply. Omitted by JSON
 *  serialization: a caller gets its usage in the fields of the protocol. */
export const responseUsageRecord: unique symbol = Symbol('responseUsageRecord');

/** Why the provider's prompt cache starts over with this answer; the chat says so beside it. */
export const responseCacheReset: unique symbol = Symbol('responseCacheReset');

/** Open Responses API Response - All required fields per spec */
export interface Response {
  [responseContextMeta]?: IAgentEventActorContextMeta;
  [responseSignatures]?: GoogleThoughtSignatures;
  [responseUsageRecord]?: UsageRecord;
  [responseCacheReset]?: string[];
  [responseHandoffs]?: StoredResponseRecord['channelHandoffs'];
  [responseSummary]?: RunSummary;
  [responseSubagents]?: ReadonlyMap<string, SubagentBuffer>;
  [responseCauses]?: ReadonlyMap<string, ToolCause>;
  [responseRatings]?: ReadonlyMap<string, ToolRating>;
  [responseForwards]?: ReadonlyMap<string, ForwardedCall>;
  [responseInputs]?: ReadonlyMap<string, Agents.ToolInputRecord[]>;
  /** Null disables partial private reasoning for the rest of an interrupted generation. */
  [responsePrivateReasoning]?: ResponseReasoningReceipt[] | null;
  /** Nonterminal warning: do not infer completion, cancellation or permission to replay work. */
  recovery?: 'execution_state_unavailable';
  /** LibreChat extension: authenticated browser review, never raw tool/OAuth secrets. */
  required_action?: {
    type: 'librechat_review';
    kind: 'oauth' | 'tool_approval' | 'question';
    action_id: string;
    expires_at: number;
    review_url: string;
  };
  /** LibreChat extension; never inferred from the Agent ID in `model`. */
  accounting?: ResponseAccounting;
  /**
   * LibreChat extension: MCP servers the agent selected that did not load. On a response the
   * run went without them (each `skipped`); on a failed one, why it was refused.
   */
  mcp?: ScheduleMCPOutcome[];
  /**
   * LibreChat extension: tool calls that did not run, because nobody could approve them or a rule
   * forbids them. Only for a request that is not a background response.
   */
  refused_calls?: RefusedCall[];
  /** LibreChat extension, on a failed channel run only: why it failed, for the gateway to word. */
  reason?: ChannelRunFailureCode;
  /** Response ID */
  id: string;

  /** Object type - always "response" */
  object: 'response';

  /** Creation timestamp (Unix seconds) */
  created_at: number;

  /** Completion timestamp (Unix seconds) - null if not completed */
  completed_at: number | null;

  /** Response status */
  status: ResponseStatus;

  /** Incomplete details - null if not incomplete */
  incomplete_details: IncompleteDetails | null;

  /** Model that generated the response */
  model: string;

  /** Previous response ID - null if not a continuation */
  previous_response_id: string | null;

  /** Instructions used - null if none */
  instructions: string | null;

  /** Output items */
  output: OutputItem[];

  /** Error - null if no error */
  error: ResponseError | null;

  /** Tools available */
  tools: Tool[];

  /** Tool choice setting */
  tool_choice: ToolChoice;

  /** Truncation setting used */
  truncation: TruncationValue;

  /** Whether parallel tool calls were allowed */
  parallel_tool_calls: boolean;

  /** Text configuration used */
  text: TextField;

  /** Temperature used */
  temperature: number;

  /** Top-p used */
  top_p: number;

  /** Presence penalty used */
  presence_penalty: number;

  /** Frequency penalty used */
  frequency_penalty: number;

  /** Top logprobs - number of most likely tokens to return */
  top_logprobs: number;

  /** Reasoning configuration - null if none */
  reasoning: ReasoningConfig | null;

  /** User identifier - null if none */
  user: string | null;

  /** Token usage - null if not available */
  usage: Usage | null;

  /** Max output tokens - null if not set */
  max_output_tokens: number | null;

  /** Max tool calls - null if not set */
  max_tool_calls: number | null;

  /** Whether response was stored */
  store: boolean;

  /** Whether request was run in background */
  background: boolean;

  /** Service tier used */
  service_tier: string;

  /** Metadata */
  metadata: Metadata;

  /** Safety identifier - null if none */
  safety_identifier: string | null;

  /** Prompt cache key - null if none */
  prompt_cache_key: string | null;
}

/* =============================================================================
 * STREAMING EVENTS
 * ============================================================================= */

/** Base event structure */
export interface BaseEvent {
  type: string;
  sequence_number: number;
}

/** Response created event (first event in stream) */
export interface ResponseCreatedEvent extends BaseEvent {
  type: 'response.created';
  response: Response;
}

/** Response in_progress event */
export interface ResponseInProgressEvent extends BaseEvent {
  type: 'response.in_progress';
  response: Response;
}

/** Response completed event */
export interface ResponseCompletedEvent extends BaseEvent {
  type: 'response.completed';
  response: Response;
}

/** Response failed event */
export interface ResponseFailedEvent extends BaseEvent {
  type: 'response.failed';
  response: Response;
}

/** Response incomplete event */
export interface ResponseIncompleteEvent extends BaseEvent {
  type: 'response.incomplete';
  response: Response;
}

/** Output item added event */
export interface OutputItemAddedEvent extends BaseEvent {
  type: 'response.output_item.added';
  output_index: number;
  item: OutputItem;
}

/** Output item done event */
export interface OutputItemDoneEvent extends BaseEvent {
  type: 'response.output_item.done';
  output_index: number;
  item: OutputItem;
}

/** Content part added event */
export interface ContentPartAddedEvent extends BaseEvent {
  type: 'response.content_part.added';
  item_id: string;
  output_index: number;
  content_index: number;
  part: ModelContent | ReasoningContent;
}

/** Content part done event */
export interface ContentPartDoneEvent extends BaseEvent {
  type: 'response.content_part.done';
  item_id: string;
  output_index: number;
  content_index: number;
  part: ModelContent | ReasoningContent;
}

/** Output text delta event */
export interface OutputTextDeltaEvent extends BaseEvent {
  type: 'response.output_text.delta';
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
  logprobs: LogProb[];
}

/** Output text done event */
export interface OutputTextDoneEvent extends BaseEvent {
  type: 'response.output_text.done';
  item_id: string;
  output_index: number;
  content_index: number;
  text: string;
  logprobs: LogProb[];
}

/** Refusal delta event */
export interface RefusalDeltaEvent extends BaseEvent {
  type: 'response.refusal.delta';
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

/** Refusal done event */
export interface RefusalDoneEvent extends BaseEvent {
  type: 'response.refusal.done';
  item_id: string;
  output_index: number;
  content_index: number;
  refusal: string;
}

/** Function call arguments delta event */
export interface FunctionCallArgumentsDeltaEvent extends BaseEvent {
  type: 'response.function_call_arguments.delta';
  item_id: string;
  output_index: number;
  call_id: string;
  delta: string;
}

/** Function call arguments done event */
export interface FunctionCallArgumentsDoneEvent extends BaseEvent {
  type: 'response.function_call_arguments.done';
  item_id: string;
  output_index: number;
  call_id: string;
  arguments: string;
}

/** Reasoning delta event */
export interface ReasoningDeltaEvent extends BaseEvent {
  type: 'response.reasoning.delta';
  item_id: string;
  output_index: number;
  content_index: number;
  delta: string;
}

/** Reasoning done event */
export interface ReasoningDoneEvent extends BaseEvent {
  type: 'response.reasoning.done';
  item_id: string;
  output_index: number;
  content_index: number;
  text: string;
}

/** Error event */
export interface ErrorEvent extends BaseEvent {
  type: 'error';
  error: ResponseError;
}

/* =============================================================================
 * LIBRECHAT EXTENSION TYPES
 * Per Open Responses spec, custom types MUST be prefixed with implementor slug
 * @see https://openresponses.org/specification#extending-streaming-events
 * ============================================================================= */

/** Attachment content types for LibreChat extensions */
export interface LibreChatAttachmentContent {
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
  /** Additional metadata */
  [key: string]: unknown;
}

/**
 * LibreChat attachment event - custom streaming event for file/image attachments
 * Follows Open Responses extension pattern with librechat: prefix
 */
export interface LibreChatAttachmentEvent extends BaseEvent {
  type: 'librechat:attachment';
  /** The attachment data */
  attachment: LibreChatAttachmentContent;
  /** Associated message ID */
  message_id?: string;
  /** Associated conversation ID */
  conversation_id?: string;
}

/** Union of all streaming events (including LibreChat extensions) */
export type ResponseEvent =
  | ResponseCreatedEvent
  | ResponseInProgressEvent
  | ResponseCompletedEvent
  | ResponseFailedEvent
  | ResponseIncompleteEvent
  | OutputItemAddedEvent
  | OutputItemDoneEvent
  | ContentPartAddedEvent
  | ContentPartDoneEvent
  | OutputTextDeltaEvent
  | OutputTextDoneEvent
  | (BaseEvent & {
      type: 'response.output_text.annotation.added';
      item_id: string;
      output_index: number;
      content_index: number;
      annotation_index: number;
      annotation: Annotation;
    })
  | RefusalDeltaEvent
  | RefusalDoneEvent
  | FunctionCallArgumentsDeltaEvent
  | FunctionCallArgumentsDoneEvent
  | ReasoningDeltaEvent
  | ReasoningDoneEvent
  | ErrorEvent
  // LibreChat extensions (prefixed per Open Responses spec)
  | LibreChatAttachmentEvent;

/* =============================================================================
 * INTERNAL TYPES
 * ============================================================================= */

/** Context for building responses */
export interface ResponseContext {
  /** Set only after the response and conversation writes succeed. */
  stored?: boolean;
  /** Response ID */
  responseId: string;
  /** Model/agent ID */
  model: string;
  /** Creation timestamp */
  createdAt: number;
  /** Previous response ID */
  previousResponseId?: string;
  /** Instructions */
  instructions?: string;
  /**
   * The caller's function tools that were actually declared to the model,
   * echoed back on the response. Absent until the run resolves them.
   */
  tools?: FunctionTool[];
  /** MCP servers the run went without, or was refused for, once its tools have loaded. */
  mcp?: ScheduleMCPOutcome[];
  /** The calls the run refused, known once it has ended. */
  refusedCalls?: RefusedCall[];
  /** The model parameters the run uses, once its agent is set up. */
  settings?: ResponseSettings;
}

/** The model parameters that a response reports. A caller's own values are not applied, except for
 *  the reasoning effort, so these are the agent's. */
export type ResponseSettings = Pick<
  Response,
  | 'top_p'
  | 'reasoning'
  | 'temperature'
  | 'presence_penalty'
  | 'frequency_penalty'
  | 'max_output_tokens'
>;

/** Validation result for requests */
export interface RequestValidationResult {
  valid: boolean;
  request?: ResponseRequest;
  error?: string;
}
