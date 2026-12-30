import { Permissions, PermissionTypes } from './permissions';
import { PrincipalType } from './accessPermissions';

/**
 * How the sharing scopes of one resource type map onto role permission bits:
 *
 *   people   → SHARE         needs PEOPLE_PICKER.VIEW_USERS
 *   groups   → SHARE_GROUPS  needs PEOPLE_PICKER.VIEW_GROUPS and VIEW_ROLES
 *   everyone → SHARE_PUBLIC  needs no lookup
 *
 * "Sharing on" for a role is any scope on; there is no separate master bit. The lookups
 * stay role-wide (one people picker serves every resource type), while each scope is
 * per resource type, which is why groups needed its own bit: `SHARE` alone could not
 * say "agents with people but not with groups".
 */
export enum ShareScope {
  PEOPLE = 'people',
  GROUPS = 'groups',
  EVERYONE = 'everyone',
}

/** Resource permission types that carry the three sharing scopes. */
export const SHARE_SCOPE_TYPES = [
  PermissionTypes.AGENTS,
  PermissionTypes.PROMPTS,
  PermissionTypes.MCP_SERVERS,
  PermissionTypes.REMOTE_AGENTS,
  PermissionTypes.SKILLS,
  PermissionTypes.ARTIFACTS,
  PermissionTypes.PROJECTS,
  PermissionTypes.PLUGINS,
] as const;

export type ShareScopeType = (typeof SHARE_SCOPE_TYPES)[number];

export const shareScopeBits: Record<ShareScope, Permissions> = {
  [ShareScope.PEOPLE]: Permissions.SHARE,
  [ShareScope.GROUPS]: Permissions.SHARE_GROUPS,
  [ShareScope.EVERYONE]: Permissions.SHARE_PUBLIC,
};

/** The people picker lookups each scope depends on. */
export const shareScopeLookups: Record<ShareScope, Permissions[]> = {
  [ShareScope.PEOPLE]: [Permissions.VIEW_USERS],
  [ShareScope.GROUPS]: [Permissions.VIEW_GROUPS, Permissions.VIEW_ROLES],
  [ShareScope.EVERYONE]: [],
};

/** The scope a grant to a principal of this type needs; `undefined` for public grants. */
export const principalShareScope: Partial<Record<PrincipalType, ShareScope>> = {
  [PrincipalType.USER]: ShareScope.PEOPLE,
  [PrincipalType.GROUP]: ShareScope.GROUPS,
  [PrincipalType.ROLE]: ShareScope.GROUPS,
};

type Flags = Partial<Record<string, boolean | undefined>> | undefined;
type RolePermissions = Partial<Record<string, Flags>>;

export function isShareScopeType(type: string): type is ShareScopeType {
  return (SHARE_SCOPE_TYPES as readonly string[]).includes(type);
}

/**
 * The scopes a role's permissions for one resource type turn on. A role stored before
 * `SHARE_GROUPS` existed inherits it from `SHARE`, which is what sharing with groups
 * required until then.
 */
export function getShareScopes(flags: Flags): Record<ShareScope, boolean> {
  const people = flags?.[Permissions.SHARE] === true;
  const groups = flags?.[Permissions.SHARE_GROUPS] ?? people;
  return {
    [ShareScope.PEOPLE]: people,
    [ShareScope.GROUPS]: groups === true,
    [ShareScope.EVERYONE]: flags?.[Permissions.SHARE_PUBLIC] === true,
  };
}

export interface SharingConflict {
  permissionType: ShareScopeType;
  scope: ShareScope;
  lookup: Permissions;
}

/** Scopes that are on while a lookup they need is off: sharing that cannot work. */
export function getSharingConflicts(permissions: RolePermissions | undefined): SharingConflict[] {
  const picker = permissions?.[PermissionTypes.PEOPLE_PICKER];
  const conflicts: SharingConflict[] = [];
  for (const permissionType of SHARE_SCOPE_TYPES) {
    const scopes = getShareScopes(permissions?.[permissionType]);
    for (const scope of Object.values(ShareScope)) {
      if (!scopes[scope]) {
        continue;
      }
      for (const lookup of shareScopeLookups[scope]) {
        if (picker?.[lookup] !== true) {
          conflicts.push({ permissionType, scope, lookup });
        }
      }
    }
  }
  return conflicts;
}

/**
 * A client that knows only the combined SHARE bit (an older admin panel, or the roles API used
 * directly) sends SHARE without SHARE_GROUPS; SHARE_GROUPS follows it there, as SHARE alone used
 * to cover groups and roles.
 */
