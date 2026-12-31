import { ToolResultProtectionError } from '@librechat/agents';
import { redactMessage, shortenErrorText } from '@librechat/data-schemas';
import {
  ErrorTypes,
  ViolationTypes,
  stripLangChainTroubleshootingUrl,
} from 'librechat-data-provider';
import type { FiltersConfig, MessageFilterPiiConfig } from 'librechat-data-provider';
import type { AssistantConfig } from '../../protection/assistant';
import type { SafeErrorMetadata } from '../../utils/errors';
import type { ModelErrorTrackerCallback } from './tracker';
import type { LangChainErrorOptions } from '../errors';
import {
  getStackFrames,
  isInternalModelFault,
  getInternalModelFault,
  resolveLangChainError,
  getModelStreamFailure,
  resolveModelStreamError,
  getProviderErrorMessage,
} from '../errors';
import {
  requiresAssistantProtection,
  isAssistantProtectionError,
  assistantFailureNotice,
} from '../../protection/assistant';
import {
  getSafeErrorText,
  isOwnedAbortError,
  getProviderStatus,
  getSafeErrorMetadata,
} from '../../utils/errors';
import { ContentFilterError, getContentFilterError } from '../../middleware/contentFilter';
import { hasModelBoundContentProtection } from '../../middleware/modelBoundContent';
import { getChatErrorText, getChatFallbackText } from './host';
import { isCodeApiRateLimitError } from '../../utils/code';
import { getMCPFailureText } from '../authority/readiness';
import { traceIdForMessage } from '../../langfuse/trace';
import { isOutputTruncationError } from '../truncation';
import { createModelErrorTracker } from './tracker';
import { getProviderSentence } from './sentence';
import { getA2AFailure } from '../a2a/errors';

const UPSTREAM_MODEL_ERROR_CODE = 'UPSTREAM_MODEL_ERROR';
const UPSTREAM_MODEL_ERROR_ORIGIN = 'model_provider';
const UNKNOWN_UPSTREAM_MODEL_ERROR_TYPE = '_OTHER';
const UPSTREAM_MODEL_ERROR_FALLBACK = 'The model provider could not complete this request.';
const INTERNAL_MODEL_FAULT_CODE = 'MODEL_CALL_INTERNAL_ERROR';
const INTERNAL_MODEL_FAULT_ORIGIN = 'host';

function getOutputProtectionFailure(error: unknown): string | undefined {
  if (error instanceof ToolResultProtectionError) {
    return JSON.stringify({ type: ErrorTypes.TOOL_OUTPUT_WITHHELD });
  }
  if (isAssistantProtectionError(error)) {
    return JSON.stringify({ type: ErrorTypes.ASSISTANT_OUTPUT_WITHHELD });
  }
}

/** Files the code environment did not take. No model took part, so none may be named for it. */
function getCodeFilesFailure(error: unknown): string | undefined {
  if (isCodeApiRateLimitError(error)) {
    return JSON.stringify({ type: ErrorTypes.CODE_FILES_RATE_LIMITED });
  }
  if (error instanceof Error && 'code' in error && error.code === ErrorTypes.CODE_FILES_REFUSED) {
    return JSON.stringify({ type: ErrorTypes.CODE_FILES_REFUSED });
  }
}

function safelyResolveLangChainError(
  error: unknown,
  options: LangChainErrorOptions,
): string | undefined {
  try {
    return resolveLangChainError(error, options);
  } catch {
    return undefined;
  }
}

/** An SDK error's `message` may be a hostile accessor, so the read cannot be assumed to work. */
function hasMessage(error: object): boolean {
  try {
    const message = Reflect.get(error, 'message');
    return typeof message === 'string' && message !== '';
  } catch {
    return false;
  }
}

export interface UpstreamModelErrorMetadata extends SafeErrorMetadata {
  readonly errorCode: typeof UPSTREAM_MODEL_ERROR_CODE;
  readonly errorOrigin: typeof UPSTREAM_MODEL_ERROR_ORIGIN;
  readonly errorType: string;
  readonly traceId?: string;
}

/** A model call that broke in our own code, logged apart from provider failures. */
export interface InternalModelFaultMetadata extends SafeErrorMetadata {
  readonly errorCode: typeof INTERNAL_MODEL_FAULT_CODE;
  readonly errorOrigin: typeof INTERNAL_MODEL_FAULT_ORIGIN;
  /** The runtime fault class, such as `TypeError`. */
  readonly errorType: string;
  /** Call sites only; the fault's message may quote a value and is never logged. */
  readonly frames: readonly string[];
  readonly traceId?: string;
}

export interface TerminalRunErrorLogger {
  error(
    message: string,
    metadata?: SafeErrorMetadata | UpstreamModelErrorMetadata | InternalModelFaultMetadata,
  ): void;
}

