import { createHash } from 'node:crypto';
import type { Rejected, Verdict, Verified } from '../provider';
import type { Limits, Outcome } from '../occurrence';
import type { Checked, Signed } from './verify';
import { RECEIVED, read } from './read';

/** A sender's id kept as the delivery's log label only when it is a short plain token. */
const PLAIN = /^[A-Za-z0-9_~:-]{1,128}$/;

/**
 * What each passed delivery was checked as, kept here and not on the value handed out: `parse`
 * reads the body through it, so an object that did not come from a check has no entry.
 */
const checked = new WeakMap<Verified, Signed>();

/**
 * A delivery's identity: the sender's id for it, which the signature covers and a retry keeps
 * the same, scoped to the connection it was posted to, since two senders may pick the same id.
 * In hex, so it is also the id of the item the delivery is.
 */
export function identity(connection: string | null, id: string): string {
  return createHash('sha256')
    .update(JSON.stringify(['webhook', connection, id]))
    .digest('hex');
}

/**
 * A check's result as the contract has it. `connection` is the source the delivery was posted
 * to; `null` only where no address was known, which a received delivery always has.
 */
export function verdict(result: Checked, connection: string | null): Verdict {
  if (!result.ok) {
    // A body over the bound is refused before any check when a delivery is received, so this
    // is a caller that checked a body itself; it is not a delivery that reads.
    const reason: Rejected = result.error.code === 'oversize' ? 'malformed' : result.error.reason;
    return { ok: false, error: { code: 'signature', reason } };
  }
  const signed = result.value;
  const verified: Verified = Object.freeze({
    provider: 'webhook',
    digest: signed.digest,
    key: identity(connection, signed.key),
    ...(PLAIN.test(signed.key) && { delivery: signed.key }),
  });
  checked.set(verified, signed);
  return { ok: true, value: verified };
}

/**
 * Reads a verified delivery as the one event a source sends. It is about no item a
 * conversation can follow: its item is the delivery itself, so it is its own turn. Nobody is
 * named as causing it and no repository is involved. It never throws for what the body holds.
 */
export function parse(verified: Verified, limits?: Limits): Outcome {
  const signed = checked.get(verified);
  if (signed == null || verified.key == null) {
    throw new Error('parse takes only a delivery that verify passed');
  }
  const result = read(signed, limits);
  if (!result.ok) {
    return { ok: false, error: { code: 'malformed', field: 'body' } };
  }
  const { kind, occurredAt, text, bytes } = result.value;
  return {
    ok: true,
    value: [
      {
        type: RECEIVED,
        item: { provider: 'webhook', kind: 'delivery', id: verified.key },
        occurredAt,
        ...(kind != null && { kind }),
        ...(text != null && { text }),
        bytes,
      },
    ],
  };
}
