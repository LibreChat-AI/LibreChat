import { ProviderTextProtectionError, StreamLimitExceededError } from '@librechat/agents';
import { isAbortError, isOwnedAbortError } from '~/utils/errors';
import { isRedisStreamInterrupted } from '~/stream/redisOutage';
import { isConversationClaimLost } from '~/schedules/claim';

const TIMED_OUT =
  /\btimed out\b|\b(?:due to|request) timeout\b|\btimeout of \d+ ?ms exceeded\b|\b(?:ETIMEDOUT|ECONNABORTED)\b/i;

function readProp(value: unknown, key: string): unknown {
  if (value == null || typeof value !== 'object') return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function isFailureAbortReason(reason: unknown): boolean {
  if (reason instanceof StreamLimitExceededError || reason instanceof ProviderTextProtectionError) {
    return true;
  }
  const name = readProp(reason, 'name');
  if (name === 'TimeoutError' || name === 'PreparedSubagentError') return true;
  const message = readProp(reason, 'message');
  return typeof message === 'string' && TIMED_OUT.test(message);
}

/** Whether an aborted signal represents a deliberate stop or graceful shutdown rather than a timeout or outage. */
export function isStopSignal(signal?: AbortSignal | null): boolean {
  if (signal?.aborted !== true) return false;
  if (isRedisStreamInterrupted(signal) || isConversationClaimLost(signal)) return false;
  return !isFailureAbortReason(signal.reason);
}

/** Whether an error thrown on an aborted run is the stop itself rather than a failure racing it. */
export function isRunStopError(error: unknown, signal?: AbortSignal | null): boolean {
  if (!isStopSignal(signal)) return false;
  if (isOwnedAbortError(error, signal)) return true;
  const message = readProp(error, 'message');
  return error instanceof Error && typeof message === 'string' && /^aborted$/i.test(message.trim());
}

/** Whether a subagent's error message only reports that its run was stopped. */
export function isStoppedSubagentMessage(message: unknown, signal?: AbortSignal | null): boolean {
  if (!isStopSignal(signal) || typeof message !== 'string') return false;
  if (isAbortError({ message }) || /^aborted$/i.test(message.trim())) return true;
  const reasonMessage = readProp(signal?.reason, 'message');
  return (
    typeof reasonMessage === 'string' && reasonMessage !== '' && message.includes(reasonMessage)
  );
}
