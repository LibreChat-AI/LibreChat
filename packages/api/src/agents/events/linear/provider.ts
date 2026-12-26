import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Inbound, Lifecycle, Provider, Rejected, Verdict, Verified } from '../provider';
import type { Limits, Occurrence, Outcome } from '../occurrence';
import type { LinearSettings } from './settings';
import { entries, normalize, offer } from './catalog';
export { TOLERANCE_MS } from './settings';
import { linearKey, resolveLinear, TOLERANCE_MS } from './settings';
import { linearCallback } from './setup';
import { openLinear } from './source';
import { isUuid, parseItemKey } from './item';

/** What a delivery's signed time is judged against: the system clock and tolerance when absent. */
export interface Clock {
  /** Unix time in milliseconds, now. */
  now: number;
  /** How far a signed time may be from `now`, either way. */
  toleranceMs?: number;
}

/** The 64 hex digits of an HMAC-SHA256, which is all Linear sends in `Linear-Signature`. */
const SIGNATURE = /^[0-9a-f]{64}$/i;
/** Linear sends a UUID; anything that is not a short plain token is left out. */
const DELIVERY = /^[A-Za-z0-9-]{1,64}$/;
const EVENT = /^[A-Za-z]{1,64}$/;

/**
 * What each verified delivery holds, read during `verify` from the bytes the signature was
 * checked over and kept here, not on the value handed out: a buffer the caller reuses after
 * `verify` cannot change what is read, and an object that did not come from `verify` has no
 * entry.
 */
const bodies = new WeakMap<Verified, unknown>();

/** A header sent once; `undefined` when it is absent or repeated. */
function single(headers: Inbound['headers'], name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function reject(reason: Rejected): Verdict {
  return { ok: false, error: { code: 'signature', reason } };
}

/** The JSON a body holds, or `undefined` when it is not UTF-8 JSON. */
function decode(body: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    /** The parser's message quotes the text around the fault, so it is dropped whole. */
    return undefined;
  }
}

/**
 * The event's own identity, over signed fields that say which event it is and never the time
 * the delivery was sent: Linear stamps every body with that time, so a retry of the same event
 * is not byte-identical, and the body's digest would count it twice. Absent for a body that
 * does not read as a listed event; its digest then stands in.
 */
function identify(json: unknown): string | undefined {
  const read = normalize(json);
  return read.ok && read.value.length === 1 ? read.value[0].key : undefined;
}

/**
 * Linear signs the request body with the application's webhook signing secret and sends the
 * HMAC, in hex, in `Linear-Signature`. Nothing else is signed: `Linear-Delivery`,
 * `Linear-Event` and `Linear-Timestamp` are plain headers. The time a delivery was sent is
 * also inside the body, as `webhookTimestamp`, and that signed copy is the one judged against
 * `clock`: a delivery further from it than the tolerance either way is `stale`, and one with
 * no time is `undated`, since it could not be told from a replay.
 */
export function verify(inbound: Inbound, secret: string, clock?: Clock): Verdict {
  if (secret.length === 0) {
    throw new Error('A webhook secret is required to verify a delivery');
  }
  const sent = single(inbound.headers, 'linear-signature');
  if (sent == null) {
    return reject(inbound.headers['linear-signature'] == null ? 'missing' : 'malformed');
  }
  if (!SIGNATURE.test(sent)) {
    return reject('malformed');
  }
  const body = new Uint8Array(inbound.body);
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(sent, 'hex'))) {
    return reject('mismatch');
  }
  const json = decode(body);
  const stamp =
    json != null && typeof json === 'object' && !Array.isArray(json)
      ? (json as { webhookTimestamp?: unknown }).webhookTimestamp
      : undefined;
  if (typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp <= 0) {
    return reject('undated');
  }
  const now = clock?.now ?? Date.now();
  if (Math.abs(now - stamp) > (clock?.toleranceMs ?? TOLERANCE_MS)) {
    return reject('stale');
  }
  const delivery = single(inbound.headers, 'linear-delivery');
  const event = single(inbound.headers, 'linear-event');
  const key = identify(json);
  const verified: Verified = Object.freeze({
    provider: 'linear',
    digest: createHash('sha256').update(body).digest('hex'),
    ...(key != null && { key }),
    ...(delivery != null && DELIVERY.test(delivery) && { delivery }),
    ...(event != null && EVENT.test(event) && { event }),
  });
  bodies.set(verified, json);
  return { ok: true, value: verified };
}

/** The JSON a verified delivery holds. */
export function body(verified: Verified): unknown {
  if (!bodies.has(verified)) {
    throw new Error('Only a delivery that verify passed can be read');
  }
  return bodies.get(verified);
}

