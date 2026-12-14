import { logger, runAsSystem, tenantStorage } from '@librechat/data-schemas';
import type {
  Subscriptions,
  InstallState,
  Connections,
  EventStops,
  Watches,
} from '@librechat/data-schemas';
import type { Connection } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { Inbound, Lifecycle, Source, Verdict } from './provider';
import type { EventsConfigSource, EventSettings } from './settings';
import type { Route, RouteDeps, Routed } from './route';
import type { Described, Providers } from './providers';
import type { Occurrence } from './occurrence';
import type { createCancel } from './cancel';
import type { EventLog } from './log';
import { getSafeErrorMetadata } from '~/utils/errors';
import { eventSettings } from './settings';
import { createRoute } from './route';
import { retentionMs } from './log';
import { itemKey } from './item';

/**
 * Why a delivery was answered as it was. Every code is safe to send back: none echoes the
 * body, a header or an error's text.
 * - `not_found`: events are off, or no provider has that name. Answered as if the route did
 *   not exist.
 * - `too_large`: the body is longer than `maxBodyBytes`; it was not read further.
 * - `unconfigured`: events are on but the provider's settings do not resolve, so nothing can
 *   be verified.
 * - `signature`: the signature is missing, does not read, or does not match; or the delivery
 *   was addressed to nothing the provider knows, so there is no secret to check it against.
 * - `malformed`: the body does not read as the event it claims to be.
 * - `ignored`: a verified delivery of an event, action or item nothing subscribes to.
 * - `unbound`: no connection holds the delivery's install; nothing is run for it.
 * - `suspended`: the connection holding the install is suspended.
 * - `installation`: the provider reported a change to the install itself; the connection now
 *   holds the install's state as the provider reports it at this moment.
 * - `routed`: matched against the connection's subscriptions.
 * - `stopped`: a person asked the agent working on an item to stop; its running turn is ended
 *   and no run starts.
 * - `unavailable`: the store, the queue or the provider failed; the provider marks the
 *   delivery failed, and a later redelivery is absorbed by the body's digest (or, for an
 *   install change, applies the install's state as it then is).
 */
export type ReceiveCode =
  | 'not_found'
  | 'too_large'
  | 'unconfigured'
  | 'signature'
  | 'malformed'
  | 'ignored'
  | 'unbound'
  | 'suspended'
  | 'installation'
  | 'routed'
  | 'stopped'
  | 'unavailable';

export interface Received {
  status: number;
  body: {
    code: ReceiveCode;
    /** For `malformed`: the field path the provider's reader stopped at. */
    field?: string;
    /** For `ignored`: whether the event, the action or the item was not one listened for. */
    reason?: string;
    /** For `installation`: the install's state as the provider reports it now. */
    state?: InstallState;
    /** For `routed`. */
    enqueued?: number;
    duplicates?: number;
    skipped?: Routed['skipped'];
  };
}

export interface ReceiveDeps {
  connections: Pick<Connections, 'resolve' | 'record'>;
  stops?: Pick<EventStops, 'covers'>;
  /**
   * Ends the running turns of an item a person asked to stop (`createCancel`). Absent, such an
   * event is acknowledged and starts nothing.
   */
  cancel?: ReturnType<typeof createCancel>;
  /** The enabled subscriptions on a connection that listen for an event type. */
  match: RouteDeps['match'];
  /** The trigger service's in-process enqueue. */
  enqueue: RouteDeps['enqueue'];
  /** The trigger service's join-only enqueue, for a group's first burst. */
  join?: RouteDeps['join'];
  /**
   * The conversations following the items an event is about, and the read of the subscription
   * each follows under. Absent, every event goes to subscriptions alone.
   */
  watches?: {
    following: Watches['following'];
    subscription: Subscriptions['get'];
    /**
     * Claims a group's key for a subscription that groups its runs into conversations. Absent,
     * such a subscription starts a conversation for every event.
     */
    claim?: Watches['claim'];
    /** Marks a claim's start as queued. */
    publish?: Watches['publish'];
    /** Gives up a claim whose start was never queued. */
    release?: Watches['release'];
  };
  /**
   * The providers a delivery may name, opened for this receiver: each one's client, and what
   * it remembers, lives as long as its settings stay the same.
   */
  providers: Pick<Providers, 'describe' | 'get'>;
  /** The log of what each event did for each subscription. Absent, nothing is written. */
  log?: EventLog;
  now?: () => number;
}

