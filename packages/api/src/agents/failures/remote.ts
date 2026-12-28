import { redactMessage } from '@librechat/data-schemas';
import { DEFAULT_MAX_PROVIDER_ERROR_CHARS } from 'librechat-data-provider';
import type { ChannelRunFailureCode } from 'librechat-data-provider';
import type { TerminalRunErrorLogger, TerminalRunErrorObserver } from './terminal';
import {
  isStepLimitError,
  ModelNoAnswerError,
  AgentRunBalanceError,
  AgentModelPolicyError,
  getLangChainErrorCode,
  getModelStreamFailure,
  GENERIC_PROVIDER_ERROR,
  MCP_NOT_READY_MESSAGE,
  MODEL_STREAM_FALLBACK,
  getProviderErrorMessage,
  isReasoningToolsRefusal,
  REASONING_TOOLS_MESSAGE,
  TOOL_CALL_TRUNCATED_MESSAGE,
} from '../errors';
import { createTerminalRunErrorObserver, isAgentRunCancellation } from './terminal';
import { isNothingToSendError, NOTHING_TO_SEND_MESSAGE } from '../remote/empty';
import { isGoogleInvalidArgumentError } from '~/endpoints/google/errors';
import { isProviderRateLimit, getProviderSentence } from './sentence';
import { getSafeErrorText, getProviderStatus } from '~/utils/errors';
import { getContentFilterError } from '~/middleware/contentFilter';
import { SubmissionRefusedError } from '../hooks/refusal';
import { PreflightError } from '../authority/readiness';
import { isOutputTruncationError } from '../truncation';
import { OwnAccessUncheckedError } from '../ownAccess';
import { getRunFailureReason } from './reason';
import { SdkAgentRuntimeError } from '../sdk';
import { getHostErrorMessage } from './host';
import { A2ARunError } from '../a2a/errors';

const RATE_LIMITED_MESSAGE = 'The model provider is limiting requests. Try again later.';
const STEP_LIMIT_MESSAGE = 'The agent reached its step limit before it finished.';

const VIDEO_MESSAGE =
  'Google could not use a YouTube video that this request links to. It may be too long, private or not available.';

/** Statuses with which a provider says what is wrong with the request. Others concern the
 *  deployment's own account, key or model, which are not the caller's to read about. */
const REQUEST_REFUSALS = new Set([400, 413, 422]);

/** The longest provider text a caller gets, whatever `maxProviderErrorChars` allows. */
const MAX_DISCLOSED_CHARS = 1000;
/** Checked past the cut, so that an address or key the cut would split is still recognized. */
const DISCLOSURE_LOOKAHEAD = 256;
const MAX_LOGGED_CHARS = 2000;

/** An address redaction keeps: any URL scheme, an IP address, or a name that can only be a host.
 *  A bare dotted name is not one, since `messages.0.content` and `gpt-4.1` look the same. */
const ADDRESSES = [
  /:\/\//,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /::|(?:[\da-f]{1,4}:){3}/i,
  /\blocalhost\b/i,
  /\b[a-z\d.-]+:\d{2,5}\b/i,
  /\b[a-z\d-]+\.(?:com|net|org|io|ai|dev|app|cloud|local|localdomain|internal|intranet|lan|corp|home|svc)\b/i,
];

/** Where a run's model settings keep the address of the endpoint they call. */
const ADDRESS_FIELDS = [
  'baseURL',
  'baseUrl',
  'endpoint',
  'endpointHost',
  'anthropicApiUrl',
  'azureOpenAIEndpoint',
  'azureOpenAIBasePath',
  'azureOpenAIApiInstanceName',
];
const SETTINGS = ['configuration', 'clientOptions', 'clientConfig'];

/** An error's code if it is an identifier and not an address, a secret or a sentence. A provider
 *  writes its own, so one that a caller or the log is to see goes through here. */
