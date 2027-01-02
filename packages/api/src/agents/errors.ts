import { ZodError } from 'zod';
import {
  ErrorTypes,
  DEFAULT_MAX_PROVIDER_ERROR_CHARS,
  parseLangChainErrorCode,
  stripLangChainTroubleshootingUrl,
} from 'librechat-data-provider';
import type { ZodIssue } from 'zod';
import type { StatusDrop } from './failures/sentence';
import {
  SdkAgentRuntimeError,
  getSdkAgentWriteErrorStatus,
  SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE,
} from './sdk';
import { getProviderSentence, isProviderRateLimit } from './failures/sentence';
import { MCPErrorCodes, isMCPInitializationError } from '~/mcp/errors';
import { isAttachmentObjectNotFoundError } from '~/files/encode/utils';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { PreflightError } from '~/agents/authority/readiness';
import { AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED } from './options';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { SubmissionRefusedError } from './hooks/refusal';
import { isNothingToSendError } from './remote/empty';
import { getProviderStatus } from '~/utils/errors';
import { getRunRefusal } from '~/stream/admission';
import { A2ARunError } from './a2a/errors';

export const AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE = 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE';
export const AGENT_ATTACHMENT_LIMIT_EXCEEDED = 'AGENT_ATTACHMENT_LIMIT_EXCEEDED';

export class SubagentRefusal extends Error {
  constructor(
    id: string,
    readonly reason: 'changed' | 'access',
  ) {
    super(
      reason === 'access'
        ? `You no longer have access to subagent ${id}.`
        : `Subagent ${id} changed before it could be initialized.`,
    );
  }
}

export class AgentModelPolicyError extends Error {
  readonly status = 403;
  readonly code = 'model_not_allowed';

  constructor() {
    super('The configured agent model is unavailable for this request.');
  }
}

/** An API run refused before it started because its owner's balance cannot cover the prompt. */
export class AgentRunBalanceError extends Error {
  readonly status = 429;
  /** OpenAI's name for the same condition, which OpenAI clients already handle. */
  readonly code = 'insufficient_quota';
  readonly type = 'insufficient_quota';

  constructor() {
    super('Insufficient token balance for this request.');
    this.name = 'AgentRunBalanceError';
  }
}

type NoAnswerCode = ErrorTypes.MODEL_NO_ANSWER | ErrorTypes.MODEL_TOOL_CALL_FAILED;

const NO_ANSWER_MESSAGES: Record<NoAnswerCode, string> = {
  [ErrorTypes.MODEL_NO_ANSWER]:
    'The model stopped without writing an answer. Try again, or rephrase your message.',
  [ErrorTypes.MODEL_TOOL_CALL_FAILED]:
    'The model stopped before answering because it could not make a valid tool call. Try again, or rephrase your message.',
};

/** An API run whose model stopped without an answer, under the codes web chat shows for it. */
export class ModelNoAnswerError extends Error {
  readonly status = 502;

  constructor(readonly code: NoAnswerCode) {
    super(NO_ANSWER_MESSAGES[code]);
    this.name = 'ModelNoAnswerError';
  }
}

/**
 * The selected agent no longer exists. Thrown where a run first needs it, for requesters whose
 * capability skips the chat route's agent check, so the turn names the same code that check's 404
 * would have.
 */
export class AgentNotFoundError extends Error {
  readonly status = 404;
  readonly code: ErrorTypes.AGENT_NOT_FOUND = ErrorTypes.AGENT_NOT_FOUND;

  constructor() {
    super('Agent not found');
  }
}

/**
 * A current-turn spreadsheet was uploaded for Code Interpreter without extracted text,
 * and Run Code is disabled so its contents cannot be sent to the model.
 */
export class CodeInterpreterSpreadsheetUnavailableError extends Error {
  readonly status = 400;
  readonly statusCode = 400;
  readonly code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE =
    ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE;

  constructor() {
    super(
      'An attached spreadsheet was uploaded for Code Interpreter without extracted text. Enable Run Code or reattach the file with Run Code disabled.',
    );
    this.name = 'CodeInterpreterSpreadsheetUnavailableError';
  }
}

