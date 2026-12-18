import get from 'lodash/get';
import { randomUUID } from 'node:crypto';
import { SystemRoles } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type { RecordAuditEntry } from '~/admin/audit';
import { recordSystemAuditEntry } from '~/admin/audit';
import { getSafeErrorMetadata } from '~/utils/errors';
import { hasOpenIDRoleAudience } from '~/utils/oidc';
import { isEnabled } from '~/utils';

/** Roles that always exist: a write to one never needs reading back. */
const systemRoles = new Set<string>(Object.values(SystemRoles));

export function getOpenIdAdminRoleOutcome({
  kind,
  source,
  roles,
  adminRole,
}: {
  kind: string;
  source: object | null;
  roles: unknown;
  adminRole: string;
}): boolean | undefined {
  if (kind === 'access' && !source) {
    return undefined;
  }
  let values: unknown[] = [];
  if (Array.isArray(roles)) {
    values = roles;
  } else if (typeof roles === 'string') {
    values = roles.split(/[\s,]+/).filter(Boolean);
  }
  return Boolean(roles && (roles === true || values.includes(adminRole)));
}

export type OpenIdRoleSyncClaimSource = 'access' | 'id' | 'userinfo';

export type OpenIdRoleSyncOptions = {
  enabled: boolean;
  apiEnabled: boolean;
  claimSource: OpenIdRoleSyncClaimSource;
  claim?: string;
  rolePriority: string[];
  fallbackRole?: string;
};

type OpenIdRoleSyncSelectionInput = {
  currentRole?: string;
  openIdRoleValues?: string | unknown[];
  rolePriority: string[];
  fallbackRole?: string;
};

export type OpenIdRoleSyncSelectionResult = {
  selectedRole?: string;
  reason?: 'matched_priority' | 'kept_current' | 'fallback' | 'no_matching_role';
};

type OpenIdRolesForOpenIdSyncInput = {
  options: OpenIdRoleSyncOptions;
  accessToken?: string;
  accessClaims?: unknown;
  audience?: string;
  idToken?: string;
  claims?: unknown;
  userinfo?: unknown;
  decodeToken: (token: string) => unknown;
  resolveGroupOverage?: () => Promise<string[] | null>;
};

type OpenIdRoleSyncRolesLookup = (
  roleNames: string[],
  fieldsToSelect?: string | string[] | null,
) => Promise<Array<{ _id?: unknown; name?: string | null }> | null | undefined>;

type LibreChatRolesForOpenIdSyncInput = {
  rolePriority: string[];
  fallbackRole?: string;
  getRolesByNames: OpenIdRoleSyncRolesLookup;
  logPrefix?: string;
};

type LibreChatRolesForOpenIdSync = {
  rolePriority: string[];
  fallbackRole?: string;
};

/**
 * Reads and validates the OPENID_ROLE_SYNC_* environment configuration.
 */
export function getOpenIdRoleSyncOptions(
  env: NodeJS.ProcessEnv = process.env,
): OpenIdRoleSyncOptions {
  const enabled = isEnabled(env.OPENID_ROLE_SYNC_ENABLED);
  const apiEnabled = isEnabled(env.OPENID_ROLE_SYNC_API_ENABLED);
  const rawSource = env.OPENID_ROLE_SYNC_SOURCE?.trim() || 'id';
  const claimSource = rawSource as OpenIdRoleSyncClaimSource;
  const claim = env.OPENID_ROLE_SYNC_CLAIM?.trim() || undefined;
  const rolePriority =
    env.OPENID_ROLE_SYNC_ROLE_PRIORITY?.split(',')
      .map((role) => role.trim())
      .filter(Boolean) ?? [];
  const fallbackRole = env.OPENID_ROLE_SYNC_FALLBACK_ROLE?.trim() || undefined;

  if (apiEnabled && !enabled) {
    throw new Error(
      '[openidRoleSync] OPENID_ROLE_SYNC_API_ENABLED requires OPENID_ROLE_SYNC_ENABLED=true',
    );
  }

  /**
   * Only validate role-sync-specific settings once the feature is enabled. A
   * disabled deployment must not fail OpenID login just because a stale or
   * mistyped OPENID_ROLE_SYNC_* value is left in the environment.
   */
  if (!enabled) {
    return { enabled, apiEnabled, claimSource, claim, rolePriority, fallbackRole };
  }

  if (!['access', 'id', 'userinfo'].includes(claimSource)) {
    throw new Error(
      `[openidRoleSync] OPENID_ROLE_SYNC_SOURCE must be one of: access, id, userinfo`,
    );
  }

  if (!claim) {
    throw new Error(
      '[openidRoleSync] OPENID_ROLE_SYNC_CLAIM is required when role sync is enabled',
    );
  }

  if (rolePriority.some((role) => role.toLowerCase() === SystemRoles.ADMIN.toLowerCase())) {
    throw new Error('[openidRoleSync] OPENID_ROLE_SYNC_ROLE_PRIORITY cannot include ADMIN');
  }

  if (fallbackRole?.toLowerCase() === SystemRoles.ADMIN.toLowerCase()) {
    throw new Error('[openidRoleSync] OPENID_ROLE_SYNC_FALLBACK_ROLE cannot be ADMIN');
  }

  return { enabled, apiEnabled, claimSource, claim, rolePriority, fallbackRole };
}

