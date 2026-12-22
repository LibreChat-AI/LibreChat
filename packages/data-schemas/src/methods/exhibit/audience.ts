import { PermissionBits, PrincipalType } from 'librechat-data-provider';
import type { ArtifactAudience } from '~/types/exhibit';
import type { IAclEntry } from '~/types';

type Grant = Pick<IAclEntry, 'principalType' | 'principalId' | 'permBits' | 'expiredAt'>;

/**
 * Takes all grants on one artifact. An expired one can still be in the database, because the
 * database removes it with a delay, and it opens nothing any more.
 */
export function audienceOf(grants: Grant[], now: Date = new Date()): ArtifactAudience {
  const users = new Set<string>();
  let isGrouped = false;
  for (const { principalType, principalId, permBits, expiredAt } of grants) {
    const isOpen = (permBits & PermissionBits.VIEW) !== 0 && !(expiredAt && expiredAt <= now);
    if (!isOpen) {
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
