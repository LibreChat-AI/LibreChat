import type { Inbound, Provider, Verdict } from '../provider';
import type { WebhookSettings } from './settings';
import type { Entry } from '../occurrence';
import { resolveWebhook, webhookKey } from './settings';
import { parse, verdict } from './delivery';
import { openWebhook } from './source';
import { RECEIVED } from './read';
import { check } from './verify';

/** The one event a source sends, by stored id. */
export const entries = {
  [RECEIVED]: { provider: 'webhook', event: 'webhook', action: 'received' },
} as const satisfies Readonly<Record<typeof RECEIVED, Entry>>;

/**
 * Checks a delivery with one secret, the system clock and the default bounds. Knowing no
 * connection, it cannot scope the delivery's identity to one: a received delivery is checked
 * by its source instead (`Source.verify`), with the deployment's bounds and the connection its
 * address named.
 */
function verify(inbound: Inbound, secret: string): Verdict {
  return verdict(check(inbound, [secret]), null);
}

type Webhook = Provider<WebhookSettings> & { entries: typeof entries };

/**
 * A generic source that signs its deliveries the Standard Webhooks way. A source is a
 * connection holding its own secret, found by the address a delivery is posted to
 * (`/in/webhook/<connection>`), never by its body. A delivery is accepted with a 200, which
 * the specification's senders take as delivered; anything else they retry.
 */
export const webhook: Webhook = {
  name: 'webhook',
  title: 'Webhook',
  accepted: 200,
  entries,
  /** Holding the source's secret is the trust: no account is named, so none is checked. */
  actorless: [RECEIVED],
  itemless: [RECEIVED],
  verify,
  /**
   * A generic body is read only with the id its signature covers, which a parsed body alone
   * does not carry, so it names no item: nothing is read from it this way.
   */
  read: () => ({ ok: false, error: { code: 'ignored', reason: 'item' } }),
  parse,
  settings: resolveWebhook,
  key: webhookKey,
  open: openWebhook,
};