/**
 * The install a verified delivery reports a change to: the workspace revoked the application,
 * or changed which teams its app user can reach. `null` for every other delivery. It names the
 * install only; the caller asks Linear what holds now.
 */
export function lifecycle(verified: Verified): Lifecycle | null {
  const json = body(verified) as {
    type?: unknown;
    action?: unknown;
    organizationId?: unknown;
    oauthClientId?: unknown;
  } | null;
  if (json == null || typeof json !== 'object') {
    return null;
  }
  const revoked = json.type === 'OAuthApp' && json.action === 'revoked';
  const regranted = json.type === 'PermissionChange' && json.action === 'teamAccessChanged';
  if (
    (!revoked && !regranted) ||
    !isUuid(json.organizationId) ||
    typeof json.oauthClientId !== 'string'
  ) {
    return null;
  }
  return { installation: json.organizationId.toLowerCase() };
}

/**
 * A delivery's install: its workspace. One application serves every tenant, so the events it
 * carries must agree on one.
 */
function workspaceOf(occurrences: readonly Occurrence[]): string | null {
  const ids = new Set(occurrences.map((occurrence) => occurrence.installation));
  if (ids.size !== 1) return null;
  const [id] = ids;
  return typeof id === 'string' && isUuid(id) ? id.toLowerCase() : null;
}

/** A connection's stored install as Linear's calls take it: the workspace's UUID. */
function workspace(stored: string): string | null {
  return isUuid(stored) ? stored.toLowerCase() : null;
}

/**
 * The body names its own type and action, and both are signed, so unlike a provider that
 * names the event in a header there is no claim here to check the body against.
 */
function parse(verified: Verified, limits?: Limits): Outcome {
  return offer(normalize(body(verified), limits));
}

/** Linear's events are read by the body alone; the name a header gives is a label. */
function read(_event: string, json: unknown, limits?: Limits): Outcome {
  return offer(normalize(json, limits));
}

/**
 * Linear as an outside service that signs and posts events. Anything but a 200 is a failure to
 * Linear, which retries after a minute, an hour and six hours, so an accepted delivery is
 * answered 200. Every event names a person or an app as its actor, so none is actorless.
 */
type Linear = Provider<LinearSettings> &
  Required<Pick<Provider, 'installs' | 'lifecycle'>> & { entries: typeof entries; accepted: 200 };

export const linear: Linear = {
  name: 'linear',
  title: 'Linear',
  accepted: 200,
  entries,
  awaits: ({ item }) => parseItemKey(item)?.kind === 'session',
  stopEvents: (item) =>
    parseItemKey(item)?.kind === 'session'
      ? ['linear.agent_session.created', 'linear.agent_session.prompted']
      : undefined,
  replyDestination: ({ item }) => {
    const target = parseItemKey(item);
    if (target == null) return;
    return target.kind === 'session'
      ? 'a response in the Linear agent session that triggered this run'
      : 'a comment on the Linear issue that triggered this run';
  },
  installs: { of: workspaceOf, read: workspace },
  verify,
  read,
  parse,
  lifecycle,
  callback: linearCallback,
  /** Who is asked about an actor: the workspace the event came through, by the actor's id. */
  subject: (occurrence) =>
    typeof occurrence.installation === 'string' && typeof occurrence.actor?.id === 'string'
      ? { scope: occurrence.installation, actor: occurrence.actor.id }
      : null,
  /** An issue tracker's repository is the team: by its id, which a renamed key does not change. */
  group: (occurrence, by) =>
    by === 'repository' && occurrence.team != null
      ? {
          key: `linear:team:${occurrence.team.id}`,
          label: occurrence.team.key ?? occurrence.team.id,
        }
      : null,
  settings: resolveLinear,
  key: linearKey,
  /**
   * The source a deployment opens judges a delivery's signed time against its own clock and
   * the tolerance it configured; `verify` above uses the system clock and Linear's default.
   */
  open: (settings, deps) => {
    const now = deps.now ?? Date.now;
    return {
      ...openLinear(settings, deps),
      verify: (inbound, admission) => {
        const clock: Clock = { now: now(), toleranceMs: settings.toleranceMs };
        let verdict: Verdict | undefined;
        for (const secret of admission.secrets) {
          const tried = verify(inbound, secret, clock);
          if (verdict == null || (tried.ok && !verdict.ok)) {
            verdict = tried;
          }
        }
        if (verdict == null) {
          throw new Error('A webhook secret is required to verify a delivery');
        }
        return verdict;
      },
    };
  },
};
