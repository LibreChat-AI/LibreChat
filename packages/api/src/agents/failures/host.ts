import { ErrorTypes } from 'librechat-data-provider';
import {
  MCPErrorCodes,
  MCPOAuthDeferredError,
  ScheduledMCPBearerError,
  MCPAuthenticationRefreshError,
  MCPAuthenticationRejectedError,
  MCPTransportAuthenticationError,
} from '~/mcp/errors';
import {
  AgentModelPolicyError,
  getModelStreamFailure,
  getLangChainErrorCode,
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
} from '../errors';
import { AgentAttachmentLimitError, isAgentAttachmentLimitError } from '../attachments';
import { isAttachmentObjectNotFoundError } from '~/files/encode/utils';
import { getCodeWorkspaceSelectionErrorDetails } from '~/code/errors';
import { CHAT_PROJECT_CONTEXT_UNAVAILABLE } from '~/projects/context';
import { ResponsePersistenceError } from '../responses/persistence';
import { AttachedCodeEnvironmentApprovalError } from '../hitl/byom';
import { AgentExecutionAdmissionError } from '../remote/lifecycle';
import { ChatProjectResourcesChangedError } from '~/projects/turn';
import { ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED } from '../options';
import { AttachmentStorageError } from '~/files/encode/image';
import { CodeWorkspaceSelectionError } from '~/code/errors';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { RunGrantPolicyError } from '../authority/policy';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { PreflightError } from '../authority/readiness';
import { FileInputError } from '../remote/documentUrl';
import { getProviderStatus } from '~/utils/errors';
import { SdkAgentRuntimeError } from '../sdk';

/** Errors of this host whose text is written for the caller: what is wrong with the files,
 *  workspace, project, sign-in or run that the request asked for. Read on use, since the modules
 *  that declare them can load after this one. */
let refusals: ReadonlyArray<new (...args: never[]) => Error> | undefined;

function isRefusal(error: Error): boolean {
  refusals ??= [
    FileInputError,
    SdkAgentRuntimeError,
    AttachmentStorageError,
    OboTokenResolutionError,
    ResponsePersistenceError,
    OpenIDReauthRequiredError,
    CodeWorkspaceSelectionError,
    AgentExecutionAdmissionError,
    MCPAuthenticationRefreshError,
    MCPAuthenticationRejectedError,
    ChatProjectResourcesChangedError,
    AttachedCodeEnvironmentApprovalError,
  ];
  return refusals.some((Refusal) => error instanceof Refusal);
}

/** The same for errors that have a code of ours but no class. */
const CODES: ReadonlySet<unknown> = new Set([
  'CODE_API_RATE_LIMITED',
  ErrorTypes.CODE_FILES_REFUSED,
  ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
  ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
  ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
  AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED,
]);

const TYPES: ReadonlySet<unknown> = new Set(Object.values(ErrorTypes));

/** The type of an error whose message is `{"type": …}`, as a missing user key has it. The rest of
 *  such a message stays out, since only the type is known to be ours. */
function getTypedMessage({ message }: Error): string | undefined {
  if (!message.startsWith('{')) return undefined;
  try {
    const { type }: { type?: unknown } = JSON.parse(message);
    return TYPES.has(type) ? JSON.stringify({ type }) : undefined;
  } catch {
    return undefined;
  }
}

/** The text of an error that this host raised for the caller to read. `error` must not be one that
 *  a model call reported, since a provider chooses its own codes. */
export function getHostErrorMessage(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (
    isAgentAttachmentLimitError(error) ||
    isRefusal(error) ||
    ('code' in error && CODES.has(error.code))
  ) {
    return error.message;
  }
  return getTypedMessage(error);
}

/**
 * Whether a chat says that LibreChat raised `error`: what `getHostErrorMessage` recognizes, and the
 * refusals a caller of the APIs reads in other words. A message that is already a typed payload has
 * a card of its own. `error` must not be one that a model call reported.
 */
