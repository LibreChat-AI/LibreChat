import { DEFAULT_SESSION_EXPIRY } from '@librechat/data-schemas';
import { math } from '../utils/math';

/** The session token lifetime in milliseconds. `SESSION_EXPIRY` may be an expression. */
export function getSessionExpiry(configured: string | undefined): number {
  return math(configured, DEFAULT_SESSION_EXPIRY);
}
