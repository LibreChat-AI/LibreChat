import { QueryKeys } from 'librechat-data-provider';

// Query keys must serialize without credentials and distinguish even two backends at the same URL.
const backendIds = new WeakMap<object, number>();
let nextBackendId = 0;

export function backendId(backend?: object): number | undefined {
  if (!backend) return;
  const existing = backendIds.get(backend);
  if (existing !== undefined) return existing;
  const id = ++nextBackendId;
  backendIds.set(backend, id);
  return id;
}

/** The HTTP status a failed backend call was answered with, when it was answered at all. */
export function statusOf(error: unknown): number | undefined {
  if (!(error instanceof Error) || !('response' in error)) {
    return undefined;
  }
  const { response } = error;
  if (response == null || typeof response !== 'object' || !('status' in response)) {
    return undefined;
  }
  return typeof response.status === 'number' ? response.status : undefined;
}

/** Whether the server said the reader cannot have what was asked for, or that it does not exist. */
export function isDenied(error: unknown): boolean {
  const status = statusOf(error);
  return status === 403 || status === 404;
}

/** Where a conversation's saved messages are cached, shared by the transcript and its readers. */
export const messagesKey = (
  backend: object,
  sessionKey: string,
  conversationId: string | null,
): unknown[] => [QueryKeys.messages, backendId(backend), sessionKey, conversationId];