const FATAL_AGENT_INITIALIZATION_CODES = new Set(
  [
    AGENT_ATTACHMENT_LIMIT_EXCEEDED,
    AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED,
    ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
    ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
    ErrorTypes.CODE_WORKSPACE_UNAVAILABLE,
    ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
  ].filter((code): code is string => typeof code === 'string'),
);

export function createStatefulCodeEnvironmentPolicyError(environment: string): Error {
  return Object.assign(
    new Error(`Stateful code environment is not allowed by this deployment: ${environment}`),
    {
      code: ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
      status: 403,
      statusCode: 403,
    },
  );
}

export interface FatalAgentInitializationOptions {
  signal?: AbortSignal;
  /**
   * Skill `allowed-tools` may add an MCP tool beyond the agent's configured
   * baseline. That union load is allowed to retry without the skill extras;
   * a second failure from the baseline still propagates normally.
   */
  allowExpectedMCPFallback?: boolean;
}

function getErrorCode(error: unknown): unknown {
  if (error == null || typeof error !== 'object') {
    return undefined;
  }
  return (error as { code?: unknown }).code;
}

/**
 * Returns whether agent initialization must abort instead of using the
 * legacy soft-failure behavior for unavailable optional tools or agents.
 * Keep fatal initialization policy centralized here so every topology and
 * ingress path makes the same decision when new invariant errors are added.
 */
export function isFatalAgentInitializationError(
  error: unknown,
  options: FatalAgentInitializationOptions = {},
): boolean {
  const code = getErrorCode(error);
  return (
    error instanceof RunGrantPolicyError ||
    // A strict run refused because an MCP server it needs did not load.
    error instanceof PreflightError ||
    // What the agent is bound to was refused, and an answer without it would look like its own.
    error instanceof SdkAgentRuntimeError ||
    isMCPInitializationError(error, options.signal) ||
    FATAL_AGENT_INITIALIZATION_CODES.has(code as string) ||
    (code === AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE && options.allowExpectedMCPFallback !== true)
  );
}

/** Fallback shown when provider error text must not reach the user. */
export const GENERIC_PROVIDER_ERROR = 'An error occurred while processing the request';

/**
 * LangChain error codes we answer with localized copy. Codes absent here keep the provider's own
 * message (minus the docs URL), which is more specific than any generic string we could write.
 */
const LANGCHAIN_ERROR_TYPES: Record<string, ErrorTypes> = {
  MODEL_NOT_FOUND: ErrorTypes.MODEL_NOT_FOUND,
  MODEL_RATE_LIMIT: ErrorTypes.MODEL_RATE_LIMIT,
};

/**
 * Reads LangChain's classification off the error, falling back to the docs URL it stamps into the
 * message so a re-thrown or serialized error still classifies.
 */
export function getLangChainErrorCode(error: unknown): string | undefined {
  if (error == null || typeof error !== 'object') {
    return parseLangChainErrorCode(error);
  }
  const { lc_error_code: code, message } = error as { lc_error_code?: unknown; message?: unknown };
  if (typeof code === 'string' && code.length > 0) {
    return code.toUpperCase();
  }
  return parseLangChainErrorCode(message);
}

/** Our own words for the refusal below, for callers and clients that cannot localize its code. */
export const REASONING_TOOLS_MESSAGE =
  'This model cannot reason and use tools together through the Chat Completions API. Turn on "Use Responses API" in the settings of the agent or chat, or set its reasoning effort to none.';

/**
 * Whether the provider refused tools on Chat Completions because the model reasons. The status and
 * the parameter the provider names decide where it sends them; its text only tells this refusal
 * from others about the same parameter, and stands alone where a gateway dropped the rest.
 */
export function isReasoningToolsRefusal(error: unknown): boolean {
  if (error == null || typeof error !== 'object' || getProviderStatus(error) !== 400) {
    return false;
  }
  const message = readErrorProperty(error, 'message');
  if (typeof message !== 'string') {
    return false;
  }
  const param = readErrorProperty(error, 'param');
  return param == null
    ? /function tools with reasoning_effort are not supported/i.test(message)
    : param === 'reasoning_effort' && /\btools?\b/i.test(message) && message.includes('/responses');
}