/**
 * Extracts the configured role claim from the configured OpenID source.
 * Callers provide token decoding and optional group-overage resolution.
 */
export async function getOpenIdRolesForOpenIdSync({
  options,
  accessToken,
  accessClaims,
  audience,
  idToken,
  claims,
  userinfo,
  decodeToken,
  resolveGroupOverage,
}: OpenIdRolesForOpenIdSyncInput): Promise<string | unknown[] | undefined> {
  let source: unknown;

  switch (options.claimSource) {
    case 'access':
      source = accessClaims ?? (accessToken ? decodeToken(accessToken) : undefined);
      break;
    case 'id':
      source = idToken ? decodeToken(idToken) : claims;
      break;
    case 'userinfo':
      source = userinfo;
      break;
  }

  if (
    options.claimSource === 'access' &&
    source &&
    !hasOpenIDRoleAudience(
      source,
      audience ? { OPENID_ROLE_TOKEN_AUDIENCE: audience } : process.env,
    )
  ) {
    logger.warn(
      '[openidRoleSync] Access token audience does not match the configured role audience; skipping role sync',
    );
    return;
  }

  if (!source || !options.claim) {
    return;
  }

  /**
   * Azure AD/Entra moves an oversized `groups` claim into `_claim_names`/`_claim_sources`
   * for both ID and access tokens, so overage resolution must cover both sources — not
   * just the ID token — or `access`-sourced syncs silently see no groups for those users.
   */
  const supportsGroupOverage =
    options.claim === 'groups' &&
    (options.claimSource === 'id' || options.claimSource === 'access');
  if (supportsGroupOverage) {
    const claimsData = source as {
      hasgroups?: unknown;
      _claim_names?: { groups?: string };
      _claim_sources?: Record<string, unknown>;
    };
    const groupSource = claimsData._claim_names?.groups;
    const hasGroupOverage = Boolean(
      claimsData.hasgroups || (groupSource && claimsData._claim_sources?.[groupSource]),
    );

    if (hasGroupOverage) {
      return (await resolveGroupOverage?.()) ?? undefined;
    }
  }

  const openIdRoleValues = get(source, options.claim);
  if (Array.isArray(openIdRoleValues) || typeof openIdRoleValues === 'string') {
    return openIdRoleValues;
  }
  /**
   * The source is available but carries no usable value for the configured claim
   * (absent, null, or a non-string/array type). Return an empty list rather than
   * `undefined` so callers still run selection and apply the configured fallback,
   * instead of leaving a stale elevated role in place.
   */
  return [];
}

/**
 * Gets the configured LibreChat roles that OpenID role sync is allowed to assign.
 * The names are read from config, checked against storage, and returned as canonical role names.
 */
