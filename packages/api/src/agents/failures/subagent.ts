import { GraphEvents, SubagentResolutionError } from '@librechat/agents';
import { logger, redactKeys, redactMessage } from '@librechat/data-schemas';
import type {
  EventHandler,
  SubagentUpdateEvent,
  SubagentResolutionFailureHandler,
} from '@librechat/agents';
import {
  getModelStreamFailure,
  GENERIC_PROVIDER_ERROR,
  MODEL_STREAM_FALLBACK,
  isReasoningToolsRefusal,
  REASONING_TOOLS_MESSAGE,
  TOOL_CALL_TRUNCATED_MESSAGE,
} from '../errors';
import {
  MCPAuthenticationRefreshError,
  MCPAuthenticationRejectedError,
  MCPTransportAuthenticationError,
} from '~/mcp/errors';
import {
  REQUEST_REFUSALS,
  getKnownRunMessage,
  STEP_LIMIT_MESSAGE,
  RATE_LIMITED_MESSAGE,
} from './remote';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '~/agents/errors';
import { getSafeErrorText, getProviderStatus } from '~/utils/errors';
import { ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { refusedMCP } from '~/agents/authority/readiness';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { isOutputTruncationError } from '../truncation';
import { isProviderRateLimit } from './sentence';

/** Links of an error's `cause` chain described; deeper causes are rarely informative. */
const MAX_CAUSE_DEPTH = 4;
const MAX_CAUSE_MESSAGE_LENGTH = 300;
const MAX_STACK_FRAMES = 8;
const MAX_LOGGED_ERROR_CHARS = 2000;
const STACK_FRAME = /^\s+at\s/;
const REFUSED_REQUEST_MESSAGE = 'The model provider refused the request.';
const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,64}$/;
const SAFE_SERVER_NAME = /^[\w .:@-]{1,128}$/;
const REAUTHENTICATION_SERVER = /^Re-authentication required for "([^"]{1,128})"/;

/**
 * One link of an error chain, safe to log. A message is kept only for errors whose text
 * LibreChat or the agents SDK writes itself; any other message may echo a credential or
 * submitted content, so those links log their name, code and status alone.
 */
export interface SafeErrorCause {
  name: string;
  code?: string | number;
  status?: number;
  message?: string;
}

/** An MCP server whose sign-in failed; `retryable` when retrying may succeed without a new one. */
export interface MCPAuthenticationFailure {
  serverName?: string;
  retryable: boolean;
}

function readProperty(value: object, property: string): unknown {
  try {
    return (value as Record<string, unknown>)[property];
  } catch {
    return undefined;
  }
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_LABEL.test(value) ? value : undefined;
}

function safeStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function isMCPAuthenticationError(error: unknown): error is Error {
  return (
    error instanceof ReauthenticationRequiredError ||
    error instanceof MCPAuthenticationRejectedError ||
    error instanceof MCPAuthenticationRefreshError ||
    error instanceof MCPTransportAuthenticationError ||
    error instanceof OboTokenResolutionError
  );
}

/** Errors whose message LibreChat or the agents SDK composes from fixed text and safe names. */
function hasTrustedMessage(error: object): boolean {
  return (
    isMCPAuthenticationError(error) ||
    error instanceof OpenIDReauthRequiredError ||
    error instanceof SubagentResolutionError ||
    error instanceof CodeWorkspaceSelectionError
  );
}

function describeCause(error: unknown): SafeErrorCause {
  if (error == null || typeof error !== 'object') {
    return { name: typeof error };
  }
  const code = readProperty(error, 'code');
  const status = safeStatus(readProperty(error, 'status') ?? readProperty(error, 'statusCode'));
  const message = readProperty(error, 'message');
  return {
    name: safeLabel(readProperty(error, 'name')) ?? 'UnknownError',
    ...(safeLabel(code) != null || (typeof code === 'number' && Number.isInteger(code))
      ? { code: code as string | number }
      : {}),
    ...(status != null ? { status } : {}),
    ...(typeof message === 'string' && message.length > 0 && hasTrustedMessage(error)
      ? { message: getSafeErrorText(message).slice(0, MAX_CAUSE_MESSAGE_LENGTH) }
      : {}),
  };
}