/** What an ingress adds to its failure's log line; never text of the error itself. */
export interface TerminalRunErrorDetails {
  readonly responseId?: string;
  readonly status?: number;
  readonly providerCode?: string;
}

export interface TerminalRunErrorObserver {
  readonly modelCallback: ModelErrorTrackerCallback;
  /** The error a model call of this run failed with, if it is what `error` comes from. */
  readonly getUpstreamModelError: (error: unknown) => object | null;
  readonly log: (error: unknown, signal?: AbortSignal, details?: TerminalRunErrorDetails) => void;
  readonly getUserFacingError: (error: unknown, fallback: () => string) => string;
}

/** A run cancellation requires host-owned abort state plus its own reason or an abort shape. */
export function isAgentRunCancellation(error: unknown, signal?: AbortSignal): boolean {
  return (
    isOwnedAbortError(error, signal) ||
    (signal?.aborted === true &&
      error instanceof ToolResultProtectionError &&
      error.code === 'cancelled')
  );
}

/** Preserve rejection status; a successful status can still precede a broken response body. */
function getUpstreamErrorType(error: unknown, status?: number): string {
  if (status != null && status >= 400) {
    return String(status);
  }
  const streamFailure = getModelStreamFailure(error);
  if (streamFailure != null) {
    return `stream_${streamFailure}`;
  }
  return status == null ? UNKNOWN_UPSTREAM_MODEL_ERROR_TYPE : String(status);
}

export function getUpstreamModelErrorMetadata(
  error: unknown,
  responseMessageId?: string,
): UpstreamModelErrorMetadata {
  const safeMetadata = getSafeErrorMetadata(error);
  return {
    ...safeMetadata,
    errorCode: UPSTREAM_MODEL_ERROR_CODE,
    errorOrigin: UPSTREAM_MODEL_ERROR_ORIGIN,
    errorType: getUpstreamErrorType(error, safeMetadata.status),
    ...getTraceMetadata(responseMessageId),
  };
}

function getTraceMetadata(responseMessageId?: string): { traceId?: string } {
  return typeof responseMessageId === 'string' && responseMessageId !== ''
    ? { traceId: traceIdForMessage(responseMessageId) }
    : {};
}

/** Metadata for a model call that broke in our code, or `undefined` for a provider failure. */
export function getInternalModelFaultMetadata(
  error: unknown,
  responseMessageId?: string,
): InternalModelFaultMetadata | undefined {
  const safeMetadata = getSafeErrorMetadata(error);
  const fault = getInternalModelFault(error, safeMetadata.status);
  if (fault == null) {
    return undefined;
  }
  return {
    ...safeMetadata,
    errorCode: INTERNAL_MODEL_FAULT_CODE,
    errorOrigin: INTERNAL_MODEL_FAULT_ORIGIN,
    errorType: fault,
    frames: getStackFrames(error),
    ...getTraceMetadata(responseMessageId),
  };
}