export async function getLibreChatRolesForOpenIdSync(
  input: LibreChatRolesForOpenIdSyncInput,
): Promise<LibreChatRolesForOpenIdSync> {
  const roleNames = input.fallbackRole
    ? [...input.rolePriority, input.fallbackRole]
    : input.rolePriority;
  const uniqueRoleNames: string[] = [];
  const seenRoleKeys = new Set<string>();

  for (const roleName of roleNames) {
    const trimmed = roleName.trim();
    const key = trimmed.toLowerCase();

    if (!trimmed || seenRoleKeys.has(key)) {
      continue;
    }

    seenRoleKeys.add(key);
    uniqueRoleNames.push(trimmed);
  }

  const roles = (await input.getRolesByNames(uniqueRoleNames, 'name')) ?? [];
  const existingRoleNames = new Map(
    roles
      .filter((role): role is { name: string } => typeof role?.name === 'string')
      .map((role) => [role.name.trim().toLowerCase(), role.name.trim()]),
  );
  /**
   * System roles (e.g. USER) are provisioned globally at startup without a tenant
   * context, so a tenant-scoped lookup may not return them even though they exist.
   * Treat them as always-available canonical names so a documented system fallback
   * role does not fail validation for tenant users.
   */
  for (const systemRole of Object.values(SystemRoles)) {
    const key = systemRole.toLowerCase();
    if (!existingRoleNames.has(key)) {
      existingRoleNames.set(key, systemRole);
    }
  }
  const missingRoleNames = uniqueRoleNames.filter(
    (roleName) => !existingRoleNames.has(roleName.toLowerCase()),
  );

  if (missingRoleNames.length > 0) {
    throw new Error(
      `${input.logPrefix ?? '[openidRoleSync]'} OpenID role sync configured roles do not exist: ${missingRoleNames.join(', ')}`,
    );
  }

  return {
    rolePriority: input.rolePriority.map(
      (roleName) => existingRoleNames.get(roleName.trim().toLowerCase()) ?? roleName.trim(),
    ),
    fallbackRole: input.fallbackRole
      ? (existingRoleNames.get(input.fallbackRole.trim().toLowerCase()) ??
        input.fallbackRole.trim())
      : undefined,
  };
}

/**
 * Chooses the LibreChat role to assign from normalized OpenID token values and validated config.
 * Priority roles win first, then the current fallback role can be preserved, then fallback applies.
 */
export function selectOpenIdRole(
  input: OpenIdRoleSyncSelectionInput,
): OpenIdRoleSyncSelectionResult {
  const assignableRoles = input.fallbackRole
    ? [...input.rolePriority, input.fallbackRole]
    : input.rolePriority;
  const openIdRoleValues = Array.isArray(input.openIdRoleValues)
    ? input.openIdRoleValues
    : (input.openIdRoleValues?.split(/[\s,]+/) ?? []);
  const assignableRoleKeys = new Set(
    assignableRoles
      .map((role) => role.trim().toLowerCase())
      .filter((role) => role && role !== SystemRoles.ADMIN.toLowerCase()),
  );
  const openIdRoleKeys = new Set<string>();

  // Keep only OpenID roles that can map to configured LibreChat roles.
  for (const value of openIdRoleValues) {
    if (typeof value !== 'string') {
      continue;
    }

    const trimmed = value.trim();
    const key = trimmed.toLowerCase();

    if (
      !trimmed ||
      key === SystemRoles.ADMIN.toLowerCase() ||
      (assignableRoleKeys.size > 0 && !assignableRoleKeys.has(key))
    ) {
      continue;
    }

    openIdRoleKeys.add(key);
  }

  for (const role of input.rolePriority) {
    const trimmed = role.trim();

    if (
      trimmed &&
      trimmed.toLowerCase() !== SystemRoles.ADMIN.toLowerCase() &&
      openIdRoleKeys.has(trimmed.toLowerCase())
    ) {
      return { selectedRole: trimmed, reason: 'matched_priority' };
    }
  }

  if (
    input.currentRole &&
    input.fallbackRole &&
    input.currentRole.trim().toLowerCase() === input.fallbackRole.trim().toLowerCase() &&
    openIdRoleKeys.has(input.currentRole.trim().toLowerCase())
  ) {
    return { selectedRole: input.currentRole, reason: 'kept_current' };
  }

  if (input.fallbackRole) {
    const trimmed = input.fallbackRole.trim();

    if (trimmed && trimmed.toLowerCase() !== SystemRoles.ADMIN.toLowerCase()) {
      return { selectedRole: trimmed, reason: 'fallback' };
    }
  }

  return { reason: 'no_matching_role' };
}

/**
 * Records a `user.role_changed` entry when an IdP claim moved a user to a new
 * role (OpenID admin-role claim or role sync). No-op when the role is unchanged.
 * Fail-open, since it runs inside login and API authentication.
 */
export async function recordIdpRoleChange({
  recordAuditEntry,
  userId,
  previousRole,
  role,
  source,
  tenantId,
}: {
  recordAuditEntry?: RecordAuditEntry;
  userId: string;
  previousRole?: string | null;
  role?: string | null;
  source: 'openid_login' | 'remote_agent_oidc';
  tenantId?: string;
}): Promise<void> {
  if (!role || role === previousRole) {
    return;
  }
  const adminChange = role === SystemRoles.ADMIN || previousRole === SystemRoles.ADMIN;
  await recordSystemAuditEntry(
    recordAuditEntry,
    {
      action: 'user.role_changed',
      severity: adminChange ? 'critical' : 'warning',
      actor: { type: 'system', name: 'OpenID role sync' },
      target: { type: 'user', id: userId },
      metadata: { previousRole: previousRole ?? null, role, source },
      tenantId,
    },
    '[openidRoleSync]',
  );
}

