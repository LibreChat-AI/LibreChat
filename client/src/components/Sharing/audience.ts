import { PrincipalType } from 'librechat-data-provider';
import type { AccessRoleIds, TPrincipal } from 'librechat-data-provider';

/** Who can open a resource: only the viewer, only its owner (seen by an admin), chosen people
 *  or groups, all users, or with `linked` anyone who has its public link. `shared` where only a
 *  count is known, which all users add one to, and `unsaid` where the permissions do not tell the
 *  whole of it. */
export type Audience = 'you' | 'owner' | 'some' | 'everyone' | 'linked' | 'shared' | 'unsaid';

/** Reads the audience off the saved permissions, the same data the share dialog lists. */
export function getAudience({
  shares,
  isPublic,
  ownerRole,
  userId,
}: {
  shares: TPrincipal[];
  isPublic: boolean;
  ownerRole?: AccessRoleIds;
  userId?: string;
}): Audience {
  if (isPublic) {
    return 'everyone';
  }
  const isUser = (share: TPrincipal) => share.type === PrincipalType.USER;
  if (shares.every((share) => isUser(share) && userId != null && share.id === userId)) {
    return 'you';
  }
  if (shares.length === 1 && isUser(shares[0]) && shares[0].accessRoleId === ownerRole) {
    return 'owner';
  }
  return 'some';
}
