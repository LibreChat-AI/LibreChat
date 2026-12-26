import { createHash } from 'crypto';

/**
 * Names a stored credential without opening it. It is made from the encrypted value, which is
 * different each time the same credential is stored, so it says nothing about the credential.
 */
export function markSecret(stored: string): string {
  return createHash('sha256').update(stored).digest('base64url');
}
