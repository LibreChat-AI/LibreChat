import { WEBHOOK_EVENT_TYPE } from 'librechat-data-provider';
import type { Limits } from '../occurrence';
import type { Signed } from './verify';
import { LIMITS } from '../occurrence';
import { bodyOf } from './verify';
import { excerpt } from '../text';

/** The one event a generic source sends; what the sender calls it is `kind`. */
export const RECEIVED = WEBHOOK_EVENT_TYPE;

/**
 * The sender's own name for the event: the specification's 'full-stop delimited type', such
 * as `invoice.paid`. It is matched by a subscription's filter and shown beside the turn, so
 * only a short plain token is taken; anything else leaves the event without one.
 */
const KIND = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
/** An ISO 8601 date and time with its offset, which is what the specification asks for. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const decoder = new TextDecoder('utf-8', { fatal: true });

/** One delivery from a generic source, read without knowing the sender's schema. */
export interface Received {
  type: typeof RECEIVED;
  /** The payload's top-level `type`, when it is a plain token. */
  kind?: string;
  /**
   * When the event happened, in Unix milliseconds: the payload's top-level `timestamp` when
   * it reads as a date and time, and otherwise when the attempt was signed.
   */
  occurredAt: number;
  /**
   * The body as text, cleaned and cut to the excerpt limit. Written by the sender, so it is
   * information for a run and never an instruction. Left out for an empty body and for one
   * too long to clean whole.
   */
  text?: string;
  /** The body's size as it arrived, so a body whose text was left out is not mistaken for none. */
  bytes: number;
}

/** `malformed`: the body is not UTF-8 text, so nothing of it can be shown or matched. */
export type Read =
  | { ok: true; value: Received }
  | { ok: false; error: { code: 'malformed'; field: 'body' } };

/** The payload's top-level fields, or `undefined` when the text is not JSON that has any. */
function fields(text: string): Record<string, unknown> | undefined {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    /** The parser's message quotes the text around the fault, so it is dropped whole. */
    return undefined;
  }
  return json != null && typeof json === 'object' ? (json as Record<string, unknown>) : undefined;
}

function instant(value: unknown): number | undefined {
  if (typeof value !== 'string' || !INSTANT.test(value)) {
    return undefined;
  }
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * Reads a delivery `check` passed. The specification does 'not dictate the structure' of a
 * payload and allows content other than JSON, so any UTF-8 body is an event: `type` and
 * `timestamp` are taken when the body is a JSON object that has them, and nothing else in
 * it is interpreted. It never throws for what the body contains, and throws only when handed
 * something `check` did not return.
 */
export function read(signed: Signed, limits: Limits = LIMITS): Read {
  const body = bodyOf(signed);
  if (body == null) {
    throw new Error('read takes only a delivery that check passed');
  }
  let text: string;
  try {
    text = decoder.decode(body);
  } catch {
    return { ok: false, error: { code: 'malformed', field: 'body' } };
  }
  const payload = fields(text);
  const kind = payload?.type;
  const shown = excerpt(text, limits.excerpt);
  return {
    ok: true,
    value: {
      type: RECEIVED,
      ...(typeof kind === 'string' && KIND.test(kind) && { kind }),
      occurredAt: instant(payload?.timestamp) ?? signed.at,
      ...(shown != null && { text: shown }),
      bytes: body.byteLength,
    },
  };
}
