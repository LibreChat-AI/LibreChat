import type { EventConfig } from '../provider';
import { BODY_BYTES, TOLERANCE } from './verify';

/**
 * `endpoints.agents.events.webhook`, resolved. A source holds its own secret on its connection,
 * so nothing here is a credential.
 */
export interface WebhookSettings {
  /** How far a delivery's signed time may be behind or ahead of the server's clock. */
  toleranceMs: number;
  /** The largest body a source's delivery may have, in bytes. */
  maxBodyBytes: number;
  /** Most webhook sources one tenant may have. */
  maxSources: number;
}

export const WEBHOOK_DEFAULTS: Readonly<WebhookSettings> = {
  toleranceMs: TOLERANCE * 1000,
  maxBodyBytes: BODY_BYTES,
  maxSources: 50,
};

/**
 * The webhook block, each default where it sets none. Nothing in it has to resolve, so webhook
 * sources take deliveries whenever events are on: there is no switch of their own, and a
 * deployment with no source simply has no address a delivery can be posted to.
 */
export function resolveWebhook(config: Partial<EventConfig>): WebhookSettings {
  const webhook = config.webhook;
  return {
    toleranceMs:
      webhook?.toleranceSeconds != null
        ? webhook.toleranceSeconds * 1000
        : WEBHOOK_DEFAULTS.toleranceMs,
    maxBodyBytes: webhook?.maxBodyBytes ?? WEBHOOK_DEFAULTS.maxBodyBytes,
    maxSources: webhook?.maxSources ?? WEBHOOK_DEFAULTS.maxSources,
  };
}

/** What tells one webhook configuration from another; it holds no credential. */
export function webhookKey(settings: WebhookSettings): string {
  return JSON.stringify([settings.toleranceMs, settings.maxBodyBytes, settings.maxSources]);
}