/**
 * How providers and gateways say that a model, or the server that runs it, takes no tools at all.
 * Each holds a whole statement: a refusal of one tool, of `tool_choice` or of tools together with
 * something else is another error.
 */
const TOOLS_REFUSALS = [
  /** Ollama, Bedrock, DeepSeek */
  /\bdoes(?: not|n't) support (?:tools|tool use|function calling)(?: in streaming mode)?\.?\s*(?:$|\n|["}])/i,
  /** LiteLLM */
  /\bdoes not support parameters: \[[^\]]*'tools'/i,
  /** llama.cpp */
  /\btools param requires --jinja flag\b/i,
  /** vLLM */
  /"auto" tool choice requires --enable-auto-tool-choice\b/i,
  /** OpenRouter */
  /\bno endpoints found that support tool use\b/i,
  /** OpenAI, Groq */
  /(?:^|[\s'"`])(?:tools|tool calling)['"`]? is not supported (?:in|with) this model\b/i,
  /** Gemini, which says the same of an API version */
  /\bfunction calling is not enabled for (?!api version)/i,
];
const TOOLS_REFUSAL_STATUSES = new Set([400, 404, 422, 500]);

/** Whether the provider refused a request because its model takes no tools. */
export function isToolsRefusal(error: unknown): boolean {
  if (error == null || typeof error !== 'object') {
    return false;
  }
  const message = readErrorProperty(error, 'message');
  return (
    TOOLS_REFUSAL_STATUSES.has(getProviderStatus(error) ?? 0) &&
    typeof message === 'string' &&
    TOOLS_REFUSALS.some((refusal) => refusal.test(message))
  );
}

export interface LangChainErrorOptions {
  /**
   * Whether the provider's own message may ride along as `info`. A gateway in front of the provider
   * often explains the failure there (a spending limit, where to ask for more), which the localized
   * copy cannot. Off by default because the text may echo submitted content.
   */
  includeProviderMessage?: boolean;
  maxProviderErrorChars?: number;
  /** Applies the caller's disclosure policy (for example redaction) to the included message. */
  formatProviderMessage?: (message: string) => string;
  /**
   * The error is a model call's own, so its status and provider code may name a rate limit that
   * its library did not classify. An error of ours can carry the same status, so it is off by
   * default.
   */
  fromProvider?: boolean;
}

/**
 * Typed payload the client localizes for a classified LangChain failure, or `undefined` when the
 * code has no localized copy and the provider's own message should be shown instead.
 */
export function resolveLangChainError(
  error: unknown,
  options: LangChainErrorOptions = {},
): string | undefined {
  if (isReasoningToolsRefusal(error)) {
    return `${REASONING_TOOLS_MESSAGE}\n${JSON.stringify({ type: ErrorTypes.REASONING_TOOLS_REFUSED })}`;
  }
  const code = getLangChainErrorCode(error);
  const tagged = code == null ? undefined : LANGCHAIN_ERROR_TYPES[code];
  let type = tagged;
  if (type == null && options.fromProvider === true && isProviderRateLimit(error)) {
    type = ErrorTypes.MODEL_RATE_LIMIT;
  }
  if (type == null) {
    return undefined;
  }
  if (options.includeProviderMessage !== true) {
    return JSON.stringify({ type });
  }
  /** Formats a window past the limit before cutting, so redaction sees a whole address or token
   *  instead of a fragment the cut left behind. */
  const limit = getProviderErrorLimit(options.maxProviderErrorChars);
  /** The classification already says what the status does. */
  const message = getProviderErrorMessage(
    error,
    limit + PROVIDER_FORMAT_LOOKAHEAD,
    tagged == null ? 'echoed' : 'any',
  );
  const formatted = message ? (options.formatProviderMessage?.(message) ?? message) : '';
  const info = formatted.slice(0, limit).trim();
  return JSON.stringify(info ? { type, info } : { type });
}

export type ModelStreamFailure = 'closed' | 'stalled';

/** A timeout while reading a response body, not while waiting for its headers. */
const STALLED_TRANSPORT_CODES = new Set(['UND_ERR_BODY_TIMEOUT']);
const STALLED_TRANSPORT_NAMES = new Set(['BodyTimeoutError']);
/** Socket errors only describe a mid-response close when Fetch also reports body termination. */
const CLOSED_TRANSPORT_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']);

/**
 * How a model response died in transit, or `undefined` for any other failure.
 *
 * Fetch reports both a provider hanging up mid-stream and our own body timeout as a bare
 * `TypeError: terminated`; only the undici error in its `cause` tells them apart. A stall wins
 * over a close found deeper in the chain, since the timeout is what ended the request.
 */
export function getModelStreamFailure(error: unknown): ModelStreamFailure | undefined {
  let current = error;
  let terminated = false;
  let closed = false;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current !== 'object') {
      break;
    }
    const code = readErrorProperty(current, 'code');
    const name = readErrorProperty(current, 'name');
    if (
      (typeof code === 'string' && STALLED_TRANSPORT_CODES.has(code)) ||
      (typeof name === 'string' && STALLED_TRANSPORT_NAMES.has(name))
    ) {
      return 'stalled';
    }
    if (typeof code === 'string' && CLOSED_TRANSPORT_CODES.has(code)) {
      closed = true;
    }
    if (name === 'TypeError' && readErrorProperty(current, 'message') === 'terminated') {
      terminated = true;
    }
    current = readErrorProperty(current, 'cause');
  }
  return closed && terminated ? 'closed' : undefined;
}

const MODEL_STREAM_ERROR_TYPES: Record<ModelStreamFailure, ErrorTypes> = {
  closed: ErrorTypes.MODEL_STREAM_CLOSED,
  stalled: ErrorTypes.MODEL_STREAM_STALLED,
};

/** Safe fallback for an older client that cannot localize these new error types yet. */
export const MODEL_STREAM_FALLBACK: Record<ModelStreamFailure, string> = {
  closed: 'The model provider closed the connection before the response finished. Try again.',
  stalled: 'The model provider stopped sending the response, and the request timed out. Try again.',
};

/** Typed payload for new clients, with useful prose when the client bundle predates these types. */
export function resolveModelStreamError(error: unknown): string | undefined {
  const failure = getModelStreamFailure(error);
  return failure == null
    ? undefined
    : `${MODEL_STREAM_FALLBACK[failure]}\n${JSON.stringify({ type: MODEL_STREAM_ERROR_TYPES[failure] })}`;
}

/** Faults of the JavaScript runtime, which no provider SDK uses to report a rejection. */
const RUNTIME_FAULTS = [TypeError, RangeError, ReferenceError];
/** Fetch reports its own transport failures as a `TypeError` too. */
const TRANSPORT_MESSAGES = new Set(['fetch failed', 'terminated']);

/**
 * The runtime fault class a failed model call broke with in our own code rather than at the
 * provider, or `undefined`: a `TypeError`, `RangeError` or `ReferenceError` with no HTTP status and
 * no transport cause, such as a parser reading a field the response omitted. The provider never
 * refused anything, so nothing the request carried is to blame.
 */
export function getInternalModelFault(error: unknown, status?: number): string | undefined {
  if (status != null || error == null || typeof error !== 'object') {
    return undefined;
  }
  const fault = RUNTIME_FAULTS.find((Fault) => error instanceof Fault);
  if (fault == null) {
    return undefined;
  }
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current !== 'object') {
      break;
    }
    const message = readErrorProperty(current, 'message');
    if (typeof message === 'string' && TRANSPORT_MESSAGES.has(message)) {
      return undefined;
    }
    if (typeof readErrorProperty(current, 'code') === 'string') {
      return undefined;
    }
    current = readErrorProperty(current, 'cause');
  }
  return fault.name;
}