/** Applies one terminal-run log taxonomy to every agent ingress. */
export function createTerminalRunErrorObserver({
  logger,
  responseMessageId,
  source,
  protectionEnabled,
  maxProviderErrorChars,
  genericMessage = `${source} Error:`,
}: {
  logger: TerminalRunErrorLogger;
  responseMessageId?: string;
  source: string;
  /**
   * Whether a content policy inspects this deployment's traffic. A provider error body may echo
   * submitted content, so its text stays out of the failure a reader sees while one is active —
   * the same condition every other user-facing failure text is decided by. Omission fails closed
   * for JavaScript callers and older integrations.
   */
  protectionEnabled?: boolean;
  maxProviderErrorChars?: number;
  genericMessage?: string;
}): TerminalRunErrorObserver {
  const modelErrorTracker = createModelErrorTracker();
  return Object.freeze({
    modelCallback: modelErrorTracker.callback,
    getUpstreamModelError: modelErrorTracker.getUpstreamModelError,
    getUserFacingError(error: unknown, fallback: () => string) {
      const upstreamModelError = modelErrorTracker.getUpstreamModelError(error);
      const withheld =
        getOutputProtectionFailure(error) ?? getOutputProtectionFailure(upstreamModelError);
      if (withheld != null) return withheld;
      const remote = getA2AFailure(error, upstreamModelError);
      if (remote != null) return remote;
      if (isOutputTruncationError(error) || isOutputTruncationError(upstreamModelError)) {
        return JSON.stringify({
          type: ErrorTypes.TOOL_CALL_TRUNCATED,
          ...modelErrorTracker.getCutOffThinking(),
        });
      }
      if (upstreamModelError == null) {
        return fallback();
      }

      const { status } = getSafeErrorMetadata(upstreamModelError);
      const langChainOptions: LangChainErrorOptions = {
        includeProviderMessage: protectionEnabled === false,
        maxProviderErrorChars,
      };
      const classifiedError =
        safelyResolveLangChainError(error, langChainOptions) ??
        safelyResolveLangChainError(upstreamModelError, {
          ...langChainOptions,
          fromProvider: true,
        }) ??
        (status == null || status < 400
          ? (resolveModelStreamError(upstreamModelError) ?? resolveModelStreamError(error))
          : undefined);
      if (classifiedError != null) {
        return shortenErrorText(classifiedError);
      }

      /** Unclassified: the provider's own explanation is the only account of what happened, and a
       *  rejection from a gateway or proxy carries it as the whole point of the 400. The status
       *  headlines it either way, so a deployment withholding provider text loses no taxonomy. */
      /** The wrapping error speaks only where the model's own says nothing: a body withheld from
       *  the reader must not come back through the wrapper. */
      const spoken = hasMessage(upstreamModelError) ? upstreamModelError : error;
      const providerMessage =
        protectionEnabled !== false
          ? undefined
          : /** The headline names the status, so the number the library repeats is dropped. */
            getProviderErrorMessage(
              spoken,
              maxProviderErrorChars,
              status != null ? 'echoed' : undefined,
            );
      /** `internal` lets the client tell our own fault from a refusal it cannot explain, so it
       *  does not suggest leaving the conversation's files out of a failure they did not cause. */
      return shortenErrorText(
        `${UPSTREAM_MODEL_ERROR_FALLBACK}\n${JSON.stringify({
          type: ErrorTypes.UPSTREAM_MODEL_ERROR,
          ...(status != null ? { status } : {}),
          ...(isInternalModelFault(upstreamModelError, status) ? { internal: true } : {}),
          ...(providerMessage != null ? { message: providerMessage } : {}),
        })}`,
      );
    },
    log(error: unknown, signal?: AbortSignal, details?: TerminalRunErrorDetails) {
      if (isAgentRunCancellation(error, signal)) {
        return;
      }

      const upstreamModelError = modelErrorTracker.getUpstreamModelError(error);
      if (
        upstreamModelError == null ||
        getOutputProtectionFailure(error) != null ||
        getOutputProtectionFailure(upstreamModelError) != null
      ) {
        logger.error(genericMessage, { ...getSafeErrorMetadata(error), ...details });
        return;
      }

      const fault = getInternalModelFaultMetadata(upstreamModelError, responseMessageId);
      if (fault != null) {
        logger.error(`${source} Model call failed in host code`, { ...fault, ...details });
        return;
      }

      logger.error(`${source} Upstream model error`, {
        ...getUpstreamModelErrorMetadata(upstreamModelError, responseMessageId),
        ...details,
      });
    },
  });
}

const TYPED_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  ...Object.values(ErrorTypes),
  ...Object.values(ViolationTypes),
]);

type TypedErrorPayload = Record<string, unknown> & { type: string };

/** A host-thrown `{"type": ...}` payload whose type the client maps to localized copy. */
function parseTypedErrorMessage(message: string): TypedErrorPayload | undefined {
  if (!message.trimStart().startsWith('{')) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const type = (parsed as { type?: unknown }).type;
    return typeof type === 'string' && TYPED_ERROR_CODES.has(type)
      ? (parsed as TypedErrorPayload)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The typed payload as a reader may see it: credentials and emails are always redacted, and while
 * a content policy is active only the code and its numeric and boolean fields (a balance, a limit)
 * remain, since any string field may carry provider or submitted content.
 */
function getSafeTypedErrorText(
  message: string,
  payload: TypedErrorPayload,
  protectionEnabled: boolean,
): string {
  if (!protectionEnabled) {
    return redactMessage(message);
  }
  const safe: Record<string, unknown> = { type: payload.type };
  for (const [key, value] of Object.entries(payload)) {
    if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') {
      safe[key] = value;
    }
  }
  return JSON.stringify(safe);
}

/** The deployment config that decides whether a failure may show its own text. */
export interface GenerationErrorConfig extends AssistantConfig {
  readonly filters?: FiltersConfig | null;
  readonly messageFilter?: { readonly pii?: MessageFilterPiiConfig | null } | null;
  readonly endpoints?: {
    readonly agents?: { readonly maxProviderErrorChars?: number } | null;
  } | null;
}

export function hasGenerationContentProtection(appConfig?: GenerationErrorConfig | null): boolean {
  return (
    requiresAssistantProtection(appConfig) ||
    hasModelBoundContentProtection(appConfig?.filters, appConfig?.messageFilter?.pii)
  );
}

