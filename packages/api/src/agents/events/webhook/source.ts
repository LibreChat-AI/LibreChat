import type { Source, SourceDeps } from '../provider';
import type { WebhookSettings } from './settings';
import { verdict } from './delivery';
import { check } from './verify';
import { mint } from './secret';

/** A connection id as the store issues it: anything else names nothing and is not looked up. */
const ADDRESS = /^conn_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Webhook sources as a deployment with these settings has them. Each source is a connection
 * with its own address and secrets, so a delivery is checked against the source its address
 * names, read in one lookup before its body is.
 *
 * A source that is unknown, removed or suspended admits nothing, and the delivery is answered
 * as one whose signature does not hold: a caller cannot tell an address that exists from one
 * that does not, nor a held source from a live one. There is no install, no actor to ask
 * about, nothing to follow and nothing to redeliver: a sender retries on its own.
 */
export function openWebhook(settings: WebhookSettings, deps: SourceDeps): Source {
  const now = deps.now ?? Date.now;
  return {
    async admit({ address }) {
      if (address == null || !ADDRESS.test(address) || deps.secrets == null) {
        return null;
      }
      const held = await deps.secrets(address);
      if (held == null || held.connection.status !== 'active' || held.secrets.length === 0) {
        return null;
      }
      return { secrets: held.secrets, connection: held.connection };
    },
    verify(inbound, admission) {
      const result = check(inbound, admission.secrets, {
        now: now(),
        tolerance: settings.toleranceMs / 1000,
        bytes: settings.maxBodyBytes,
      });
      return verdict(result, admission.connection?.id ?? null);
    },
    maxBodyBytes: settings.maxBodyBytes,
    setup: { kind: 'source', mint: () => mint(), limit: settings.maxSources },
  };
}