/** What an accepted delivery is answered with, for a provider that names no status of its own. */
const ACCEPTED = 202;

const reply = (status: number, body: Received['body']): Received => ({ status, body });

/**
 * Checks a delivery against every secret it may have been signed with, so a secret being
 * replaced does not fail the deliveries in between. Each is tried whatever the others gave.
 */
function verified(provider: Described, inbound: Inbound, secrets: readonly string[]): Verdict {
  let verdict: Verdict | undefined;
  for (const secret of secrets) {
    const tried = provider.verify(inbound, secret);
    if (verdict == null || (tried.ok && !verdict.ok)) {
      verdict = tried;
    }
  }
  if (verdict == null) {
    throw new Error('A webhook secret is required to verify a delivery');
  }
  return verdict;
}

/** Runs a connection write inside the tenant that holds it; connection writes are scoped. */
function within<T>(connection: Connection, fn: () => Promise<T>): Promise<T> {
  return connection.tenantId == null
    ? fn()
    : tenantStorage.run({ tenantId: connection.tenantId }, fn);
}

/**
 * Receives one delivery a provider signed and posted. Nothing the body names is looked up until
 * its signature passes: the order is verify, then read, then resolve the connection, then
 * route. The answer never carries the body, a header or an error's text.
 */
export function createReceive(deps: ReceiveDeps) {
  const now = deps.now ?? Date.now;
  const followed = deps.watches;
  /**
   * A delivery carries no user or tenant, so the subscription a watch follows under is read in
   * system scope by id; the router then holds the watch to that subscription's owner and tenant.
   */
  const watches: RouteDeps['watches'] = followed && {
    following: followed.following,
    subscription: (id) => runAsSystem(() => followed.subscription(id)),
    ...(followed.claim && { claim: followed.claim }),
    ...(followed.publish && { publish: followed.publish }),
    ...(followed.release && { release: followed.release }),
  };
  /** One router per opened provider, so what a provider remembers is reused across deliveries. */
  const routes = new WeakMap<Source, Route>();
  function routeFor(source: Source): Route {
    let route = routes.get(source);
    if (route == null) {
      route = createRoute({
        match: deps.match,
        enqueue: deps.enqueue,
        ...(deps.join && { join: deps.join }),
        access: source.actors ?? null,
        describe: deps.providers.describe,
        ...(source.own && { own: source.own }),
        ...(watches && { watches }),
        ...(deps.log && { log: deps.log }),
        ...(deps.now && { now: deps.now }),
      });
      routes.set(source, route);
    }
    return route;
  }

  /**
   * Brings the connection holding an install in line with the install as the provider reports
   * it now. The delivery's action is not applied: deliveries can arrive late or twice, so
   * applying the install's current state gives the same outcome whatever order they come in.
   * The provider having no such install removes the connection; any other refusal, or an
   * outage, is thrown so the delivery is answered as failed and can be redelivered. Nothing is
   * cached.
   */
  async function reconcile(
    lifecycle: Lifecycle,
    provider: Described['name'],
    source: Source,
    accepted: number,
  ): Promise<Received> {
    if (source.install == null) {
      throw new Error('A provider that reports install changes must say what state one is in');
    }
    const connection = await deps.connections.resolve({
      provider,
      installation: lifecycle.installation,
    });
    if (connection == null) {
      return reply(accepted, { code: 'unbound' });
    }
    // Two lookups can be sent in the same millisecond, and then neither time is newer. A
    // refusal that recorded a different state is settled by asking again, once.
    for (let attempt = 0; attempt < 2; attempt++) {
      // Taken before asking: the answer describes the install at this moment or later, so a
      // lookup sent later can never be overwritten by one sent earlier that arrives last.
      const at = new Date(now());
      const state: InstallState = await source.install(lifecycle.installation);
      const recorded = await within(connection, () =>
        deps.connections.record(connection.id, state, at),
      );
      if (recorded.ok || recorded.error.code === 'missing' || recorded.error.status === state) {
        logger.info(`[events] ${provider} install of ${connection.id} is ${state}`);
        return reply(200, { code: 'installation', state });
      }
    }
    logger.warn(
      `[events] ${provider} install of ${connection.id} answered differently at the same time twice`,
    );
    return reply(503, { code: 'unavailable' });
  }

  /**
   * The connection holding the install a verified delivery came through, for a provider whose
   * app every tenant shares. `null` when the delivery names no one install, or none is bound.
   */
  async function bound(
    provider: Described,
    occurrences: readonly Occurrence[],
  ): Promise<Connection | null> {
    const installation = provider.installs?.of(occurrences) ?? null;
    return installation == null
      ? null
      : deps.connections.resolve({ provider: provider.name, installation });
  }

  return async function receive(
    settings: EventSettings | null,
    name: string,
    inbound: Inbound,
  ): Promise<Received> {
    const provider = deps.providers.describe(name);
    // A provider whose installs name a delivery's connection is posted to one address; only
    // one without installs is posted to one address per connection.
    if (
      settings == null ||
      provider == null ||
      (inbound.address != null && provider.installs != null && provider.addressed !== true)
    ) {
      return reply(404, { code: 'not_found' });
    }
    if (inbound.body.byteLength > settings.maxBodyBytes) {
      return reply(413, { code: 'too_large' });
    }
    const source = deps.providers.get(name, settings);
    if (source == null) {
      logger.warn(`[events] a delivery arrived but the ${provider.title} settings do not resolve`);
      return reply(503, { code: 'unconfigured' });
    }
    if (source.maxBodyBytes != null && inbound.body.byteLength > source.maxBodyBytes) {
      return reply(413, { code: 'too_large' });
    }
    // Only how the delivery was addressed is read here; nothing its body says is.
    const admission = await source.admit(inbound);
    if (admission == null) {
      return reply(401, { code: 'signature' });
    }
    const verdict = source.verify
      ? source.verify(inbound, admission)
      : verified(provider, inbound, admission.secrets);
    if (!verdict.ok) {
      return reply(401, { code: 'signature' });
    }
    const delivery = verdict.value;
    const accepted = provider.accepted ?? ACCEPTED;
    /** Ids only: the provider's name and the delivery's id, which verify kept only if plain. */
    const label = `${provider.name} delivery ${delivery.delivery ?? '(no id)'}`;
    try {
      const lifecycle = provider.lifecycle?.(delivery);
      if (lifecycle != null) {
        return await reconcile(lifecycle, provider.name, source, accepted);
      }
      const outcome = provider.parse(delivery, settings.limits);
      if (!outcome.ok) {
        if (outcome.error.code === 'ignored') {
          return reply(accepted, { code: 'ignored', reason: outcome.error.reason });
        }
        return reply(400, { code: 'malformed', field: outcome.error.field });
      }
      const connection = admission.connection ?? (await bound(provider, outcome.value));
      if (connection == null) {
        logger.info(`[events] ${label} names no bound install`);
        return reply(accepted, { code: 'unbound' });
      }
      if (connection.status !== 'active') {
        logger.info(`[events] ${label} dropped: ${connection.id} is suspended`);
        return reply(accepted, { code: 'suspended' });
      }
      // Only Stop waits for its receipt and cancellation writes before acknowledgment.
      const cancel = deps.cancel;
      if (cancel != null) {
        for (const occurrence of outcome.value) {
          if (occurrence.stop !== true) continue;
          await cancel(connection, occurrence, source, {
            identity: delivery.key ?? delivery.digest,
            // Keep coverage at least as long as a delivery at the signed cutoff
            // could still pass admission, even when Linear's clock leads ours.
            expiresAt: new Date(
              Math.max(now(), occurrence.occurredAt) + (settings.keepMs ?? retentionMs(undefined)),
            ),
          });
        }
      }
      const occurrences: Occurrence[] = [];
      for (const occurrence of outcome.value) {
        if (occurrence.stop === true) continue;
        if (
          occurrence.item.provider === 'linear' &&
          occurrence.item.kind === 'session' &&
          (await deps.stops?.covers(connection, itemKey(occurrence.item), occurrence.occurredAt))
        )
          continue;
        occurrences.push(occurrence);
      }
      if (occurrences.length === 0) {
        return reply(accepted, { code: 'stopped' });
      }
      const routed = await routeFor(source)({
        verified: delivery,
        occurrences,
        connection,
        window: settings.window,
        watch: settings.watch,
        ...(settings.keepMs != null && { keepMs: settings.keepMs }),
      });
      // An item that expects a sign that an agent took it up is shown one once a run is queued,
      // without holding up the answer to the sender.
      const acknowledge = source.reply?.acknowledge;
      if (routed.enqueued > 0 && acknowledge != null) {
        for (const occurrence of occurrences) {
          const key = `${itemKey(occurrence.item)}@${occurrence.occurredAt}`;
          void acknowledge(connection.installation, occurrence, key).catch(() => undefined);
        }
      }
      return reply(accepted, { code: 'routed', ...routed });
    } catch (error) {
      logger.error(`[events] ${label} could not be received`, getSafeErrorMetadata(error));
      return reply(503, { code: 'unavailable' });
    }
  };
}

