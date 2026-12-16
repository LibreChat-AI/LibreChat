import { ViolationTypes } from 'librechat-data-provider';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';

/** Why the server refused or stopped an integration query, by the `code` it answers with: the
 *  analysis model the request names cannot be used, or the user's balance cannot cover it. */
const REQUEST_ERROR_KEYS = {
  AGENTS_NOT_ALLOWED: 'com_ui_integration_model_agents_not_allowed',
  AGENT_NOT_FOUND: 'com_ui_integration_model_agent_not_found',
  AGENT_NOT_ALLOWED: 'com_ui_integration_model_agent_not_allowed',
  NO_MODEL_AVAILABLE: 'com_ui_integration_model_none_available',
  ENDPOINT_NOT_AVAILABLE: 'com_ui_integration_model_endpoint_unavailable',
  INVALID_MODEL: 'com_ui_integration_model_invalid',
  MODEL_NOT_ALLOWED: 'com_ui_integration_model_not_allowed',
  MODEL_ERROR: 'com_ui_integration_model_failed',
  INSUFFICIENT_BALANCE: 'com_error_token_balance_hidden',
} satisfies Record<string, TranslationKeys>;

type RequestErrorCode = keyof typeof REQUEST_ERROR_KEYS;

/** The status a request limiter answers with. */
const TOO_MANY_REQUESTS = 429;

/** What the query handlers read off a failed query (`error.response`): the HTTP status, when the
 *  query failed before streaming, and the server's `code`. */
export type RequestErrorDetails = { status?: number; data: { code?: string } };

export type RequestError = Error & { response: RequestErrorDetails };

const isRequestErrorCode = (code: unknown): code is RequestErrorCode =>
  typeof code === 'string' && Object.hasOwn(REQUEST_ERROR_KEYS, code);

const toRequestError = (message: string, response: RequestErrorDetails): RequestError =>
  Object.assign(new Error(message), { response });

/** The violation a denial carries as JSON text (`{ "type": "message_limit", … }`), if any. */
const readViolationType = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value.startsWith('{')) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed != null && typeof parsed === 'object' && 'type' in parsed) {
      return typeof parsed.type === 'string' ? parsed.type : undefined;
    }
  } catch {
    // Plain text, not a violation
  }
  return undefined;
};

/**
 * The error for a query the server answered with a non-OK status, shaped as the query handlers
 * read one (`error.response.data.code`). A JSON body names the `code`; any other body leaves
 * only the status, and `message` stands.
 */
export async function getRequestError(response: Response, message: string): Promise<RequestError> {
  let code: string | undefined;
  try {
    const body: unknown = await response.json();
    if (body != null && typeof body === 'object' && 'code' in body) {
      code = typeof body.code === 'string' ? body.code : undefined;
    }
  } catch {
    // Not a JSON answer: the status alone describes it
  }
  return toRequestError(message, { status: response.status, data: { code } });
}

/**
 * The error a query stream reported in place of results, shaped as {@link getRequestError} shapes
 * one, or undefined for an event that is not an error. The integration routes send
 * `{ error, code }`; a message limiter or balance check that denies the request as chat requests
 * are denied sends an error message whose text is the violation.
 */
export function getStreamError(event: unknown, message: string): RequestError | undefined {
  if (event == null || typeof event !== 'object') {
    return undefined;
  }
  const { error, code, text } = event as Record<string, unknown>;
  if (error == null || error === false) {
    return undefined;
  }
  if (typeof code === 'string') {
    return toRequestError(message, { data: { code } });
  }
  const violation = readViolationType(text) ?? readViolationType(error);
  if (violation === ViolationTypes.MESSAGE_LIMIT) {
    return toRequestError(message, { status: TOO_MANY_REQUESTS, data: {} });
  }
  if (violation === ViolationTypes.TOKEN_BALANCE) {
    return toRequestError(message, { data: { code: 'INSUFFICIENT_BALANCE' } });
  }
  return undefined;
}

/** The localized reason for a refused or stopped query: a `code` the server sends, or a request
 *  limit. */
export function getRequestErrorText(
  response: Partial<RequestErrorDetails> | undefined,
  localize: LocalizeFunction,
): string | undefined {
  const code = response?.data?.code;
  if (isRequestErrorCode(code)) {
    return localize(REQUEST_ERROR_KEYS[code]);
  }
  if (response?.status === TOO_MANY_REQUESTS) {
    return localize('com_error_limit_reached');
  }
  return undefined;
}