export function getSafeErrorCode(code: unknown): string | undefined {
  if (typeof code !== 'string' || !/^[\w-]{1,64}$/.test(code)) return undefined;
  return redactMessage(code) === code ? code : undefined;
}

function read(value: unknown, property: string): unknown {
  if (value == null || typeof value !== 'object') return undefined;
  try {
    return Reflect.get(value, property);
  } catch {
    return undefined;
  }
}

function getHost(address: unknown): string | undefined {
  if (typeof address !== 'string' || address === '') return undefined;
  try {
    const { hostname } = new URL(address.includes('://') ? address : `http://${address}`);
    return hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** An agent of the run, with the model settings that say which endpoint it calls. */
export interface RemoteFailureAgent {
  readonly model_parameters?: object | null;
}

function getHosts(agents: readonly RemoteFailureAgent[], proxy?: string): Set<string> {
  const addresses: unknown[] = [proxy];
  for (const { model_parameters: settings } of agents) {
    for (const source of [settings, ...SETTINGS.map((name) => read(settings, name))]) {
      addresses.push(...ADDRESS_FIELDS.map((field) => read(source, field)));
    }
  }
  return new Set(addresses.map(getHost).filter((host): host is string => host != null));
}

/** Whether `text` names `host` as a whole word; a host can be as short as a container's name. */
function namesHost(text: string, host: string): boolean {
  for (let at = text.indexOf(host); at !== -1; at = text.indexOf(host, at + 1)) {
    const edges = `${text[at - 1] ?? ' '}${text[at + host.length] ?? ' '}`;
    if (!/[a-z\d-]/.test(edges)) return true;
  }
  return false;
}

/** The provider's words if every part of them may be shown, else `undefined`. */
function getDisclosableText(
  error: unknown,
  hosts: ReadonlySet<string>,
  maxChars = DEFAULT_MAX_PROVIDER_ERROR_CHARS,
): string | undefined {
  const limit = Math.min(maxChars, MAX_DISCLOSED_CHARS);
  const text = getProviderErrorMessage(error, limit + DISCLOSURE_LOOKAHEAD);
  if (text == null) return undefined;
  /** A sentence that had a key removed is as undisclosable as one that still needs cleaning.
   *  Read whole, because the cut above can split the mark that says so. */
  const raw = read(error, 'message');
  const whole = getProviderSentence(typeof raw === 'string' ? raw : text);
  if (whole?.includes('[REDACTED]')) return undefined;
  if (redactMessage(getSafeErrorText(text)) !== text) return undefined;
  if (ADDRESSES.some((address) => address.test(text))) return undefined;
  const lower = text.toLowerCase();
  if ([...hosts].some((host) => namesHost(lower, host))) return undefined;
  return text.slice(0, limit).trim() || undefined;
}

export interface RemoteRunFailureLogger extends TerminalRunErrorLogger {
  debug(message: string): void;
}

/** What a failed run of the remote agent APIs tells its caller, and what it tells the log. */
export interface RemoteRunFailure extends Pick<TerminalRunErrorObserver, 'modelCallback'> {
  /**
   * The caller's message: our own for a failure we know, the provider's only when the provider
   * refused the request itself, and a general one for everything else. The last two kinds name
   * the response id, which is how an operator finds the failure in the log.
   */
  readonly describe: (
    error: unknown,
    agents: readonly RemoteFailureAgent[],
    /** Whether the model got a YouTube video, which Google refuses without naming it. */
    hasVideo?: boolean,
  ) => string;
  readonly log: (error: unknown, signal?: AbortSignal) => void;
  /** Which fixed reason applies, for a caller that words the failure itself. */
  readonly reason: (error: unknown) => ChannelRunFailureCode | undefined;
}

export function createRemoteRunFailure({
  logger,
  source,
  proxy,
  responseId,
  protectionEnabled,
  maxProviderErrorChars,
}: {
  logger: RemoteRunFailureLogger;
  source: string;
  responseId: string;
  /** Whether a content policy is active, which keeps the text of an error from caller and log. */
  protectionEnabled: boolean;
  maxProviderErrorChars?: number;
  /** The proxy model calls go through; its host is as private as an endpoint's. */
  proxy?: string;
}): RemoteRunFailure {
  const observer = createTerminalRunErrorObserver({
    logger,
    source,
    protectionEnabled,
    maxProviderErrorChars,
    responseMessageId: responseId,
  });

  const getKnownMessage = (error: unknown): string | undefined => {
    if (error instanceof AgentModelPolicyError || error instanceof AgentRunBalanceError) {
      return error.message;
    }
    if (error instanceof SubmissionRefusedError) return error.message;
    if (error instanceof ModelNoAnswerError) return error.message;
    /** A fixed sentence of ours, so no content policy has anything to withhold in it. */
    if (error instanceof OwnAccessUncheckedError) return error.message;
    if (error instanceof A2ARunError || error instanceof SdkAgentRuntimeError) return error.message;
    if (error instanceof PreflightError) return MCP_NOT_READY_MESSAGE;
    if (isStepLimitError(error)) return STEP_LIMIT_MESSAGE;
    if (isNothingToSendError(error)) return NOTHING_TO_SEND_MESSAGE;
    return getContentFilterError(error)?.message;
  };

  const getModelMessage = (
    upstream: object,
    agents: readonly RemoteFailureAgent[],
  ): string | undefined => {
    const status = getProviderStatus(upstream);
    if (isProviderRateLimit(upstream)) return RATE_LIMITED_MESSAGE;
    if (isReasoningToolsRefusal(upstream)) return REASONING_TOOLS_MESSAGE;
    if (status == null || status < 400) {
      const failure = getModelStreamFailure(upstream);
      return failure && MODEL_STREAM_FALLBACK[failure];
    }
    if (protectionEnabled || !REQUEST_REFUSALS.has(status)) return undefined;
    return getDisclosableText(upstream, getHosts(agents, proxy), maxProviderErrorChars);
  };

  return Object.freeze({
    modelCallback: observer.modelCallback,
    reason: (error: unknown) => getRunFailureReason(error, observer.getUpstreamModelError(error)),
    describe(error: unknown, agents: readonly RemoteFailureAgent[], hasVideo = false) {
      const known = getKnownMessage(error);
      if (known != null) return known;
      const upstream = observer.getUpstreamModelError(error);
      if (isOutputTruncationError(error) || isOutputTruncationError(upstream)) {
        return TOOL_CALL_TRUNCATED_MESSAGE;
      }
      if (hasVideo && isGoogleInvalidArgumentError(upstream)) return VIDEO_MESSAGE;
      /** A file's name or the like can stand in the host's text, which a content policy withholds. */
      const host = upstream || protectionEnabled ? undefined : getHostErrorMessage(error);
      if (host != null) return host;
      const message = upstream && getModelMessage(upstream, agents);
      return `${message || `${GENERIC_PROVIDER_ERROR}.`} (Response id: ${responseId})`;
    },
    log(error: unknown, signal?: AbortSignal) {
      if (isAgentRunCancellation(error, signal)) return;
      const upstream = observer.getUpstreamModelError(error);
      const status = getProviderStatus(upstream ?? error);
      const providerCode = getSafeErrorCode(read(upstream, 'code'));
      observer.log(error, signal, {
        responseId,
        ...(status != null && { status }),
        ...(providerCode != null && { providerCode }),
      });
      if (protectionEnabled) return;

      /** A provider's text can repeat what the user wrote, so it stays out of the levels a
       *  deployment keeps. A failure that only looks like a provider's answer counts as one. */
      const fromProvider =
        upstream != null || status != null || getLangChainErrorCode(error) != null;
      const text = redactMessage(getSafeErrorText(upstream ?? error)).slice(0, MAX_LOGGED_CHARS);
      const line = `${source} Response ${responseId} failed: ${text}`;
      if (fromProvider) logger.debug(line);
      else logger.error(line);
    },
  });
}
