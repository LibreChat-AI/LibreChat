import { isInputRequiredResult } from '@modelcontextprotocol/client';
import type { InputRequiredResult } from '@modelcontextprotocol/client';
import type { TurnUsage } from '~/insights/record';
import type { ParsedServerConfig } from './types';
import { isMCPTransportAuthenticationError, isOAuthAuthenticationError } from './errors';
import { isOwnedAbortError } from '~/utils/errors';

/** Observe only dispatched requests. Authentication challenges may be retried by the manager. */
export async function observeToolCall<T extends { isError?: boolean } | InputRequiredResult>(
  usage: TurnUsage | undefined,
  name: string,
  config: ParsedServerConfig,
  signal: AbortSignal | undefined,
  send: () => Promise<T>,
): Promise<T> {
  if (!usage) {
    return send();
  }
  const id = config.dbId ?? (config.source === 'user' ? undefined : 'config:' + name);
  if (!id) {
    return send();
  }
  try {
    const result = await send();
    /** The call goes on with the answer and is counted then. */
    if (!isInputRequiredResult(result)) usage.mcp(id, result.isError === true);
    return result;
  } catch (error) {
    const cancelled = isOwnedAbortError(error, signal) && signal?.reason?.name !== 'TimeoutError';
    if (
      !cancelled &&
      !isMCPTransportAuthenticationError(error) &&
      !isOAuthAuthenticationError(error)
    ) {
      usage.mcp(id, true);
    }
    throw error;
  }
}