export function isInternalModelFault(error: unknown, status?: number): boolean {
  return getInternalModelFault(error, status) != null;
}

const MAX_STACK_FRAMES = 8;
const MAX_FRAME_CHARS = 240;

/**
 * The call sites of a stack trace without its message line. A runtime fault's message can quote a
 * value it was handed (V8's "Cannot create property 'x' on string '…'"), but its frames name only
 * code locations, so they are what a log may keep to find the line that broke. V8 writes the stack
 * as `Name: message` and then the frames; the header is cut by its exact text, since a message can
 * span lines, and a stack that does not begin with it was rewritten and yields nothing.
 */
export function getStackFrames(error: unknown): string[] {
  if (error == null || typeof error !== 'object') {
    return [];
  }
  const stack = readErrorProperty(error, 'stack');
  const name = readErrorProperty(error, 'name');
  const message = readErrorProperty(error, 'message');
  if (typeof stack !== 'string' || typeof name !== 'string' || typeof message !== 'string') {
    return [];
  }
  const header = message === '' ? name : `${name}: ${message}`;
  if (!stack.startsWith(header)) {
    return [];
  }
  const frames: string[] = [];
  for (const line of stack.slice(header.length).split('\n')) {
    const frame = line.trim();
    if (!frame.startsWith('at ')) {
      continue;
    }
    frames.push(frame.slice(0, MAX_FRAME_CHARS));
    if (frames.length === MAX_STACK_FRAMES) {
      break;
    }
  }
  return frames;
}