/** What a run stores when the files attached to it were refused. */
export function getAttachmentRejectionText(
  error: Error,
  appConfig?: GenerationErrorConfig | null,
): string {
  return assistantFailureNotice(appConfig ?? undefined) ?? getChatErrorText(error, error.message);
}

/** User-facing fallback for an Agent chat run that failed outside the provider. */
export function getUserFacingRequestError(
  baseMessage: string,
  error: Error | undefined,
  appConfig?: GenerationErrorConfig | null,
): string {
  if (error?.name === 'ManualSummarizationSkippedError') {
    const { reason } = error as Error & { reason?: string };
    return JSON.stringify({ type: ErrorTypes.COMPACTION_SKIPPED, reason });
  }
  const withheld = getOutputProtectionFailure(error);
  if (withheld != null) return withheld;
  const remote = getA2AFailure(error);
  if (remote != null) return remote;
  if (isOutputTruncationError(error)) {
    return JSON.stringify({ type: ErrorTypes.TOOL_CALL_TRUNCATED });
  }
  const files = getCodeFilesFailure(error);
  if (files != null) return files;
  const mcp = getMCPFailureText(error);
  if (mcp != null) return mcp;
  if (hasGenerationContentProtection(appConfig) || !error?.message) {
    return getChatFallbackText(error, baseMessage);
  }
  const classified = resolveClassifiedProviderError(error, appConfig);
  if (classified != null) return shortenErrorText(classified);
  const message = getProviderSentence(
    stripLangChainTroubleshootingUrl(error.message),
    getProviderStatus(error),
  );
  if (!message) return getChatFallbackText(error, baseMessage);
  return `${baseMessage}: ${getChatErrorText(error, shortenErrorText(message))}`;
}

/**
 * The typed payload of a LangChain-classified provider failure, or `undefined` for any other error.
 * The provider's message rides along as `info`, bounded by `endpoints.agents.maxProviderErrorChars`,
 * only while no content policy is active; `formatProviderMessage` applies the caller's redaction.
 */
export function resolveClassifiedProviderError(
  error: unknown,
  appConfig: GenerationErrorConfig | null | undefined,
  formatProviderMessage?: (message: string) => string,
): string | undefined {
  return safelyResolveLangChainError(error, {
    includeProviderMessage: !hasGenerationContentProtection(appConfig),
    maxProviderErrorChars: appConfig?.endpoints?.agents?.maxProviderErrorChars,
    formatProviderMessage,
  });
}

/**
 * The error text a failed generation publishes and persists on its error row, under the same rule
 * the run's content error parts follow. Host-authored outcomes keep their wording: a typed
 * `{"type": ...}` payload (redacted, and reduced to its code and numeric fields under a content policy), a LangChain-classified provider failure (with the provider's redacted message as `info` when no
 * content policy is active), or a content policy block. A filter's block is the body that a refused
 * start answers, and says that the run had started, so the chat can word both itself.
 * Any other exception may echo submitted content, so while a content policy is active the turn
 * carries `fallback`; otherwise it carries the message with URLs, credentials (API keys, tokens, auth headers) and email
 * addresses redacted. The exception
 * itself reaches the logs only through `getSafeErrorMetadata`.
 */
export function getUserFacingGenerationError(
  error: unknown,
  appConfig: GenerationErrorConfig | null | undefined,
  fallback: string,
): string {
  const withheld = getOutputProtectionFailure(error);
  if (withheld != null) return withheld;
  const remote = getA2AFailure(error);
  if (remote != null) return remote;
  if (isOutputTruncationError(error)) {
    return JSON.stringify({ type: ErrorTypes.TOOL_CALL_TRUNCATED });
  }
  const files = getCodeFilesFailure(error);
  if (files != null) return files;
  const mcp = getMCPFailureText(error);
  if (mcp != null) return mcp;
  const policyError = getContentFilterError(error);
  if (policyError != null) {
    return policyError instanceof ContentFilterError
      ? JSON.stringify({ ...policyError.body, started: true })
      : policyError.message;
  }
  const message = error instanceof Error ? error.message : undefined;
  const protectionEnabled = hasGenerationContentProtection(appConfig);
  const typed = message != null ? parseTypedErrorMessage(message) : undefined;
  if (message != null && typed != null) {
    return getSafeTypedErrorText(message, typed, protectionEnabled);
  }
  const classified = resolveClassifiedProviderError(error, appConfig, (text) =>
    redactMessage(getSafeErrorText(text)),
  );
  if (classified != null) {
    return shortenErrorText(classified);
  }
  if (message == null || protectionEnabled) {
    return getChatFallbackText(error, fallback);
  }
  const sentence = getProviderSentence(message.trim(), getProviderStatus(error));
  if (!sentence) return getChatFallbackText(error, fallback);
  return getChatErrorText(error, shortenErrorText(redactMessage(getSafeErrorText(sentence))));
}