function withLegacyShare(
  update: Record<string, Record<string, boolean>>,
): Record<string, Record<string, boolean>> {
  const next = { ...update };
  for (const [type, flags] of Object.entries(update)) {
    if (
      isShareScopeType(type) &&
      typeof flags[Permissions.SHARE] === 'boolean' &&
      flags[Permissions.SHARE_GROUPS] === undefined
    ) {
      next[type] = { ...flags, [Permissions.SHARE_GROUPS]: flags[Permissions.SHARE] };
    }
  }
  return next;
}

/**
 * The stored values a sharing decision on this update was made against, as
 * `"<permissionType>.<flag>"` paths (`null` for a field that was absent). Writing the update only
 * while the role still holds them keeps two concurrent updates from together leaving a scope on
 * without its lookup: turning a lookup off depends on the scope bits read, a scope the update
 * turns on depends on the lookups it needs being on, and a scope it sends as on that already was
 * depends on still being on.
 */
export function getSharingPreconditions(
  current: RolePermissions | undefined,
  update: Record<string, Record<string, boolean>>,
): Record<string, boolean | null> {
  const expected: Record<string, boolean | null> = {};
  const pickerUpdate = update[PermissionTypes.PEOPLE_PICKER] ?? {};
  if (Object.values(pickerUpdate).some((value) => value === false)) {
    for (const type of SHARE_SCOPE_TYPES) {
      for (const flag of [Permissions.SHARE, Permissions.SHARE_GROUPS]) {
        expected[`${type}.${flag}`] = current?.[type]?.[flag] ?? null;
      }
    }
  }
  for (const type of SHARE_SCOPE_TYPES) {
    if (!update[type]) {
      continue;
    }
    const before = getShareScopes(current?.[type]);
    const after = getShareScopes({ ...current?.[type], ...update[type] });
    for (const scope of Object.values(ShareScope)) {
      const lookups = shareScopeLookups[scope];
      if (!after[scope] || lookups.length === 0) {
        continue;
      }
      if (!before[scope]) {
        for (const lookup of lookups) {
          expected[`${PermissionTypes.PEOPLE_PICKER}.${lookup}`] = true;
        }
        continue;
      }
      const bit = shareScopeBits[scope];
      if (update[type][bit] !== true) {
        continue;
      }
      const stored = current?.[type]?.[bit] ?? null;
      expected[`${type}.${bit}`] = stored;
      if (stored === null) {
        expected[`${type}.${Permissions.SHARE}`] = true;
      }
    }
  }
  return expected;
}

export type SharingUpdateResult =
  | { ok: true; value: Record<string, Record<string, boolean>> }
  | {
      ok: false;
      error: { code: 'SHARING_LOOKUP_REQUIRED'; message: string; conflicts: SharingConflict[] };
    };

/**
 * Checks a role permission update against the role it applies to. A scope that was off and that
 * the update turns on also turns on the lookups it needs, unless the same update turns that
 * lookup off, which is a contradiction and is refused; so is turning a lookup off while a stored
 * scope needs it. A scope that was already on brings no lookups, also when the update sends it
 * again, so a contradiction the role already had is left as it is.
 */
export function resolveSharingUpdate(
  current: RolePermissions | undefined,
  requested: Record<string, Record<string, boolean>>,
): SharingUpdateResult {
  const update = withLegacyShare(requested);
  const pickerUpdate = update[PermissionTypes.PEOPLE_PICKER] ?? {};
  const merged: RolePermissions = { ...current };
  for (const [type, flags] of Object.entries(update)) {
    merged[type] = { ...current?.[type], ...flags };
  }

  const enabled: Record<string, boolean> = {};
  const conflicts: SharingConflict[] = [];
  for (const conflict of getSharingConflicts(merged)) {
    const { permissionType, scope, lookup } = conflict;
    if (pickerUpdate[lookup] === false) {
      conflicts.push(conflict);
    } else if (!getShareScopes(current?.[permissionType])[scope]) {
      enabled[lookup] = true;
    }
  }

  if (conflicts.length > 0) {
    return {
      ok: false,
      error: {
        code: 'SHARING_LOOKUP_REQUIRED',
        message: 'A sharing scope that is on needs the people picker lookup this update turns off',
        conflicts,
      },
    };
  }
  if (Object.keys(enabled).length === 0) {
    return { ok: true, value: update };
  }
  return {
    ok: true,
    value: {
      ...update,
      [PermissionTypes.PEOPLE_PICKER]: { ...pickerUpdate, ...enabled },
    },
  };
}
