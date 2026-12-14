import { createHash } from 'node:crypto';
import type { EventConfig, Env } from '../provider';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '~/pulls/shared';
import { resolveTokenReference } from '~/pulls/settings';
import { CAPACITY } from './app';

/** Linear's own recommendation: a delivery is current within a minute of when it was sent. */
export const TOLERANCE_MS = 60_000;
/** How long Linear's answer on whether someone is a full member is reused: 5 minutes. */
export const ACCESS_TTL_MS = 300_000;
/** This app's page Linear returns an admin to, below the deployment's client origin. */
export const CALLBACK_PATH = '/events/connect/linear';

/** The Linear application's resolved credentials. Never log or return `secret` or `client`. */
export interface LinearSettings {
  /** The application's webhook signing secret, which every delivery is checked against. */
  secret: string;
  /** How far a delivery's signed time may be from the clock, either way. */
  toleranceMs: number;
  /** Longest one request to Linear may take. */
  timeoutMs: number;
  /** Most workspaces a pause Linear asked for is remembered for at once. */
  paused: number;
  /** How long Linear's answer on whether someone is a full member is reused; 0 never. */
  accessTtlMs: number;
  /**
   * The application's OAuth client; connecting a workspace needs it, deliveries do not.
   * `redirect` is the callback URL sent with every authorization, `CALLBACK_PATH` below
   * `DOMAIN_CLIENT`; it has to be registered on the application.
   */
  client?: { id: string; secret: string; redirect: string };
}

/**
 * `endpoints.agents.events.linear` resolved against the environment. `null` when no application
 * is configured or its signing secret does not resolve.
 */
export function resolveLinear(config: Partial<EventConfig>, env: Env): LinearSettings | null {
  const linear = config.linear;
  if (linear == null) {
    return null;
  }
  const secret = resolveTokenReference(linear.webhookSecret, env);
  if (secret == null) {
    return null;
  }
  const clientId = linear.clientId == null ? null : resolveTokenReference(linear.clientId, env);
  const clientSecret =
    linear.clientSecret == null ? null : resolveTokenReference(linear.clientSecret, env);
  return {
    secret,
    toleranceMs: linear.toleranceSeconds == null ? TOLERANCE_MS : linear.toleranceSeconds * 1000,
    timeoutMs:
      linear.requestTimeoutSeconds == null
        ? DEFAULT_REQUEST_TIMEOUT_MS
        : linear.requestTimeoutSeconds * 1000,
    paused: linear.pausedWorkspaces ?? CAPACITY,
    accessTtlMs: linear.accessTtlSeconds == null ? ACCESS_TTL_MS : linear.accessTtlSeconds * 1000,
    ...(clientId &&
      clientSecret && {
        client: {
          id: clientId,
          secret: clientSecret,
          redirect: `${(env.DOMAIN_CLIENT || 'http://localhost:3080').replace(/\/+$/, '')}${CALLBACK_PATH}`,
        },
      }),
  };
}

/**
 * What tells one application configuration from another, so what Linear's source remembers is
 * kept until the configuration changes. A digest: it holds no credential.
 */
export function linearKey(settings: LinearSettings): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        settings.secret,
        settings.toleranceMs,
        settings.timeoutMs,
        settings.paused,
        settings.accessTtlMs,
        settings.client?.id ?? null,
        settings.client?.secret ?? null,
        settings.client?.redirect ?? null,
      ]),
    )
    .digest('hex');
}