/** What a run refused because an MCP server it needs did not load says; `mcp` names them. */
export const MCP_NOT_READY_MESSAGE = 'An MCP server this agent needs is not ready.';
/** Fixed safe message for remote APIs when output truncation cut off a tool call. */
export const TOOL_CALL_TRUNCATED_MESSAGE =
  'The model reached its maximum output token limit before finishing a tool call.';

/** Bounded lookahead covers LangChain's appended troubleshooting label and URL. */
const TROUBLESHOOTING_LOOKAHEAD = 256;

/** Characters past the limit a disclosure formatter sees, longer than any address or token. */
const PROVIDER_FORMAT_LOOKAHEAD = 256;

/** `maxProviderErrorChars` as configured, or the default when it is not a non-negative integer. */
function getProviderErrorLimit(maxChars: number | undefined): number {
  return maxChars != null && Number.isSafeInteger(maxChars) && maxChars >= 0
    ? maxChars
    : DEFAULT_MAX_PROVIDER_ERROR_CHARS;
}

/**
 * The provider's own words for a failure, or `undefined` when it has none to give. A gateway,
 * proxy or OpenAI-compatible endpoint answers a rejection it alone can explain, and that sentence
 * is more specific than any generic string we could write.
 *
 * Read defensively: an SDK error's `message` may be a hostile accessor or a body object rather
 * than a string, and the docs URL LangChain stamps in is not for a reader.
 */
export function getProviderErrorMessage(
  error: unknown,
  maxChars: number = DEFAULT_MAX_PROVIDER_ERROR_CHARS,
  drop?: StatusDrop,
): string | undefined {
  const raw =
    error != null && typeof error === 'object' ? readErrorProperty(error, 'message') : error;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const limit = getProviderErrorLimit(maxChars);
  /** Read before the cut, which would leave a JSON body no longer parseable. */
  const sentence = getProviderSentence(raw, getProviderStatus(error), drop);
  if (sentence == null) {
    return undefined;
  }
  const message = stripLangChainTroubleshootingUrl(
    sentence.slice(0, limit + TROUBLESHOOTING_LOOKAHEAD),
  )
    .slice(0, limit)
    .trim();
  return message.length === 0 ? undefined : message;
}

/**
 * LangGraph's stable machine identifier for "the graph ran out of supersteps".
 * Set as `lc_error_code` on the `GraphRecursionError` thrown by the Pregel loop
 * when `loop.status === 'out_of_steps'`.
 */
const GRAPH_RECURSION_LIMIT_CODE = 'GRAPH_RECURSION_LIMIT';

/** Bounded `cause` walk: a graph error may be rethrown wrapped by an outer node. */
const MAX_CAUSE_DEPTH = 4;

function readErrorProperty(error: object, property: PropertyKey): unknown {
  try {
    return Reflect.get(error, property);
  } catch {
    return undefined;
  }
}