function isChatHostError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (
    error instanceof PreflightError ||
    error instanceof RunGrantPolicyError ||
    error instanceof AgentModelPolicyError ||
    error instanceof MCPOAuthDeferredError ||
    error instanceof ScheduledMCPBearerError ||
    error instanceof ReauthenticationRequiredError ||
    error instanceof MCPTransportAuthenticationError ||
    error.message === CHAT_PROJECT_CONTEXT_UNAVAILABLE ||
    isAttachmentObjectNotFoundError(error)
  ) {
    return true;
  }
  return getHostErrorMessage(error) != null && getTypedMessage(error) == null;
}

function getChatErrorCode(error: Error): string | undefined {
  if (error instanceof OboTokenResolutionError) {
    return error.retryable
      ? MCPErrorCodes.AUTHENTICATION_REFRESH_FAILED
      : MCPErrorCodes.AUTHENTICATION_REJECTED;
  }
  const { code } = error as Error & { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

const MARK = `{"type":"${ErrorTypes.HOST_ERROR}"`;

/** A sentence of LibreChat's own as the text a chat stores, so that no provider is named for it. */
export function markChatSentence(sentence: string): string {
  return JSON.stringify({ type: ErrorTypes.HOST_ERROR, message: sentence });
}

/** Some MCP refusals write their servers and agents into the message; a chat shows their code. */
function getOutcomeCode(error: Error): string | undefined {
  const { outcomes } = error as Error & { outcomes?: unknown };
  if (!Array.isArray(outcomes) || !error.message.includes(JSON.stringify(outcomes))) {
    return undefined;
  }
  return getChatErrorCode(error);
}

/** What a payload takes when LibreChat raised `error`, to be spread into it. */
export function getHostErrorFields(error: unknown): {
  type?: ErrorTypes.HOST_ERROR;
  message?: string;
} {
  if (!isChatHostError(error)) return {};
  const code = getOutcomeCode(error);
  return { type: ErrorTypes.HOST_ERROR, ...(code != null ? { message: code } : {}) };
}

/**
 * The text a chat stores for `error`, where `sentence` is what may be shown of it: a typed payload
 * when LibreChat raised it, else the sentence unchanged.
 */
export function getChatErrorText(error: unknown, sentence: string): string {
  if (!isChatHostError(error)) return sentence;
  return JSON.stringify({
    type: ErrorTypes.HOST_ERROR,
    code: getChatErrorCode(error),
    ...(error instanceof AgentAttachmentLimitError && error.rejectedFileIds.length > 0
      ? { rejectedFileIds: error.rejectedFileIds }
      : {}),
    ...getCodeWorkspaceSelectionErrorDetails(error as Error & { reason?: string }),
    message: getOutcomeCode(error) ?? sentence,
  });
}

/** A failure a provider's client library raised, including one that never got an HTTP status. */
function isProviderFailure(error: unknown): boolean {
  if (getProviderStatus(error) != null || getLangChainErrorCode(error) != null) return true;
  if (getModelStreamFailure(error) != null) return true;
  return error instanceof Error && ('$metadata' in error || /^API/.test(error.constructor.name));
}

/**
 * The same for a fixed sentence that stands in for an error's own text. It is LibreChat's unless a
 * provider answered, and nothing of the error goes with it.
 */
export function getChatFallbackText(error: unknown, fallback: string): string {
  return !isChatHostError(error) && isProviderFailure(error)
    ? fallback
    : markChatSentence(fallback);
}

/** A chat's error text in words, for a reader that does not draw the typed payload. */
export function getPlainErrorText(text: string): string {
  const at = text.indexOf(MARK);
  if (at === -1) return text;
  try {
    const { message }: { message?: unknown } = JSON.parse(text.slice(at));
    return typeof message === 'string' ? `${text.slice(0, at)}${message}` : text;
  } catch {
    return text;
  }
}