/** Walks `error` and its `cause` chain, bounded and cycle-safe. */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  while (current != null && chain.length < MAX_CAUSE_DEPTH && !chain.includes(current)) {
    chain.push(current);
    current = typeof current === 'object' ? readProperty(current, 'cause') : undefined;
  }
  return chain;
}

/** The error and its causes by name, code, status and, for trusted errors, message. */
export function describeErrorCauses(error: unknown): SafeErrorCause[] {
  return errorChain(error).map(describeCause);
}

/**
 * Where an error was thrown: the frames V8 appends after the `name: message` header. A stack
 * whose header no longer matches its name and message is skipped, because a message line that
 * looks like a frame could then pass for one.
 */
export function describeStackFrames(error: unknown): string[] {
  if (!(error instanceof Error)) {
    return [];
  }
  const stack = readProperty(error, 'stack');
  const name = readProperty(error, 'name');
  const message = readProperty(error, 'message');
  if (typeof stack !== 'string' || typeof name !== 'string' || typeof message !== 'string') {
    return [];
  }
  const header = message === '' ? name : `${name}: ${message}`;
  if (!stack.startsWith(`${header}\n`)) {
    return [];
  }
  return stack
    .slice(header.length + 1)
    .split('\n')
    .filter((line) => STACK_FRAME.test(line))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => getSafeErrorText(line.trim()));
}

function getServerName(error: object): string | undefined {
  const serverName = readProperty(error, 'serverName');
  if (typeof serverName === 'string' && SAFE_SERVER_NAME.test(serverName)) {
    return serverName;
  }
  const message = readProperty(error, 'message');
  const match = typeof message === 'string' ? REAUTHENTICATION_SERVER.exec(message) : null;
  return match != null && SAFE_SERVER_NAME.test(match[1]) ? match[1] : undefined;
}

/** A refresh outage, or a rejection after the connection already refreshed, may pass on retry. */
function isRetryableAuthenticationError(error: Error): boolean {
  if (error instanceof MCPAuthenticationRefreshError) {
    return true;
  }
  return (
    (error instanceof MCPAuthenticationRejectedError || error instanceof OboTokenResolutionError) &&
    error.retryable
  );
}

/**
 * The MCP server whose sign-in failed anywhere in `error`'s cause chain, or undefined when the
 * failure is not an MCP authentication failure. Generic HTTP 401/403 errors do not count: a
 * model provider rejecting its key is not an MCP server asking the user to sign in again.
 */
export function findMCPAuthenticationFailure(error: unknown): MCPAuthenticationFailure | undefined {
  for (const link of errorChain(error)) {
    if (isMCPAuthenticationError(link)) {
      const serverName = getServerName(link);
      return {
        ...(serverName == null ? {} : { serverName }),
        retryable: isRetryableAuthenticationError(link),
      };
    }
  }
  return undefined;
}

/**
 * The SDK cause for a subagent that could not start because of its MCP servers, or undefined for
 * any other failure. A refused tool load names the servers of every agent of the request, so only
 * the failed subagent's own servers can ask for a sign-in.
 */
function classifyMCPFailure(
  agentId: string,
  error: unknown,
  authentication: MCPAuthenticationFailure | undefined,
): 'authentication_required' | 'tools_unavailable' | undefined {
  const chain = errorChain(error);
  const servers = chain.flatMap((link) => refusedMCP(link) ?? []);
  const needsSignIn =
    authentication?.retryable === false ||
    chain.some((link) => link instanceof OpenIDReauthRequiredError) ||
    servers.some((item) => item.agentId === agentId && item.status === 'mcp_reauth_required');
  if (needsSignIn) {
    return 'authentication_required';
  }
  const lacksTools =
    authentication != null ||
    servers.length > 0 ||
    chain.some(
      (link) =>
        link instanceof Error &&
        readProperty(link, 'code') === AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
    );
  return lacksTools ? 'tools_unavailable' : undefined;
}

