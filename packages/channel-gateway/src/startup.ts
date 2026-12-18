import type { Logger } from './types';
import { GatewayStartupError } from './config';
import { ServiceError } from './transport';
import { recoveryEvent } from './worker';

export { GatewayStartupError };
export type { StartupReason } from './config';

const SERVICE_REASONS = new Set([
  'channel_service_authentication_failed',
  'channel_service_authority_unavailable',
  'channel_binding_unavailable',
  'channel_state_requires_reconciliation',
  'channel_service_rate_limited',
  'channel_service_unavailable',
  'channel_operation_timed_out',
]);

/** The bounded fields of the startup failure log: a reason code and what names the cause. */
export function startupFailure(error: unknown): Record<string, string> {
  if (error instanceof GatewayStartupError)
    return {
      reason: error.reason,
      ...(error.settings.length ? { settings: error.settings.join(',') } : {}),
      ...(error.code ? { code: error.code } : {}),
    };
  if (error instanceof ServiceError || error instanceof DOMException) {
    const reason = recoveryEvent(error);
    if (SERVICE_REASONS.has(reason)) return { reason };
    if (error instanceof ServiceError)
      return { reason: 'channel_service_failed', status: String(error.status) };
  }
  return { reason: 'unexpected' };
}

/**
 * Names a first call to LibreChat that never got an answer. `fetch` rejects only a network
 * failure with a `TypeError`, whose cause carries Node's system code.
 */
export async function reach<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new GatewayStartupError(
      'channel_service_unreachable',
      'LibreChat did not answer the gateway',
      ['LIBRECHAT_INTERNAL_URL'],
      systemCode(error.cause),
    );
  }
}

/**
 * Tells LibreChat that this gateway started, for the connection's admin page. A LibreChat older than
 * this report answers 404; the gateway runs on either way and only notes that it went unrecorded.
 */
export async function reportStart(started: () => Promise<void>, logger: Logger): Promise<void> {
  try {
    await started();
  } catch {
    logger.warn('channel_gateway_start_unrecorded');
  }
}

/** Node's own code for a failed listen, such as `EADDRINUSE`, and nothing else from the error. */
export function systemCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error;
  return typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code) ? code : undefined;
}
