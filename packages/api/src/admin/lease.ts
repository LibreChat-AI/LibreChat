import { Types } from 'mongoose';
import { PrincipalType } from 'librechat-data-provider';
import { logger, withStoredLease } from '@librechat/data-schemas';
import type { LeaseDeps, LeaseOptions } from '@librechat/data-schemas';
import {
  ResourcePermissionsBusyError,
  ResourcePermissionsUnavailableError,
} from '~/acl/accessControlService';
import { getSafeErrorMetadata } from '~/utils/errors';

export type { LeaseDeps, LeaseOptions } from '@librechat/data-schemas';

/** One key per grant, with ObjectId hex case-folded the way the ACL lease key is. */
export function grantLeaseKey(
  principalType: string,
  principalId: string,
  capability: string,
  tenantId?: string,
): string {
  /** Role names are case-sensitive strings; only ObjectId-backed principals are canonicalized. */
  const id =
    principalType !== PrincipalType.ROLE && Types.ObjectId.isValid(principalId)
      ? new Types.ObjectId(principalId).toString()
      : principalId;
  return `grant:${principalType.toLowerCase()}:${id}:${capability}:${tenantId ?? ''}`;
}

/** A lock-store failure is a retryable 503, never a raw driver error. */
const unavailable = (): never => {
  throw new ResourcePermissionsUnavailableError();
};

/**
 * Runs `fn` while holding a lease on `key`, so the audit entry and the write of one
 * grant are ordered against a concurrent change of the same grant. `fence` re-validates
 * and extends the lease and throws `ResourcePermissionsBusyError` once it was lost.
 * Without lease deps `fn` runs unserialized.
 */
export async function withLease<T>(
  deps: LeaseDeps | undefined,
  key: string,
  fn: (fence: () => Promise<void>) => Promise<T>,
  options: LeaseOptions = {},
): Promise<T> {
  if (!deps) return fn(async () => undefined);
  return withStoredLease(
    deps,
    key,
    fn,
    {
      busy: () => new ResourcePermissionsBusyError(),
      unavailable,
      releaseFailure: (error) =>
        logger.error(
          '[adminGrants] Lease release failed; it expires on its own',
          getSafeErrorMetadata(error),
        ),
    },
    options,
  );
}
