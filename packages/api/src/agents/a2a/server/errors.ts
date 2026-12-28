import {
  A2AError,
  toJsonRpcError,
  A2A_ERROR_CODE,
  TaskNotFoundError,
  RequestMalformedError,
  UnsupportedOperationError,
} from '@a2a-js/sdk/errors';
import type { ErrorDetail } from '@a2a-js/sdk/errors';
import { RefusedText, TextUnavailable } from '~/protection';

/** One answer for a task or context that does not exist and one that belongs to somebody else. */
export const notFound = (): Error => new TaskNotFoundError('Task or context not found.');
export const malformed = (message: string): Error => new RequestMalformedError(message);
export const unsupported = (message: string): Error => new UnsupportedOperationError(message);

const REASON_DOMAIN = 'librechat.ai';

/** A refusal that the protocol has no error of its own for. Its text is ours, never a cause's. */
export class ServingError extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = 'ServingError';
  }
}

export const unavailable = (): Error =>
  new ServingError('UNAVAILABLE', 'The service is unavailable. Try again later.');

const refused = (): Error => new ServingError('REFUSED', 'The message was refused.');

export interface RpcError {
  code: number;
  message: string;
  data?: ErrorDetail[];
}

/** The error as the caller reads it. One that is not ours says only that something failed. */
export function encodeError(error: unknown): RpcError {
  if (error instanceof A2AError) return toJsonRpcError(error);
  if (error instanceof RefusedText) return encodeError(refused());
  if (error instanceof TextUnavailable) return encodeError(unavailable());
  if (!(error instanceof ServingError))
    return { code: A2A_ERROR_CODE.INTERNAL_ERROR, message: 'The request failed.' };
  return {
    code: -32000,
    message: error.message,
    data: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: error.reason,
        domain: REASON_DOMAIN,
      },
    ],
  };
}

/** What the checks before a run refuse with, by the code each of them answers with. */
const REFUSALS: Readonly<Record<string, string>> = {
  rate_limit_exceeded: 'Too many messages. Try again later.',
  concurrent_runs_exceeded: 'Too many tasks are running. Try again when one has ended.',
  insufficient_quota: "The balance of the key's owner does not cover this message.",
  moderation_unavailable: 'The message could not be checked. Try again later.',
  background_sign_in_required: "The account's owner has to sign in to LibreChat again.",
  content_policy_violation: 'The message was refused by the content check.',
};

export const insufficientBalance = (): Error =>
  new ServingError('INSUFFICIENT_QUOTA', REFUSALS.insufficient_quota);

function codeOf(body: unknown): string | undefined {
  if (body == null || typeof body !== 'object' || !('error' in body)) return undefined;
  const { error } = body;
  if (error == null || typeof error !== 'object' || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

/** A refusal of the checks that `/v1/responses` runs too, in the words of this protocol. */
export function encodeRefusal(status: number, body: unknown): RpcError {
  const code = codeOf(body);
  const known = code != null && Object.prototype.hasOwnProperty.call(REFUSALS, code);
  if (known) return encodeError(new ServingError(code.toUpperCase(), REFUSALS[code]));
  if (status === 429)
    return encodeError(new ServingError('RATE_LIMIT_EXCEEDED', REFUSALS.rate_limit_exceeded));
  if (status >= 500) return encodeError(unavailable());
  return encodeError(refused());
}
