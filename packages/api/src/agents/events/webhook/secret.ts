import { randomBytes } from 'node:crypto';

/** How a Standard Webhooks symmetric secret is written: this prefix, then the key in base64. */
export const PREFIX = 'whsec_';
/**
 * The specification's bounds for a symmetric key: 'Random. Between 24 bytes (192 bits) and
 * 64 bytes (512 bits)'.
 */
export const MIN_BYTES = 24;
export const MAX_BYTES = 64;

/**
 * The bytes a base64 text stands for, or `null` unless it is the one canonical spelling of
 * them: standard alphabet, padded, no stray bits. Node's own decoder skips what it does not
 * recognise and reads the URL-safe alphabet too, so without the round trip two different
 * texts could read as the same bytes.
 */
export function bytesOf(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'base64');
  return bytes.toString('base64') === text ? bytes : null;
}

/**
 * The signing key a secret holds, or `null` when it is not a `whsec_` secret of 24 to 64
 * bytes. The specification signs with 'the base64 decoded part after `whsec_`'.
 */
export function keyOf(secret: string): Buffer | null {
  if (!secret.startsWith(PREFIX)) {
    return null;
  }
  const key = bytesOf(secret.slice(PREFIX.length));
  return key != null && key.length >= MIN_BYTES && key.length <= MAX_BYTES ? key : null;
}

/** A new random secret in the `whsec_` form, for a sender that takes its secret from here. */
export function mint(bytes = 32): string {
  if (!Number.isInteger(bytes) || bytes < MIN_BYTES || bytes > MAX_BYTES) {
    throw new Error(`A webhook secret holds ${MIN_BYTES} to ${MAX_BYTES} bytes`);
  }
  return `${PREFIX}${randomBytes(bytes).toString('base64')}`;
}
