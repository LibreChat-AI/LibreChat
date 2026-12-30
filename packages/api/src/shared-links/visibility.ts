import { Permissions } from 'librechat-data-provider';
import type { TInterfaceConfig } from 'librechat-data-provider';

/**
 * Whether a new shared link is open to everyone as soon as it is created. Otherwise it starts
 * with its owner alone, who opens it from the link's access window. An owner without `SHARE`
 * has no access window and could never open a private link, so theirs is public at creation.
 */
export function isPublicOnCreation(
  permissions: Partial<Record<Permissions, boolean>> | undefined,
  sharedLinks: TInterfaceConfig['sharedLinks'],
): boolean {
  if (permissions?.[Permissions.SHARE_PUBLIC] !== true) {
    return false;
  }
  if (permissions[Permissions.SHARE] !== true) {
    return true;
  }
  return typeof sharedLinks === 'object' && sharedLinks.publicByDefault === true;
}
