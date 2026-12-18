import { ServiceError } from './transport';
import { recoveryEvent } from './worker';

export type StartupReason =
  | 'invalid_configuration'
  | 'invalid_service_url'
  | 'removed_setting'
  | 'invalid_provider'
  | 'tenant_requires_channel'
  | 'invalid_channel_policy'
  | 'transport_mismatch'
  | 'socket_token_missing'
  | 'discord_token_invalid'
  | 'channel_service_unreachable'
  | 'listen_failed'
  | 'slack_socket_failed';

/** A startup failure an operator can fix. Its message and settings name settings, never values. */
export class GatewayStartupError extends Error {
  constructor(
    readonly reason: StartupReason,
    message: string,
    readonly settings: readonly string[] = [],
    readonly code?: string,
  ) {
    super(message);
  }
}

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

/** Node's own code for a failed listen, such as `EADDRINUSE`, and nothing else from the error. */
export function systemCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error;
  return typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code) ? code : undefined;
}