/**
 * Whether `error` is the agent graph exhausting its per-turn step budget
 * (`recursionLimit`), as opposed to anything actually going wrong.
 *
 * This is a normal terminal condition, not a failure: the turn is persisted as
 * `unfinished` with `Constants.TOOL_CALL_LIMIT_FINISH_REASON` so the UI can offer
 * to continue, instead of surfacing a red error bubble the user cannot act on.
 *
 * Both markers are checked because they fail independently. `lc_error_code` is the
 * documented contract but is only present on errors constructed with the fields
 * argument, while `name` is assigned in the constructor body and therefore survives
 * class-name minification. Either one alone is sufficient evidence.
 */
export function isStepLimitError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current != null; depth++) {
    if (typeof current !== 'object') {
      return false;
    }
    if (
      readErrorProperty(current, 'lc_error_code') === GRAPH_RECURSION_LIMIT_CODE ||
      readErrorProperty(current, 'name') === 'GraphRecursionError'
    ) {
      return true;
    }
    current = readErrorProperty(current, 'cause');
  }
  return false;
}

/** The refusals that are not about what the server has set up. */
const RUNTIME_STATUS: Partial<Record<SdkAgentRuntimeError['code'], number>> = {
  sdk_runtime_forbidden: 403,
  sdk_runtime_policy_unsupported: 400,
  sdk_runtime_tools_unsupported: 400,
  sdk_runtime_composition_unsupported: 400,
};

/** Outward metadata shared by UI generation failures and both remote agent APIs. */
export function getAgentErrorMetadata(
  error: unknown,
  protectionEnabled = false,
):
  | {
      status?: number;
      code?: string;
      type?: AgentRunBalanceError['type'];
      retryable?: boolean;
    }
  | undefined {
  if (error instanceof AgentModelPolicyError) {
    return { status: 403, code: 'model_not_allowed' };
  }
  if (error instanceof AgentRunBalanceError) {
    return { status: error.status, code: error.code, type: error.type };
  }
  if (error instanceof ModelNoAnswerError) {
    return { status: error.status, code: error.code };
  }
  if (error instanceof SubmissionRefusedError) {
    return { status: error.status, code: error.body.code };
  }
  // The request left the model nothing to read, which its sender can put right.
  if (isNothingToSendError(error)) {
    return { status: 400, code: ErrorTypes.EMPTY_MESSAGES };
  }
  // Fixed host refusal code; names no submitted content so a content policy keeps it.
  if (error instanceof CodeInterpreterSpreadsheetUnavailableError) {
    return { status: error.status, code: error.code };
  }
  if (isAttachmentObjectNotFoundError(error)) {
    return { status: 400, code: error.code };
  }
  if (error instanceof SdkAgentRuntimeError) {
    return { status: RUNTIME_STATUS[error.code] ?? 503, code: error.code };
  }
  if (error instanceof A2ARunError) {
    return { status: error.status, code: error.code };
  }
  // The code names the servers' state, never anything submitted, so a content policy keeps it.
  if (error instanceof PreflightError) {
    return { status: error.status, code: error.code };
  }
  if (error instanceof OboTokenResolutionError && error.reason === 'setup_required') {
    return {
      status: 403,
      ...(!protectionEnabled && { code: MCPErrorCodes.SETUP_REQUIRED }),
      retryable: false,
    };
  }
  if (error instanceof OboTokenResolutionError) {
    return {
      status: error.retryable ? 503 : 403,
      ...(!protectionEnabled && {
        code: error.retryable
          ? MCPErrorCodes.AUTHENTICATION_REFRESH_FAILED
          : MCPErrorCodes.AUTHENTICATION_REJECTED,
      }),
      retryable: error.retryable,
    };
  }
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  const status = candidate.status ?? candidate.statusCode;
  // A turn a subscription's host refused is a grant failure to the run host, and carries that
  // failure's MCP status as its code. Outward it is named for what it is, so a reader is never
  // told to sign in to a server because a subscription was off. The code is one fixed word,
  // which names nothing a content policy withholds.
  const code = getRunRefusal(error) != null ? ErrorTypes.SUBSCRIPTION_RUN_REFUSED : undefined;
  return {
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
      ? { status }
      : {}),
    ...(code != null && { code }),
    ...(code == null && !protectionEnabled && typeof candidate.code === 'string'
      ? { code: candidate.code }
      : {}),
  };
}