/**
 * How many times a role write is attempted before it gives up. This bounds an optimistic
 * concurrency loop rather than tuning a deployment: it runs out only when other role writes
 * for the same user land between every read and write, so a configurable value could only make
 * that login fail sooner or keep contending longer, and it stays a constant.
 */
const ROLE_WRITE_ATTEMPTS = 3;

/** The part of a stored user the role write reads; callers keep their own user record type. */
type RoleRecord = { role?: string | null; roleToken?: string };

type IdpRoleWriteInput<T extends RoleRecord> = {
  userId: string;
  /** The fields to persist, `role` included. */
  update: Partial<T>;
  /** The stored role the caller read before deciding `update.role`. */
  observedRole?: string | null;
  updateUser: (
    userId: string,
    update: Partial<T>,
    expectedState: { role: string | null; roleToken?: string },
  ) => Promise<T | null>;
  findUser: (filter: { _id: string }, fields: string) => Promise<RoleRecord | null>;
  /** Reads roles by name in the active tenant context (`findRolesByNames`), as role sync
   * validated the configured roles, to read a role the write assigned back after it. */
  getRolesByNames: OpenIdRoleSyncRolesLookup;
  recordAuditEntry?: RecordAuditEntry;
  source: 'openid_login' | 'remote_agent_oidc';
  tenantId?: string;
};

type StoredRole = { _id?: unknown; name?: string | null };

/** The role named exactly `role` in the account's tenant `tenantId`, or without one in the
 * request's partition (where role sync validated the configured roles); `null` when none. */
async function findRole(
  role: string,
  tenantId: string | undefined,
  getRolesByNames: OpenIdRoleSyncRolesLookup,
): Promise<StoredRole | null> {
  const read = async () => (await getRolesByNames([role], 'name')) ?? [];
  const roles = tenantId ? await tenantStorage.run({ tenantId }, read) : await read();
  return roles.find((found) => found?.name === role) ?? null;
}

/** Whether writing `role` over `previousRole` moves the account into another custom role, which
 * a deletion can remove while the write is in flight. */
function assignsCustomRole(
  role: string | null | undefined,
  previousRole: string | null,
): role is string {
  return !!role && role !== previousRole && !systemRoles.has(role);
}

/** What reading back the custom role a write assigned found. `stood`: the change stayed in
 * place for a while (another write moved the account out first, or the undo failed), so it is
 * audited; `fellBack`: the previous role the undo put back was gone too, so the account moved on
 * to USER; `error`: the read that failed, so the role could not be confirmed. */
type RoleReadBack =
  | { kept: true }
  | { kept: false; stood: boolean; fellBack: boolean; error?: unknown };

type RoleReadBackDeps<T extends RoleRecord> = Pick<
  IdpRoleWriteInput<T>,
  'userId' | 'tenantId' | 'getRolesByNames' | 'updateUser'
>;

/** A role write this module made: the role it assigned and the `roleToken` it stamped, which a
 * later assignment of the same name replaces. */
type RoleAssignment = { role: string; token: string };

/**
 * The previous role an undo put back by name may no longer be `held`, the role the account had
 * before the write: deleted after its own deletion swept its members, or replaced by a role
 * created under its name since. It is read back, and unless it is still `held` the account moves
 * on to USER, which always exists, while the undo (`restored`) is still its last assignment.
 * Resolves to whether it moved; a read or write that fails keeps the restored role.
 */
async function leaveDeletedRole<T extends RoleRecord>(
  { role, token }: RoleAssignment,
  held: StoredRole | null,
  { userId, tenantId, getRolesByNames, updateUser }: RoleReadBackDeps<T>,
): Promise<boolean> {
  try {
    const current = await findRole(role, tenantId, getRolesByNames);
    if (current != null && held != null && String(current._id) === String(held._id)) {
      return false;
    }
    const moved = await updateUser(userId, { role: SystemRoles.USER } as Partial<T>, {
      role,
      roleToken: token,
    });
    return moved != null;
  } catch (error) {
    logger.error(
      `[openidRoleSync] user ${userId} may still hold the deleted role "${role}" its sync restored:`,
      getSafeErrorMetadata(error),
    );
    return false;
  }
}

