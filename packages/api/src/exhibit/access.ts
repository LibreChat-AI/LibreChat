import { SystemCapabilities } from '@librechat/data-schemas';
import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { CapabilityUser, HasCapabilityFn } from '~/middleware/capabilities';

export type ArtifactOperation =
  | 'metadata'
  | 'content'
  | 'edit'
  | 'archive'
  | 'delete'
  /** Making the artifact public by a link, changing that link and seeing its address. */
  | 'share'
  /** Ending the public link, whoever made it. */
  | 'withdraw';

interface Rule {
  bit: PermissionBits;
  /** Also open to holders of MANAGE_ARTIFACTS, who have no grant on the artifact. */
  managed: boolean;
}

/**
 * What each operation on an artifact takes. Management reaches the record and its life
 * cycle and never the content: whoever manages artifacts opens one only with a grant on it.
 */
const rules: Record<ArtifactOperation, Rule> = {
  metadata: { bit: PermissionBits.VIEW, managed: true },
  content: { bit: PermissionBits.VIEW, managed: false },
  edit: { bit: PermissionBits.EDIT, managed: false },
  archive: { bit: PermissionBits.DELETE, managed: true },
  delete: { bit: PermissionBits.DELETE, managed: true },
  share: { bit: PermissionBits.SHARE, managed: false },
  withdraw: { bit: PermissionBits.SHARE, managed: true },
};

export type ArtifactAccess =
  | { ok: true; permissions: number }
  /** `not_found` keeps the artifact's existence from a caller who may not see it. */
  | { ok: false; error: { code: 'not_found' | 'forbidden' } };

/** What only a grant allows, so that no capability has to be asked for. */
type GrantedOperation = 'content' | 'edit' | 'share';

/** The ones of these artifacts, by database id, on which this user may do something. */
export type FilterArtifactAccess = (
  user: CapabilityUser,
  ids: string[],
  operation: GrantedOperation,
) => Promise<Set<string>>;

/** The same rule as `createArtifactAccess` for many artifacts, in as many reads as for one. */
export function createArtifactFilter({
  db,
}: {
  db: Pick<AllMethods, 'getUserPrincipals' | 'getEffectivePermissionsForResources'>;
}): FilterArtifactAccess {
  return async (user, ids, operation) => {
    if (ids.length === 0) {
      return new Set();
    }
    const { bit } = rules[operation];
    const principals = await db.getUserPrincipals({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
    });
    const permissions = await db.getEffectivePermissionsForResources(
      principals,
      ResourceType.ARTIFACT,
      ids,
    );
    return new Set(ids.filter((id) => ((permissions.get(id) ?? 0) & bit) === bit));
  };
}

export interface ArtifactAccessDeps {
  db: Pick<AllMethods, 'getUserPrincipals' | 'getEffectivePermissions'>;
  hasCapability: HasCapabilityFn;
}

/** `id` is the database id that grants refer to, not the public `artifactId`. */
export type CheckArtifactAccess = (
  user: CapabilityUser,
  id: string,
  operation: ArtifactOperation,
) => Promise<ArtifactAccess>;

/**
 * The one access rule for artifacts. The generic resource check is unsuitable here, because
 * it lets a capability holder through for every operation. A failed lookup throws: it must
 * not look like a missing grant.
 */
export function createArtifactAccess({
  db,
  hasCapability,
}: ArtifactAccessDeps): CheckArtifactAccess {
  return async (user, id, operation) => {
    const { bit, managed } = rules[operation];
    const principals = await db.getUserPrincipals({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
    });
    const permissions = await db.getEffectivePermissions(principals, ResourceType.ARTIFACT, id);
    if ((permissions & bit) === bit) {
      return { ok: true, permissions };
    }
    if (managed && (await hasCapability(user, SystemCapabilities.MANAGE_ARTIFACTS))) {
      return { ok: true, permissions };
    }
    const visible = (permissions & PermissionBits.VIEW) === PermissionBits.VIEW;
    return { ok: false, error: { code: visible ? 'forbidden' : 'not_found' } };
  };
}