/**
 * Agent write conflicts whose messages are fixed, user-safe text: an agent changed while
 * it was written, or a code environment it references is being removed. Both come from
 * `@librechat/data-schemas` with `statusCode: 409` and a constructor-set `name`.
 */
const APPROVED_AGENT_CONFLICT_ERRORS = new Set([
  'AgentRevisionConflictError',
  'CodeEnvironmentReferenceError',
]);

function readErrorField(error: unknown, field: 'name' | 'message' | 'statusCode'): unknown {
  return error != null && typeof error === 'object'
    ? (error as Record<string, unknown>)[field]
    : undefined;
}

/** Whether `error` is an approved agent write conflict with a user-safe `message`. */
export function isApprovedAgentConflictError(error: unknown): error is { message: string } {
  const name = readErrorField(error, 'name');
  return (
    typeof name === 'string' &&
    APPROVED_AGENT_CONFLICT_ERRORS.has(name) &&
    readErrorField(error, 'statusCode') === 409 &&
    typeof readErrorField(error, 'message') === 'string'
  );
}

/** Whether an agent write was refused because the agent changed after the caller read it. */
export function isAgentRevisionConflict(error: unknown): boolean {
  return (
    readErrorField(error, 'name') === 'AgentRevisionConflictError' &&
    readErrorField(error, 'statusCode') === 409
  );
}

/**
 * Maps an unexpected failure on an agent write route to the response it sends. An approved
 * conflict keeps 409 with its own message; any other error is 500 with `fallbackMessage`,
 * so thrown diagnostics never reach the client.
 */
export function getAgentRouteErrorResponse(
  error: unknown,
  fallbackMessage: string,
): { status: 409 | 500; body: { error: string } } {
  if (isApprovedAgentConflictError(error)) {
    return { status: 409, body: { error: error.message } };
  }
  return { status: 500, body: { error: fallbackMessage } };
}

function isApprovedAgentDocumentTooLargeError(error: unknown): error is { message: string } {
  return (
    readErrorField(error, 'name') === 'AgentDocumentTooLargeError' &&
    readErrorField(error, 'statusCode') === 413 &&
    typeof readErrorField(error, 'message') === 'string'
  );
}

/**
 * Maps an error caught at an agent duplicate/revert HTTP handler boundary to a status and safe
 * body. Only recognized domain errors keep their status and approved message; every other error
 * returns 500 with `fallbackMessage` so database or dependency diagnostics never reach the client.
 */
export function getSafeAgentHandlerErrorResponse(
  error: unknown,
  fallbackMessage: string,
  options?: { allowDocumentTooLarge?: boolean },
): { status: 400 | 409 | 413 | 500; body: { error: string } } {
  if (isApprovedAgentConflictError(error)) {
    return { status: 409, body: { error: error.message } };
  }
  if (options?.allowDocumentTooLarge && isApprovedAgentDocumentTooLargeError(error)) {
    return { status: 413, body: { error: error.message } };
  }
  if (error instanceof ZodError && getSdkAgentWriteErrorStatus(error) === 400) {
    const message = error.issues.find(
      (issue) =>
        issue.path[0] === 'sdk_runtime' && issue.message === SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE,
    )?.message;
    return { status: 400, body: { error: message ?? fallbackMessage } };
  }
  return { status: 500, body: { error: fallbackMessage } };
}

/** The part of a validation issue a log may keep. */
export interface ValidationIssueSummary {
  code: string;
  field?: string;
}

/**
 * Reduces validation issues to their codes and top-level field names for a log. An issue's
 * message, deeper path segments, record keys and received values can repeat submitted text,
 * so none of them are kept.
 */
export function summarizeValidationIssues(issues: readonly ZodIssue[]): ValidationIssueSummary[] {
  return issues.map(({ code, path }) => {
    const field = path[0];
    return typeof field === 'string' ? { code, field } : { code };
  });
}
