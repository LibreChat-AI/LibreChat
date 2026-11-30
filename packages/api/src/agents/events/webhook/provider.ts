import type { Bounds, Checked, Signed } from './verify';
import type { Inbound } from '../provider';
import type { Limits } from '../catalog';
import type { Read } from './read';
import { check } from './verify';
import { read } from './read';

/**
 * A generic source that signs its deliveries the Standard Webhooks way. It has the three
 * steps every provider has, in the same order: `verify`, then `parse` or `lifecycle`, and
 * only then may the caller act on what the body says.
 *
 * Two things differ from a provider whose app the deployment owns. The secret belongs to the
 * source, so the caller finds the source before it can verify, from the delivery's address
 * and never from its body; and a source may hold two secrets while one is being replaced.
 * There is no install to report on, so `lifecycle` has nothing to say.
 */
export interface Source {
  name: 'webhook';
  /**
   * Checks the signature over the raw bytes, before anything is parsed, with the secret or
   * secrets the source holds. A rejection is an expected outcome and is returned; a missing
   * or unreadable secret is the caller's error and throws. Neither carries a secret.
   */
  verify(inbound: Inbound, secrets: string | readonly string[], bounds?: Bounds): Checked;
  /** Reads a verified delivery. It never throws for what the body contains. */
  parse(signed: Signed, limits?: Limits): Read;
  /** Always `null`: a source has no install whose state could change. */
  lifecycle(signed: Signed): null;
}

function verify(inbound: Inbound, secrets: string | readonly string[], bounds?: Bounds): Checked {
  return check(inbound, typeof secrets === 'string' ? [secrets] : secrets, bounds);
}

export const webhook: Source = { name: 'webhook', verify, parse: read, lifecycle: () => null };