/**
 * Logs why a subagent could not start, and names the cause when its MCP servers are the reason.
 * The SDK turns that cause into a fixed sentence for the parent agent, so no error text, server
 * name or credential reaches it. Any other failure keeps the SDK's own classification.
 */
export const reportSubagentResolutionFailure: SubagentResolutionFailureHandler = (
  detail,
  error,
) => {
  const mcpAuthentication = findMCPAuthenticationFailure(error);
  logger.warn(
    `[subagents] Subagent could not start${describeMCPAuthenticationFailure(mcpAuthentication)}`,
    {
      phase: detail.phase,
      subagentType: detail.subagentType,
      cause: detail.cause,
      errorType: detail.type,
      aborted: detail.aborted,
      ...(detail.taskId != null ? { taskId: detail.taskId } : {}),
      ...(detail.childRunId != null ? { childRunId: detail.childRunId } : {}),
      ...(detail.parentRunId != null ? { parentRunId: detail.parentRunId } : {}),
      ...(mcpAuthentication != null ? { mcpAuthentication } : {}),
      causes: describeErrorCauses(error),
      frames: describeStackFrames(error),
    },
  );
  return detail.aborted
    ? undefined
    : classifyMCPFailure(detail.subagentType, error, mcpAuthentication);
};

function describeMCPAuthenticationFailure(failure: MCPAuthenticationFailure | undefined): string {
  if (failure == null) {
    return '';
  }
  return failure.retryable
    ? ': an MCP server it uses could not authenticate; a retry may succeed'
    : ': an MCP server it uses needs re-authentication';
}

/** How the SDK words the result it gives a parent for a failed subagent, before the child's error. */
const SUBAGENT_ERROR_PREFIX = 'Subagent error: ';

type FailureCarrier = Pick<SubagentUpdateEvent, 'label' | 'data'> & { phase: string };

/**
 * The SDK puts a failed child's error in the update that ends it, and in the completed tool call of
 * a child that started it, so keys are removed as either arrives. Any other update is returned as
 * it is.
 */
export function redactSubagentUpdate<T extends FailureCarrier>(event: T): T {
  if (event?.phase === 'run_step_completed') {
    const data = redactSubagentResult(event.data);
    return data === event.data ? event : { ...event, data };
  }
  if (event?.phase !== 'error') return event;
  const message = (event.data as { message?: unknown } | undefined)?.message;
  return {
    ...event,
    ...(typeof event.label === 'string' && { label: redactKeys(event.label) }),
    ...(typeof message === 'string' && {
      data: { ...(event.data as object), message: redactKeys(message) },
    }),
  };
}

type CompletedStep = { result?: { tool_call?: { output?: unknown } } };

/** The same for the result of the parent's tool call, which is saved with the message. */
function redactSubagentResult<T>(data: T): T {
  const { result } = (data ?? {}) as CompletedStep;
  const output = result?.tool_call?.output;
  if (typeof output !== 'string' || !output.startsWith(SUBAGENT_ERROR_PREFIX)) return data;
  return {
    ...data,
    result: { ...result, tool_call: { ...result?.tool_call, output: redactKeys(output) } },
  };
}

function cleanHandler(handler: EventHandler, clean: <T>(data: T) => T): EventHandler {
  return {
    handle: (event, data, metadata, graph) => handler.handle(event, clean(data), metadata, graph),
  };
}