export type Receive = ReturnType<typeof createReceive>;

/**
 * Reads a request body up to `max` bytes. `null` when the declared or actual length is longer,
 * in which case the rest is not read.
 */
function collect(
  req: NodeJS.ReadableStream & { headers?: Record<string, unknown> },
  max: number,
): Promise<Uint8Array | null> {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > max) {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };
    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      cleanup();
      fn();
    };
    function onData(chunk: Buffer | string) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += bytes.length;
      if (size > max) {
        req.pause();
        settle(() => resolve(null));
        return;
      }
      chunks.push(bytes);
    }
    function onEnd() {
      settle(() => resolve(Buffer.concat(chunks)));
    }
    function onError(error: Error) {
      settle(() => reject(error));
    }
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export interface IngressDeps extends ReceiveDeps {
  /**
   * The deployment's config. Called with `baseOnly`, since `endpoints.agents.events` is read
   * from librechat.yaml only and a delivery carries no user or tenant to resolve it for.
   */
  getAppConfig: (options: { baseOnly: true }) => Promise<EventsConfigSource | null | undefined>;
  /** Where the config's environment variable references are resolved. */
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * The HTTP side of `receive`, for `POST /api/agents/events/in/:provider`, and for
 * `POST /api/agents/events/in/:provider/:address` where a provider keeps a secret per
 * connection. It must be mounted before any body parser, since the signature is checked over
 * the body's raw bytes.
 */
export function createIngressHandler(deps: IngressDeps) {
  const receive = createReceive(deps);
  return async (req: Request, res: Response): Promise<void> => {
    let result: Received;
    try {
      const config = await deps.getAppConfig({ baseOnly: true });
      const settings = eventSettings(config?.endpoints?.agents?.events, deps.env);
      const name = String(req.params.provider ?? '');
      const address = req.params.address;
      if (settings == null || deps.providers.describe(name) == null) {
        result = reply(404, { code: 'not_found' });
      } else {
        const body = await collect(req, settings.maxBodyBytes);
        if (body == null) {
          res.set('Connection', 'close');
          res.once('finish', () => req.destroy());
          result = reply(413, { code: 'too_large' });
        } else {
          result = await receive(settings, name, {
            body,
            headers: req.headers,
            ...(typeof address === 'string' && address !== '' && { address }),
          });
        }
      }
    } catch (error) {
      logger.error('[events] a delivery could not be read', getSafeErrorMetadata(error));
      result = reply(503, { code: 'unavailable' });
    }
    res.status(result.status).json(result.body);
  };
}
