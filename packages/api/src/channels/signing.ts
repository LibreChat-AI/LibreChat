import { z } from 'zod';
import { createHmac, timingSafeEqual } from 'node:crypto';

/** One request as Slack signed it; `signature` already has Slack's `v0=` and 64 hex digits. */
export interface SlackSignature {
  timestamp: string;
  signature: string;
  body: Buffer;
}

export function signsSlackRequest(secret: string, request: SlackSignature): boolean {
  const digest = createHmac('sha256', secret)
    .update(`v0:${request.timestamp}:`)
    .update(request.body)
    .digest('hex');
  const given = Buffer.from(request.signature);
  const expected = Buffer.from(`v0=${digest}`);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/* Slack's own check is under 200 bytes, with a challenge of letters and digits. */
const HELD_BODY_BYTES = 1024;
const addressCheck = z.object({
  type: z.literal('url_verification'),
  challenge: z.string().regex(/^[\w-]{1,128}$/),
});

/** Whether a request that no saved secret signed is an address check plain enough to answer. */
export function isPlainAddressCheck(body: Buffer): boolean {
  if (body.length > HELD_BODY_BYTES) return false;
  try {
    return addressCheck.safeParse(JSON.parse(body.toString())).success;
  } catch {
    return false;
  }
}