/** Wraps the run's handlers so that no subagent failure reaches one with a key in it. */
export function redactSubagentFailures(
  handlers: Record<string, EventHandler> | undefined,
): Record<string, EventHandler> | undefined {
  const update = handlers?.[GraphEvents.ON_SUBAGENT_UPDATE];
  const completed = handlers?.[GraphEvents.ON_RUN_STEP_COMPLETED];
  if (update == null && completed == null) return handlers;
  return {
    ...handlers,
    ...(update != null && {
      [GraphEvents.ON_SUBAGENT_UPDATE]: cleanHandler(update, <T>(data: T) =>
        redactSubagentUpdate(data as T & FailureCarrier),
      ),
    }),
    ...(completed != null && {
      [GraphEvents.ON_RUN_STEP_COMPLETED]: cleanHandler(completed, redactSubagentResult),
    }),
  };
}

/** What `@librechat/agents` says of a subagent that started and then failed. */
export interface SubagentExecutionFailure {
  subagentType: string;
  cause: string;
  status?: number;
  aborted?: boolean;
  parentRunId?: string;
  childRunId?: string;
  taskId?: string;
}

/**
 * The words of a failed main agent, without the provider's: this text is also what the parent
 * model reads. `cause` is what the SDK made of the error; it knows limits of its own graphs.
 */
function getSubagentFailureMessage(error: unknown, cause: string, status?: number): string {
  const known = getKnownRunMessage(error);
  if (known != null) return known;
  if (cause === 'step_limit') return STEP_LIMIT_MESSAGE;
  if (isOutputTruncationError(error)) return TOOL_CALL_TRUNCATED_MESSAGE;
  const chain = errorChain(error);
  if (
    cause === 'rate_limited' ||
    status === 429 ||
    ((status == null || status < 400) && chain.some(isProviderRateLimit))
  ) {
    return RATE_LIMITED_MESSAGE;
  }
  if (chain.some(isReasoningToolsRefusal)) return REASONING_TOOLS_MESSAGE;
  if (status != null && REQUEST_REFUSALS.has(status)) return REFUSED_REQUEST_MESSAGE;
  const failure = status == null || status < 400 ? getModelStreamFailure(error) : undefined;
  return failure ? MODEL_STREAM_FALLBACK[failure] : `${GENERIC_PROVIDER_ERROR}.`;
}

/**
 * Logs why a subagent run failed, and says how the failure reads to the parent agent, the caller
 * and the stored response. The error's own text is logged only, at the level that a main agent's
 * provider text has, and not at all while a content policy is active.
 */
export function createSubagentExecutionFailureReporter({
  protectionEnabled,
}: {
  protectionEnabled: boolean;
}) {
  return (detail: Readonly<SubagentExecutionFailure>, error: unknown): string | undefined => {
    /** A child the run stopped on purpose has not failed. */
    if (detail.aborted) return undefined;
    const status = detail.status ?? getProviderStatus(error);
    /** The default console prints the message alone, so it carries the cause itself. */
    const code = status != null ? `, status ${status}` : '';
    logger.warn(`[subagents] Subagent run failed (${detail.cause}${code})`, {
      subagentType: detail.subagentType,
      cause: detail.cause,
      ...(status != null ? { status } : {}),
      ...(detail.taskId != null ? { taskId: detail.taskId } : {}),
      ...(detail.childRunId != null ? { childRunId: detail.childRunId } : {}),
      ...(detail.parentRunId != null ? { parentRunId: detail.parentRunId } : {}),
      causes: describeErrorCauses(error),
      frames: describeStackFrames(error),
    });
    if (!protectionEnabled) {
      const text = redactMessage(getSafeErrorText(error)).slice(0, MAX_LOGGED_ERROR_CHARS);
      /** The text leads: a child's run id is long enough to push it out of a shortened line. */
      logger.debug(`[subagents] Subagent run failed: ${text}`, { childRunId: detail.childRunId });
    }
    return getSubagentFailureMessage(error, detail.cause, status);
  };
}