/**
 * A role deletion whose last member read came before a write cannot see the account it moved
 * into the role, so the role is read back after the write. When it is gone, or cannot be read,
 * the previous role is put back while the write (`assigned`) is still the account's last
 * assignment.
 */
async function readBackRole<T extends RoleRecord>(
  assigned: RoleAssignment,
  previousRole: string | null,
  held: StoredRole | null,
  deps: RoleReadBackDeps<T>,
): Promise<RoleReadBack> {
  const { userId, tenantId, getRolesByNames, updateUser } = deps;
  const { role } = assigned;
  let error: unknown;
  try {
    if ((await findRole(role, tenantId, getRolesByNames)) != null) {
      return { kept: true };
    }
  } catch (readError) {
    error = readError;
  }
  try {
    const token = randomUUID();
    const undone = await updateUser(
      userId,
      { role: previousRole, roleToken: token } as Partial<T>,
      { role, roleToken: assigned.token },
    );
    const fellBack =
      undone != null &&
      previousRole != null &&
      !systemRoles.has(previousRole) &&
      (await leaveDeletedRole({ role: previousRole, token }, held, deps));
    return { kept: false, stood: undone == null, fellBack, error };
  } catch (undoError) {
    logger.error(
      `[openidRoleSync] user ${userId} may still hold the role "${role}" its sync assigned:`,
      getSafeErrorMetadata(undoError),
    );
    return { kept: false, stood: true, fellBack: false, error };
  }
}

/**
 * Persists an IdP-decided role and audits the transition that write performed. The write is
 * conditional on the stored role the caller read; when a concurrent write moved it first, the
 * stored role is read again and the write retried from it. Each audit entry therefore names the
 * role the write replaced, and overlapping logins that make the same change audit it once.
 * Resolves `null` when the user no longer exists.
 *
 * A write that moved the account into a custom role reads it back (`readBackRole`): when the
 * role was deleted meanwhile the change is taken back and this throws as role sync does for a
 * missing configured role. A change that stood for a while is audited either way, since the
 * deletion's sweep that moves an account out audits its own move. When the previous role it
 * puts back is gone too, the account moves on to USER and that move is audited.
 */
export async function writeIdpRoleChange<T extends RoleRecord>({
  userId,
  update,
  observedRole,
  updateUser,
  findUser,
  getRolesByNames,
  recordAuditEntry,
  source,
  tenantId,
}: IdpRoleWriteInput<T>): Promise<T | null> {
  let previousRole = observedRole ?? null;
  const role = update.role;
  for (let attempt = 0; attempt < ROLE_WRITE_ATTEMPTS; attempt++) {
    /** The custom role the account holds before a write into another, as stored, for an undo
     * to restore: that role, and never one created under its name meanwhile. */
    const held =
      assignsCustomRole(role, previousRole) && previousRole && !systemRoles.has(previousRole)
        ? await findRole(previousRole, tenantId, getRolesByNames)
        : null;
    /** A write that changes the role stamps a token, so its undo matches this write and no later
     * assignment of the same name. */
    const token = role !== previousRole ? randomUUID() : undefined;
    const user = await updateUser(userId, token ? { ...update, roleToken: token } : update, {
      role: previousRole,
    });
    if (user) {
      const check: RoleReadBack =
        token && assignsCustomRole(role, previousRole)
          ? await readBackRole({ role, token }, previousRole, held, {
              userId,
              tenantId,
              getRolesByNames,
              updateUser,
            })
          : { kept: true };
      if (check.kept || check.stood) {
        await recordIdpRoleChange({
          recordAuditEntry,
          userId,
          previousRole,
          role,
          source,
          tenantId,
        });
      }
      if (!check.kept) {
        if (check.fellBack) {
          await recordIdpRoleChange({
            recordAuditEntry,
            userId,
            previousRole,
            role: SystemRoles.USER,
            source,
            tenantId,
          });
        }
        throw (
          check.error ??
          new Error(`[openidRoleSync] OpenID role sync configured roles do not exist: ${role}`)
        );
      }
      return user;
    }
    const current = await findUser({ _id: userId }, 'role');
    if (!current) {
      return null;
    }
    previousRole = current.role ?? null;
  }
  throw new Error(
    `[openidRoleSync] The stored role of user ${userId} kept changing during the role write`,
  );
}
