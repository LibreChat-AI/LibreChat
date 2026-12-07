import { createHash } from 'node:crypto';

/** The most of an answer one reply holds; GitHub refuses a comment past 65,536 characters. */
export const REPLY_MAX = 60_000;

/** An answer cut to what one reply holds, saying so where it was cut. */
export function bounded(body: string, max: number = REPLY_MAX): string {
  return body.length <= max ? body : `${body.slice(0, max)}\n\n…`;
}

/**
 * A UUID that is the same for the same `key` and `purpose` every time, for a provider that lets
 * the caller name what it creates: a post sent again after a lost answer names the same thing,
 * and the provider refuses the copy.
 */
export function stableUuid(key: string, purpose: string): string {
  const hex = createHash('sha256').update(`${purpose}\0${key}`).digest('hex');
  // Version 4 and RFC 4122 variant bits, so any UUID check reads it as one.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
