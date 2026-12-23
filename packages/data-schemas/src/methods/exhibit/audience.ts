import { PermissionBits, PrincipalType } from 'librechat-data-provider';
import type { ArtifactAudience } from '~/types/exhibit';
import type { IAclEntry } from '~/types';

type Grant = Pick<IAclEntry, 'principalType' | 'principalId' | 'permBits' | 'expiredAt'>;

const isExpired = ({ expiredAt }: Grant, now: Date): boolean =>
  expiredAt != null && expiredAt <= now;

/**
 * Whether this person can change a resource, and nobody else can change it or pass it on. Takes all
 * grants on it. Whoever administers all resources of the kind has no grant and is not counted.
 */
export function isOnlyKeeper(grants: Grant[], userId: string, now: Date = new Date()): boolean {
  const keeps = PermissionBits.EDIT | PermissionBits.SHARE;
  const keepers = grants.filter(
    (grant) => (grant.permBits & keeps) !== 0 && !isExpired(grant, now),
  );
  const isTheirs = ({ principalType, principalId }: Grant): boolean =>
    principalType === PrincipalType.USER && String(principalId) === userId;
  return (
    keepers.every(isTheirs) &&
    keepers.some(({ permBits }) => (permBits & PermissionBits.EDIT) !== 0)
  );
}

/**
 * Takes all grants on one artifact. An expired one can still be in the database, because the
 * database removes it with a delay, and it opens nothing any more.
 */
export function audienceOf(grants: Grant[], now: Date = new Date()): ArtifactAudience {
  const users = new Set<string>();
  let isGrouped = false;
  for (const grant of grants) {
    const { principalType, principalId, permBits } = grant;
    if ((permBits & PermissionBits.VIEW) === 0 || isExpired(grant, now)) {
      continue;
    }
    if (principalType === PrincipalType.PUBLIC) {
      return 'everyone';
    }
    if (principalType === PrincipalType.USER) {
      users.add(String(principalId));
    } else {
      isGrouped = true;
    }
  }
  if (isGrouped) {
    return 'groups';
  }
  return users.size > 1 ? 'users' : 'owner';
}
