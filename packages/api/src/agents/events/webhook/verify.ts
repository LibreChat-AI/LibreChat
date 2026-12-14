import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Inbound } from '../provider';
import { bytesOf, keyOf } from './secret';

/** How far a delivery's signed time may be from now, in seconds, unless the caller says. */
export const TOLERANCE = 300;
/** The largest body that is checked, in bytes, unless the caller says. */
export const BODY_BYTES = 262_144;
/** A source holds one secret, or two while it is being rotated. */
export const SECRETS = 2;

/**
 * The delivery's id as the sender wrote it. The signed text is `id.timestamp.body`, and the
 * specification asks that the id 'not be allowed to include any `.`': with a full stop in it,
 * the same signed text could be split into another id, time and body. Printable ASCII without
 * the full stop and without spaces, so it is also safe to log and to store.
 */
const ID = /^[!-\-/-~]{1,256}$/;
/** 'Integer unix timestamp (seconds since epoch)', spelled the one way its digits sign as. */
const TIMESTAMP = /^(?:0|[1-9][0-9]{0,11})$/;
/** An HMAC-SHA256 is 32 bytes. */
const MAC_BYTES = 32;
const VERSION = 'v1';

/**
 * A delivery whose `v1` signature passed, and when the sender says it sent it. Only `check`
 * makes one, and `read` accepts nothing else.
 */
export interface Signed {
  provider: 'webhook';
  /** SHA-256 of the signed body, in hex. */
  digest: string;
  /**
   * The sender's id for the event, from `webhook-id`. The signature covers it and it 'remains
   * the same no matter how many times a webhook that has failed is retried', so within one
   * source it is the delivery's identity: two alerts with the same body differ here, and a
   * retry of one alert does not.
   */
  key: string;
  /** When this attempt was sent, in Unix milliseconds, from the signed `webhook-timestamp`. */
  at: number;
}

/**
 * Why a delivery is not trusted:
 * - `missing`: one of the three headers is absent.
 * - `malformed`: a header is repeated or does not read, or no listed signature reads.
 * - `version`: every signature that reads is of a scheme other than `v1`.
 * - `mismatch`: no `v1` signature was made with a secret this source holds.
 * - `stale`: the signature is right and the signed time is older than the tolerance.
 * - `early`: the signature is right and the signed time is further ahead than the tolerance.
 */
export type Refused = 'missing' | 'malformed' | 'version' | 'mismatch' | 'stale' | 'early';

export type Checked =
  | { ok: true; value: Signed }
  | { ok: false; error: { code: 'oversize'; limit: number } }
  | { ok: false; error: { code: 'signature'; reason: Refused } };

export interface Bounds {
  /** The current time in Unix milliseconds; the system clock when omitted. */
  now?: number;
  /** Seconds a signed time may be behind or ahead of `now`. */
  tolerance?: number;
  /** The largest body checked, in bytes. */
  bytes?: number;
}

/**
 * The bytes each passed delivery was checked over, kept here and not on the value handed out:
 * `read` takes them from here, so a buffer the caller reuses after `check` cannot change what
 * is read, and an object that did not come from `check` has no entry.
 */
const bodies = new WeakMap<Signed, Uint8Array>();

/** The body a passed delivery was checked over; `undefined` for anything `check` did not make. */
export function bodyOf(signed: Signed): Uint8Array | undefined {
  return bodies.get(signed);
}

function refuse(reason: Refused): Checked {
  return { ok: false, error: { code: 'signature', reason } };
}

/**
 * The `v1` signatures a `webhook-signature` header lists, each as its 32 bytes. The header is
 * 'a space delimited list of signatures', one per secret or scheme the sender signs with, so
 * an entry that does not read, or one of a scheme not checked here, is passed over and the
 * rest still count.
 */
function listed(header: string): { macs: Buffer[]; other: boolean } {
  const macs: Buffer[] = [];
  let other = false;
  for (const entry of header.split(' ')) {
    const comma = entry.indexOf(',');
    if (comma <= 0) {
      continue;
    }
    if (entry.slice(0, comma) !== VERSION) {
      other = true;
      continue;
    }
    const mac = bytesOf(entry.slice(comma + 1));
    if (mac != null && mac.length === MAC_BYTES) {
      macs.push(mac);
    }
  }
  return { macs, other };
}

/**
 * Checks one delivery against the Standard Webhooks symmetric scheme: the sender signs
 * `id.timestamp.body` with HMAC-SHA256, keyed by the bytes its `whsec_` secret holds, and
 * lists the result in `webhook-signature` as `v1,<base64>`.
 *
 * `secrets` are the one or two secrets the source holds; a delivery passes when any listed
 * `v1` signature was made with any of them, which is what lets a sender rotate with no gap.
 * A refusal is an expected outcome and is returned. Secrets that are absent, too many, or not
 * `whsec_` secrets are the caller's error and throw; neither a result nor an error carries a
 * secret or the signature that was expected.
 *
 * The time is judged only after the signature holds, so `stale` and `early` always describe
 * a delivery the sender really made.
 */
export function check(inbound: Inbound, secrets: readonly string[], bounds: Bounds = {}): Checked {
  if (secrets.length === 0 || secrets.length > SECRETS) {
    throw new Error(`A webhook source verifies with 1 to ${SECRETS} secrets`);
  }
  const keys = secrets.map((secret) => {
    const key = keyOf(secret);
    if (key == null) {
      throw new Error('A webhook secret is whsec_ followed by 24 to 64 bytes in base64');
    }
    return key;
  });
  const limit = bounds.bytes ?? BODY_BYTES;
  if (inbound.body.byteLength > limit) {
    return { ok: false, error: { code: 'oversize', limit } };
  }
  const { headers } = inbound;
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (id == null || timestamp == null || signature == null) {
    return refuse('missing');
  }
  if (
    typeof id !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof signature !== 'string' ||
    !ID.test(id) ||
    !TIMESTAMP.test(timestamp)
  ) {
    return refuse('malformed');
  }
  const { macs, other } = listed(signature);
  if (macs.length === 0) {
    return refuse(other ? 'version' : 'malformed');
  }
  const body = new Uint8Array(inbound.body);
  const prefix = Buffer.from(`${id}.${timestamp}.`, 'utf8');
  /**
   * Every listed signature is compared with every key's, in constant time each and with no
   * early exit: 'failing to do so can expose consumers to timing-attacks and turn them into
   * signing oracles'.
   */
  let matched = false;
  for (const key of keys) {
    const expected = createHmac('sha256', key).update(prefix).update(body).digest();
    for (const mac of macs) {
      matched = timingSafeEqual(expected, mac) || matched;
    }
  }
  if (!matched) {
    return refuse('mismatch');
  }
  const seconds = Number(timestamp);
  const now = Math.floor((bounds.now ?? Date.now()) / 1000);
  const tolerance = bounds.tolerance ?? TOLERANCE;
  if (now - seconds > tolerance) {
    return refuse('stale');
  }
  if (seconds - now > tolerance) {
    return refuse('early');
  }
  const signed: Signed = Object.freeze({
    provider: 'webhook',
    digest: createHash('sha256').update(body).digest('hex'),
    key: id,
    at: seconds * 1000,
  });
  bodies.set(signed, body);
  return { ok: true, value: signed };
}
