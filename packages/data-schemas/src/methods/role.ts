import {
  CacheKeys,
  Permissions,
  PrincipalType,
  SystemRoles,
  isShareScopeType,
  roleDefaults,
  permissionsSchema,
  DEFAULT_ROLE_RENAME_LEASE_TTL_MS,
  removeNullishValues,
} from 'librechat-data-provider';
import type { AnyBulkWriteOperation, QueryFilter, Model } from 'mongoose';
import type { CacheStore, IRole, IUser, RoleRenameJournal } from '~/types';
import { scopedCacheKey, getTenantId, runAsSystem, SYSTEM_TENANT_ID } from '~/config/tenantContext';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createSeedIndexGate, isDuplicateKeyError } from '~/utils/seed';
import { BASE_CONFIG_PRINCIPAL_ID } from '~/admin/capabilities';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { evictAuthUserDocsForUsers } from '~/utils/eviction';
import { createSystemGrantMethods } from './systemGrant';
import { createAclEntryMethods } from './aclEntry';
import { isConfigMoveRefused } from '~/app/store';
import { createConfigMethods } from './config';
import { escapeRegExp } from '~/utils/string';
import { settleWrites } from '~/utils/writes';
import logger from '~/config/winston';

const systemRoleValues = new Set<string>(Object.values(SystemRoles));

/** Case-insensitive check — the legacy roles route uppercases params. */
function isSystemRoleName(name: string): boolean {
  return systemRoleValues.has(name.toUpperCase());
}

/**
 * Why `deleteRoleByName` failed after it may have moved members to USER:
 * - `reassignment_failed`: not every member could be moved; the role was not deleted.
 * - `deleted_elsewhere`: the targeted role vanished while (or after) its members were moved.
 * - `delete_failed`: every member was moved, then the role delete rejected; it may still have
 *   committed (its acknowledgement lost), which only a fresh read can tell.
 * - `late_reassignment_failed`: the role was deleted, then not every account assigned to it
 *   while it was deleted could be moved; such an account may still hold the role's name.
 */
export type RoleDeletionFailure =
  | 'reassignment_failed'
  | 'deleted_elsewhere'
  | 'delete_failed'
  | 'late_reassignment_failed';

/** A role deletion that failed part way. Carries the accounts it already moved to USER, which
 * stay moved and must still be audited, whatever happened to the role. */
export class RoleDeletionError extends Error {
  readonly reason: RoleDeletionFailure;
  readonly reassignedUserIds: string[];
  /** The failure that stopped the deletion, if any. */
  readonly cause: unknown;
  constructor(reason: RoleDeletionFailure, reassignedUserIds: string[], cause?: unknown) {
    super(`Role deletion failed: ${reason}`);
    this.name = 'RoleDeletionError';
    this.reason = reason;
    this.reassignedUserIds = reassignedUserIds;
    this.cause = cause;
  }
}

export class RoleConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoleConflictError';
  }
}

/** A committed role deletion: the deleted role and the accounts it moved to USER. */
export interface RoleDeletion {
  role: IRole;
  /** The members whose role this deletion changed, read from the write rather than before it. */
  reassignedUserIds: string[];
}

/**
 * Bounds the passes that pick up members assigned to the role while it is being deleted. Not a
 * deployment setting: a pass only repeats when an administrator assigns the role mid-delete, and
 * running out refuses the delete (the admin retries) rather than changing what any user can do.
 */
const MAX_REASSIGN_PASSES = 5;

/** How many members of a role deletion one write reassigns; bounds one `$in` list, not behavior. */
const REASSIGN_BATCH_SIZE = 1000;

/**
 * The off-schema array a role deletion's write adds its nonce to on the accounts it changed,
 * briefly. An array, so an overlapping deletion that moves an account again adds its own nonce
 * instead of erasing the earlier one before that deletion reads it back.
 */
const REASSIGN_NONCE_PATH = '_roleReassignment';

export interface RoleDeps {
  /** Returns a cache store for the given key. Injected from getLogStores. */
  getCache?: (key: string) => CacheStore | undefined;
  invalidateRecoveredRole?: (tenantId?: string) => Promise<void>;
}

export function createRoleMethods(
  mongoose: typeof import('mongoose'),
  deps: RoleDeps = {},
): {
  listRoles: (options?: {
    limit?: number;
    offset?: number;
  }) => Promise<Pick<IRole, '_id' | 'name' | 'description'>[]>;
  countRoles: () => Promise<number>;
  initializeRoles: () => Promise<void>;
  getRoleByName: (roleName: string, fieldsToSelect?: string | string[] | null) => Promise<IRole>;
  getPartitionRole: (roleName: string) => Promise<IRole | null>;
  getRoleForDeletion: (roleName: string) => Promise<IRole | null>;
  findRolesByNames: (
    roleNames: string[],
    fieldsToSelect?: string | string[] | null,
  ) => Promise<IRole[]>;
  updateRoleByName: (
    roleName: string,
    updates: Partial<IRole>,
    options?: { id?: string; renameToken?: string },
  ) => Promise<IRole>;
  setRolePermissions: (
    roleName: string,
    permissionType: string,
    flags: Record<string, boolean>,
    options?: {
      id?: string;
      seed?: Record<string, boolean>;
      expected?: Record<string, boolean | null>;
    },
  ) => Promise<IRole | null>;
  markRoleMigration: (
    roleName: string,
    migration: string,
    options?: { id?: string; expected?: Record<string, Record<string, boolean>> },
  ) => Promise<boolean>;
  updateAccessPermissions: (
    roleName: string,
    permissionsUpdate: Record<string, Record<string, boolean>>,
    roleData?: IRole,
  ) => Promise<void>;
  createRoleByName: (roleData: Partial<IRole>) => Promise<IRole>;
  deleteRoleByName: (
    roleName: string,
    options?: { id?: string; prepared?: boolean },
  ) => Promise<RoleDeletion | null>;
  updateUsersByRole: (oldRole: string, newRole: string) => Promise<void>;
  reserveRoleRename: (
    from: string,
    to: string,
    id?: string,
    ttlMs?: number,
  ) => Promise<string | null>;
  prepareRoleMembers: (token: string) => Promise<void>;
  prepareRoleRename: (token: string) => Promise<RoleRenameJournal>;
  confirmRoleProfile: (token: string) => Promise<void>;
  settleRoleRename: (
    token: string,
    confirmed?: boolean,
    ttlMs?: number,
  ) => Promise<void | 'cache-eviction-pending'>;
  findUserIdsByRole: (roleName: string) => Promise<string[]>;
  updateUsersRoleByIds: (
    userIds: string[],
    newRole: string,
    options?: { fromRole?: string },
  ) => Promise<void>;
  listUsersByRole: (
    roleName: string,
    options?: { limit?: number; offset?: number },
  ) => Promise<IUser[]>;
  countUsersByRole: (roleName: string) => Promise<number>;
} {
  const { ensureSeedIndexes: ensureRoleSeedIndexes, ensureIndexes: ensureRoleIndexes } =
    createSeedIndexGate({
      model: () => mongoose.models.Role,
      uniqueKeys: { name: 1, tenantId: 1 },
      duplicateKey: (doc) => [doc.name ?? null, doc.tenantId ?? null],
      describeGroup: (doc) => `role "${String(doc.name ?? '')}"`,
      hasExistingDefaults: async () => {
        const Role = mongoose.models.Role;
        const partition = tenantPartitionFilter('initializeRoles');
        const found = await Role.find(
          { name: { $in: [SystemRoles.ADMIN, SystemRoles.USER] }, ...partition },
          { name: 1 },
        )
          .read('primary')
          .lean<{ name: string }[]>();
        const names = new Set(found.map((doc) => doc.name));
        return names.has(SystemRoles.ADMIN) && names.has(SystemRoles.USER);
      },
    });

  /** The index uses one key per partition and name, including legacy platform partitions. */
  function reservationKey(name: string): string {
    const tenant = getTenantId();
    return JSON.stringify([tenant && tenant !== SYSTEM_TENANT_ID ? tenant : null, name]);
  }

  /**
   * The users holding `roleName` in the caller's tenant partition (`tenantPartitionFilter`): the
   * active tenant's, or outside a tenant only platform-level ones. Role names are reused across
   * tenants (the role index is unique on name plus `tenantId`), and outside a tenant the tenant
   * plugin scopes nothing, so a filter on the name alone would reach the members of each
   * tenant's own role of that name; the role reads and writes by name below keep to the same
   * partition for the same reason.
   */
  function roleMembersFilter(roleName: string, operation: string): QueryFilter<IUser> {
    return { role: roleName, ...tenantPartitionFilter(operation) };
  }

  /**
   * The role named `roleName` in the caller's tenant partition, or with `id` exactly that role
   * document (which a caller read in its own partition) as long as it still has the name.
   */
  function roleDocumentFilter(
    roleName: string,
    operation: string,
    id?: string,
  ): QueryFilter<IRole> {
    return id
      ? { name: roleName, _id: id }
      : { name: roleName, ...tenantPartitionFilter(operation) };
  }

  /**
   * Initialize platform default roles, never tenant copies, regardless of caller context.
   * Ensures the unique `{ name, tenantId }` index is built before writing, creates missing
   * default roles (ADMIN, USER) idempotently, and backfills only missing fields on existing
   * roles so admin edits are never overwritten.
   */
  async function initializeRoles(): Promise<void> {
    return runAsSystem(async () => {
      await ensureRoleSeedIndexes();
      const Role = mongoose.models.Role;

      await Promise.all(
        [SystemRoles.ADMIN, SystemRoles.USER].map(async (roleName) => {
          // Strict mode hides off-schema SHARED_GLOBAL and won't $unset it on save; migrate it via the raw driver.
          const filter = { name: roleName, ...tenantPartitionFilter('initializeRoles') };
          // eslint-disable-next-line no-restricted-syntax -- Platform-only filter; raw read exposes the off-schema field.
          const legacyDoc = await Role.collection.findOne(filter);
          if (legacyDoc?.permissions) {
            const set: Record<string, unknown> = {};
            const unset: Record<string, ''> = {};
            for (const permType of ['PROMPTS', 'AGENTS']) {
              const block = legacyDoc.permissions[permType];
              if (block && 'SHARED_GLOBAL' in block) {
                if (!('SHARE' in block)) {
                  set[`permissions.${permType}.SHARE`] = block.SHARED_GLOBAL;
                }
                unset[`permissions.${permType}.SHARED_GLOBAL`] = '';
              }
            }
            if (Object.keys(unset).length) {
              const update: Record<string, unknown> = { $unset: unset };
              if (Object.keys(set).length) {
                update.$set = set;
              }
              // eslint-disable-next-line no-restricted-syntax -- Platform-only filter; raw $unset drops the off-schema field.
              await Role.collection.updateOne({ ...filter, _id: legacyDoc._id }, update);
            }
          }

          let role = await Role.findOne(filter).read('primary').lean<IRole>();
          const defaultPerms = roleDefaults[roleName].permissions;

          if (!role) {
            try {
              await new Role({ ...roleDefaults[roleName], description: '' }).save();
              return;
            } catch (error) {
              if (!isDuplicateKeyError(error)) {
                throw error;
              }
              role = await Role.findOne(filter).read('primary').lean<IRole>();
              if (!role) {
                throw error;
              }
            }
          }

          const ops: AnyBulkWriteOperation[] = [];
          if (role.description == null) {
            ops.push({
              updateOne: {
                filter: { _id: role._id, description: null },
                update: { $set: { description: '' } },
              },
            });
          }

          if (role.permissions === null) {
            await Role.updateOne(
              { _id: role._id, permissions: { $eq: null, $exists: true } },
              { $set: { permissions: {} } },
            );
          }

          const permissions = (role.permissions ?? {}) as Record<
            string,
            Record<string, unknown> | null | undefined
          >;
          for (const permType of Object.keys(defaultPerms)) {
            const defaultBlock = defaultPerms[permType as keyof typeof defaultPerms] as Record<
              string,
              unknown
            >;
            const existingBlock = permissions[permType];
            if (existingBlock == null) {
              ops.push({
                updateOne: {
                  filter: { _id: role._id, [`permissions.${permType}`]: null },
                  update: { $set: { [`permissions.${permType}`]: defaultBlock } },
                },
              });
              continue;
            }
            const shareInherited =
              isShareScopeType(permType) &&
              existingBlock[Permissions.SHARE_GROUPS] == null &&
              existingBlock[Permissions.SHARE] != null;
            if (shareInherited) {
              const path = `permissions.${permType}.${Permissions.SHARE_GROUPS}`;
              ops.push({
                updateOne: {
                  filter: { _id: role._id, [path]: null },
                  update: { $set: { [path]: existingBlock[Permissions.SHARE] } },
                },
              });
            }
            for (const field of Object.keys(defaultBlock)) {
              if (shareInherited && field === Permissions.SHARE_GROUPS) {
                continue;
              }
              if (existingBlock[field] == null) {
                const path = `permissions.${permType}.${field}`;
                ops.push({
                  updateOne: {
                    filter: { _id: role._id, [path]: null },
                    update: { $set: { [path]: defaultBlock[field] } },
                  },
                });
              }
            }
          }

          if (ops.length > 0) {
            await tenantSafeBulkWrite(Role, ops, { ordered: false });
          }
        }),
      );
    });
  }

  /**
   * List the roles of the caller's tenant partition (`tenantPartitionFilter`), the ones a role
   * name addresses. Returns only name and description (projected).
   */
  async function listRoles(options?: {
    limit?: number;
    offset?: number;
  }): Promise<Pick<IRole, '_id' | 'name' | 'description'>[]> {
    const Role = mongoose.models.Role as Model<IRole>;
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    return await Role.find(tenantPartitionFilter('listRoles'))
      .select('name description')
      .sort({ name: 1 })
      .skip(offset)
      .limit(limit)
      .lean();
  }

  /** Counts the roles {@link listRoles} lists. */
  async function countRoles(): Promise<number> {
    const Role = mongoose.models.Role;
    return await Role.countDocuments(tenantPartitionFilter('countRoles'));
  }

  /**
   * Retrieve the role named `roleName` in the caller's tenant partition (`tenantPartitionFilter`)
   * as a plain object: the active tenant's, or outside a tenant (and under the system context)
   * the platform-level one, never a tenant's role of the same name, which the tenant plugin
   * would not filter out there. The cache key carries the same partition (`scopedCacheKey`).
   * If the role doesn't exist there and the name is a system defined role, it is created there.
   * Only a whole role is ever cached, since every caller shares that entry: with `fieldsToSelect`
   * the cache is neither read nor filled.
   */
  async function getRoleByName(
    roleName: string,
    fieldsToSelect: string | string[] | null = null,
  ): Promise<IRole> {
    const store = deps.getCache?.(CacheKeys.ROLES);
    const cache = store?.snapshot ? await store.snapshot() : store;
    const whole = !fieldsToSelect;
    try {
      if (cache && whole) {
        const cachedRole = await cache.get(scopedCacheKey(roleName));
        if (cachedRole) {
          return cachedRole as IRole;
        }
      }
      const Role = mongoose.models.Role;
      let query = Role.findOne(roleDocumentFilter(roleName, 'getRoleByName'));
      if (cache?.primaryReads) {
        query = query.read('primary');
      }
      if (fieldsToSelect) {
        query = query.select(fieldsToSelect);
      }
      const role = await query.lean().exec();

      if (!role && systemRoleValues.has(roleName)) {
        await ensureRoleIndexes();
        let duplicate: unknown;
        try {
          const newRole = await new Role(
            roleDefaults[roleName as keyof typeof roleDefaults],
          ).save();
          if (cache) {
            await cache.set(scopedCacheKey(roleName), newRole.toObject());
          }
          if (whole) return newRole.toObject() as IRole;
        } catch (createError) {
          if (!isDuplicateKeyError(createError)) throw createError;
          duplicate = createError;
        }
        let retryQuery = Role.findOne(roleDocumentFilter(roleName, 'getRoleByName')).read(
          'primary',
        );
        if (fieldsToSelect) retryQuery = retryQuery.select(fieldsToSelect);
        const existing = await retryQuery.lean().exec();
        if (!existing) throw duplicate ?? new Error('Created role no longer exists');
        if (cache && whole) await cache.set(scopedCacheKey(roleName), existing);
        return existing as unknown as IRole;
      }
      if (cache && whole) {
        await cache.set(scopedCacheKey(roleName), role);
      }
      return role as unknown as IRole;
    } catch (error) {
      throw new Error(`Failed to retrieve or create role: ${(error as Error).message}`);
    }
  }

  /**
   * The role named exactly `roleName` in the caller's tenant partition (`tenantPartitionFilter`),
   * as the admin roles API addresses it: never a tenant's role of the same name outside that
   * tenant. A system role with no document there is created there, as {@link getRoleByName}
   * creates it. Reads no cache, so an admin read never returns another partition's cached role,
   * and reads the primary, so a read after a write returns what the write committed.
   */
  async function getPartitionRole(roleName: string): Promise<IRole | null> {
    const Role = mongoose.models.Role as Model<IRole>;
    const read = () =>
      Role.findOne(roleDocumentFilter(roleName, 'getPartitionRole'))
        .read('primary')
        .select('-__v')
        .lean<IRole>()
        .exec();
    const role = await read();
    if (role || !systemRoleValues.has(roleName)) {
      return role;
    }
    await ensureRoleIndexes();
    try {
      const created = await new Role(roleDefaults[roleName as keyof typeof roleDefaults]).save();
      return created.toObject() as IRole;
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        return read();
      }
      throw error;
    }
  }

  /**
   * Find roles by name without using or populating the shared role-name cache.
   * Use this for tenant-scoped authorization lookups where the active ALS tenant context must control the query.
   *
   * When a non-system tenant context is active, the tenant-isolation plugin scopes the
   * query to that tenant. When no tenant context is active (base/global users), the lookup
   * runs under an explicit system context — so strict-mode isolation does not reject the
   * context-less query — while an explicit base-role filter (`tenantId` unset) ensures a
   * base user cannot match, and be assigned, a role that only exists within some tenant.
   */
  async function findRolesByNames(
    roleNames: string[],
    fieldsToSelect: string | string[] | null = null,
  ): Promise<IRole[]> {
    try {
      const uniqueRoleNames = [
        ...new Set(roleNames.map((roleName) => roleName.trim()).filter(Boolean)),
      ];
      if (uniqueRoleNames.length === 0) {
        return [] as IRole[];
      }

      const Role = mongoose.models.Role;
      const nameFilter = {
        $or: uniqueRoleNames.map((roleName) => ({
          name: new RegExp(`^${escapeRegExp(roleName)}$`, 'i'),
        })),
      };

      const runQuery = (filter: Record<string, unknown>) => {
        let query = Role.find(filter);
        if (fieldsToSelect) {
          query = query.select(fieldsToSelect);
        }
        return query.lean<IRole[]>().exec();
      };

      const tenantId = getTenantId();
      if (tenantId && tenantId !== SYSTEM_TENANT_ID) {
        return await runQuery(nameFilter);
      }

      return await runAsSystem(() =>
        runQuery({ ...nameFilter, tenantId: { $in: [null, undefined] } }),
      );
    } catch (error) {
      throw new Error(`Failed to retrieve roles: ${(error as Error).message}`);
    }
  }

  /**
   * Update the values of the role named `roleName` in the caller's tenant partition, as
   * {@link getRoleByName} reads it. With `options.id`, only the role document with that `_id`
   * changes (`null` when it no longer has the name), so a caller that read one role writes that
   * role and never another tenant's role of the same name.
   */
  async function updateRoleByName(
    roleName: string,
    updates: Partial<IRole>,
    options?: { id?: string; renameToken?: string },
  ): Promise<IRole> {
    const cache = deps.getCache?.(CacheKeys.ROLES);
    try {
      const Role = mongoose.models.Role;
      const filter = roleDocumentFilter(roleName, 'updateRoleByName', options?.id);
      let values: Record<string, unknown> = { ...updates };
      if (options?.renameToken) {
        filter['rename.token'] = options.renameToken;
        filter['rename.owner'] = null;
        values['rename.pending'] = true;
        if (updates.description !== undefined) {
          values['rename.updatedDescription'] = updates.description;
        }
      } else if (updates.name && updates.name !== roleName) {
        filter.rename = null;
        values = { ...updates, names: [reservationKey(updates.name)] };
      }
      const role = await Role.findOneAndUpdate(
        filter,
        { $set: values },
        { returnDocument: 'after' },
      )
        .select('-__v')
        .lean()
        .exec();
      if (cache) {
        try {
          if (updates.name && updates.name !== roleName) {
            await Promise.all([
              cache.set(scopedCacheKey(roleName), null),
              cache.set(scopedCacheKey(updates.name), role),
            ]);
          } else {
            await cache.set(scopedCacheKey(roleName), role);
          }
        } catch (error) {
          if (!options?.renameToken || !role) {
            throw error;
          }
          // The rename journal has already committed. Let its caller finish
          // moving dependents and attempt invalidation again during settlement.
          logger.warn('[Role Cache] Invalidation failed after committing a pending role rename');
        }
      }
      return role as unknown as IRole;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 11000) {
        const targetName = updates.name ?? roleName;
        throw new RoleConflictError(`Role "${targetName}" already exists`);
      }
      const updateError = new Error(
        `Failed to update role: ${(error as Error).message}`,
      ) as Error & {
        cause?: unknown;
      };
      updateError.cause = error;
      throw updateError;
    }
  }

  /**
   * Sets the given flags of one permission type on the role named `roleName`, as
   * {@link updateRoleByName} matches it, each flag by its own path: a concurrent write to another
   * permission type or flag of the same role is kept. `options.seed` (a type's legacy flags) is
   * written as the type's permissions only while the role has none for it, before the flags, so
   * concurrent seeds never undo each other's flags. Invalidates the cached role. Returns the
   * updated role, or `null` when no role matches.
   */
  async function setRolePermissions(
    roleName: string,
    permissionType: string,
    flags: Record<string, boolean>,
    options?: {
      id?: string;
      seed?: Record<string, boolean>;
      expected?: Record<string, boolean | null>;
    },
  ): Promise<IRole | null> {
    const set: Record<string, boolean> = {};
    for (const [flag, value] of Object.entries(flags)) {
      set[`permissions.${permissionType}.${flag}`] = value;
    }
    const Role = mongoose.models.Role;
    const filter: QueryFilter<IRole> = {
      ...roleDocumentFilter(roleName, 'setRolePermissions', options?.id),
    };
    /**
     * Writes only while these `<type>.<flag>` paths still hold what the caller read (`null`:
     * absent), wherever the role stores the type: under `permissions`, or at the legacy top level.
     */
    const guards = Object.entries(options?.expected ?? {}).map(([field, value]) => {
      const type = field.split('.')[0];
      const held = value === null ? { $exists: false } : value;
      return {
        $or: [
          { [`permissions.${type}`]: { $exists: true }, [`permissions.${field}`]: held },
          { [`permissions.${type}`]: { $exists: false }, [field]: held },
        ],
      };
    });
    if (guards.length) {
      filter.$and = guards;
    }
    const path = `permissions.${permissionType}`;
    if (options?.seed) {
      await Role.updateOne(
        { ...filter, [path]: { $exists: false } },
        { $set: { [path]: options.seed } },
      );
    }
    const query = Object.keys(set).length
      ? Role.findOneAndUpdate(filter, { $set: set }, { returnDocument: 'after' })
      : Role.findOne(filter);
    const role = await query.select('-__v').lean<IRole>().exec();
    const cache = deps.getCache?.(CacheKeys.ROLES);
    if (cache) {
      /** Invalidate rather than publish: a slower concurrent write would cache a stale role. */
      await cache.set(scopedCacheKey(roleName), null);
    }
    return role;
  }

  /**
   * Records on the role named `roleName`, as {@link updateRoleByName} matches it, that the
   * one-time `migration` has been applied, so later starts skip it. With `options.expected`, the
   * marker is recorded only while the stored flags hold those values: a correction whose write
   * did not land stays unmarked and runs again on the next start. Invalidates the cached role.
   * Returns whether a role matched, that is whether the role now carries the marker.
   */
  async function markRoleMigration(
    roleName: string,
    migration: string,
    options?: { id?: string; expected?: Record<string, Record<string, boolean>> },
  ): Promise<boolean> {
    const filter: Record<string, unknown> = {
      ...roleDocumentFilter(roleName, 'markRoleMigration', options?.id),
    };
    for (const [permissionType, flags] of Object.entries(options?.expected ?? {})) {
      for (const [flag, value] of Object.entries(flags)) {
        filter[`permissions.${permissionType}.${flag}`] = value;
      }
    }
    const Role = mongoose.models.Role;
    const result = await Role.updateOne(filter, { $addToSet: { migrations: migration } });
    const cache = deps.getCache?.(CacheKeys.ROLES);
    if (cache) {
      await cache.set(scopedCacheKey(roleName), null);
    }
    return result.matchedCount > 0;
  }

  /**
   * Updates access permissions for a specific role and multiple permission types.
   */
  async function updateAccessPermissions(
    roleName: string,
    permissionsUpdate: Record<string, Record<string, boolean>>,
    roleData?: IRole,
  ): Promise<void> {
    const updates: Record<string, Record<string, boolean>> = {};
    for (const [permissionType, permissions] of Object.entries(permissionsUpdate)) {
      if (
        permissionsSchema.shape &&
        permissionsSchema.shape[permissionType as keyof typeof permissionsSchema.shape]
      ) {
        updates[permissionType] = removeNullishValues(permissions) as Record<string, boolean>;
      }
    }
    if (!Object.keys(updates).length) {
      return;
    }

    try {
      const role = roleData ?? (await getRoleByName(roleName));
      if (!role) {
        return;
      }
      /** The role read is the one written, whichever tenant partition it was read in. */
      const id = role._id != null ? String(role._id) : undefined;
      const target = roleDocumentFilter(roleName, 'updateAccessPermissions', id);

      const currentPermissions =
        ((role as unknown as Record<string, unknown>).permissions as Record<
          string,
          Record<string, boolean>
        >) || {};
      const updatedPermissions: Record<string, Record<string, boolean>> = { ...currentPermissions };
      let hasChanges = false;

      const unsetFields: Record<string, number> = {};
      const permissionTypes = Object.keys(permissionsSchema.shape || {});
      for (const permType of permissionTypes) {
        if (
          (role as unknown as Record<string, unknown>)[permType] &&
          typeof (role as unknown as Record<string, unknown>)[permType] === 'object'
        ) {
          logger.info(
            `Migrating '${roleName}' role from old schema: found '${permType}' at top level`,
          );

          updatedPermissions[permType] = {
            ...updatedPermissions[permType],
            ...((role as unknown as Record<string, unknown>)[permType] as Record<string, boolean>),
          };

          unsetFields[permType] = 1;
          hasChanges = true;
        }
      }

      // Migrate legacy SHARED_GLOBAL → SHARE for PROMPTS and AGENTS.
      // SHARED_GLOBAL was removed in favour of SHARE in PR #11283. If the DB still has
      // SHARED_GLOBAL but not SHARE, inherit the value so sharing intent is preserved.
      const legacySharedGlobalTypes = ['PROMPTS', 'AGENTS'];
      for (const legacyPermType of legacySharedGlobalTypes) {
        const existingTypePerms = currentPermissions[legacyPermType];
        if (
          existingTypePerms &&
          'SHARED_GLOBAL' in existingTypePerms &&
          !('SHARE' in existingTypePerms) &&
          updates[legacyPermType] &&
          // Don't override an explicit SHARE value the caller already provided
          !('SHARE' in updates[legacyPermType])
        ) {
          const inheritedValue = existingTypePerms['SHARED_GLOBAL'];
          updates[legacyPermType]['SHARE'] = inheritedValue;
          logger.info(
            `Migrating '${roleName}' role ${legacyPermType}.SHARED_GLOBAL=${inheritedValue} → SHARE`,
          );
        }
      }

      for (const [permissionType, permissions] of Object.entries(updates)) {
        /** Start from the migrated block, so a type moved up from the legacy top level keeps its flags. */
        const currentTypePermissions = updatedPermissions[permissionType] || {};
        updatedPermissions[permissionType] = { ...currentTypePermissions };

        for (const [permission, value] of Object.entries(permissions)) {
          if (currentTypePermissions[permission] !== value) {
            updatedPermissions[permissionType][permission] = value;
            hasChanges = true;
            logger.info(
              `Updating '${roleName}' role permission '${permissionType}' '${permission}' from ${currentTypePermissions[permission]} to: ${value}`,
            );
          }
        }
      }

      // Clean up orphaned SHARED_GLOBAL fields left in DB after the schema rename.
      // Since we $set the full permissions object, deleting from updatedPermissions
      // is sufficient to remove the field from MongoDB.
      for (const legacyPermType of legacySharedGlobalTypes) {
        const existingTypePerms = currentPermissions[legacyPermType];
        if (existingTypePerms && 'SHARED_GLOBAL' in existingTypePerms) {
          if (!updates[legacyPermType]) {
            // permType wasn't in the update payload so the migration block above didn't run.
            // Create a writable copy and handle the SHARED_GLOBAL → SHARE inheritance here
            // to avoid removing SHARED_GLOBAL without writing SHARE (data loss).
            updatedPermissions[legacyPermType] = { ...existingTypePerms };
            if (!('SHARE' in existingTypePerms)) {
              updatedPermissions[legacyPermType]['SHARE'] = existingTypePerms['SHARED_GLOBAL'];
              logger.info(
                `Migrating '${roleName}' role ${legacyPermType}.SHARED_GLOBAL=${existingTypePerms['SHARED_GLOBAL']} → SHARE`,
              );
            }
          }
          delete updatedPermissions[legacyPermType]['SHARED_GLOBAL'];
          hasChanges = true;
          logger.info(
            `Removed legacy SHARED_GLOBAL field from '${roleName}' role ${legacyPermType} permissions`,
          );
        }
      }

      if (hasChanges) {
        const Role = mongoose.models.Role;
        const updateObj = { permissions: updatedPermissions };

        if (Object.keys(unsetFields).length > 0) {
          logger.info(
            `Unsetting old schema fields for '${roleName}' role: ${Object.keys(unsetFields).join(', ')}`,
          );

          try {
            await Role.updateOne(target, {
              $set: updateObj,
              $unset: unsetFields,
            });

            const cache = deps.getCache?.(CacheKeys.ROLES);
            const updatedRole = await Role.findOne(target).select('-__v').lean().exec();
            if (cache) {
              await cache.set(scopedCacheKey(roleName), updatedRole);
            }

            logger.info(`Updated role '${roleName}' and removed old schema fields`);
          } catch (updateError) {
            logger.error(`Error during role migration update: ${(updateError as Error).message}`);
            throw updateError;
          }
        } else {
          await updateRoleByName(roleName, updateObj as unknown as Partial<IRole>, { id });
        }

        logger.info(`Updated '${roleName}' role permissions`);
      } else {
        logger.info(`No changes needed for '${roleName}' role permissions`);
      }
    } catch (error) {
      logger.error(`Failed to update ${roleName} role permissions:`, error);
    }
  }

  /**
   * Rejects names that match system roles, and a name the caller's tenant partition already holds
   * (`tenantPartitionFilter`); another tenant's role of that name is a different role.
   */
  async function createRoleByName(roleData: Partial<IRole>): Promise<IRole> {
    const { name } = roleData;
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('Role name is required');
    }
    const trimmed = name.trim();
    if (isSystemRoleName(trimmed)) {
      throw new RoleConflictError(`Cannot create role with reserved system name: ${name}`);
    }
    const Role = mongoose.models.Role;
    await ensureRoleIndexes();
    await recoverRoleRename(trimmed);
    const existing = await Role.findOne({
      $and: [
        tenantPartitionFilter('createRoleByName'),
        { $or: [{ name: trimmed }, { names: reservationKey(trimmed) }] },
      ],
    }).lean();
    if (existing) {
      throw new RoleConflictError(`Role "${trimmed}" already exists`);
    }
    let role;
    try {
      role = await new Role({
        ...roleData,
        name: trimmed,
        names: [reservationKey(trimmed)],
      }).save();
    } catch (err) {
      /**
       * The compound unique index `{ name: 1, tenantId: 1 }` on the role schema
       * (roleSchema.index in schema/role.ts) triggers error 11000 when a concurrent
       * request races past the findOne check above. This catch converts it into
       * the same user-facing message as the application-level duplicate check.
       */
      if (err && typeof err === 'object' && 'code' in err && err.code === 11000) {
        throw new RoleConflictError(`Role "${trimmed}" already exists`);
      }
      throw err;
    }
    const created = role.toObject() as IRole;
    delete created.names;
    try {
      const cache = deps.getCache?.(CacheKeys.ROLES);
      if (cache) {
        await cache.set(scopedCacheKey(role.name), created);
      }
    } catch (cacheError) {
      logger.error(`[createRoleByName] cache set failed for "${role.name}":`, cacheError);
    }
    return created;
  }

  /**
   * Moves the members of `roleName` in the caller's partition to USER and returns the ids of
   * exactly the accounts it changed. Each batch is one write, conditional on the account still
   * holding the role, that also tags every account it changes with a nonce of its own: when it
   * changed every account it read, those are the ones it moved; when some left in between, the
   * accounts carrying the nonce are, whatever else writes to them afterwards. The tag is then
   * removed. The next pass picks up a member who joined after the read. Throws
   * `RoleDeletionError` with the accounts already moved when a write fails, members are still
   * joining after every pass, or the role is no longer the targeted one, so the role is never
   * deleted under a remaining member.
   */
  async function reassignMembersToUser(
    roleName: string,
    isStillTargeted: () => Promise<boolean>,
  ): Promise<string[]> {
    const User = mongoose.models.User as Model<IUser>;
    const members = roleMembersFilter(roleName, 'deleteRoleByName');
    /** A Set: an account re-added to the role between passes is moved again, reported once. */
    const reassigned = new Set<string>();
    /** Every id a write targeted: a write that rejects may still have changed some of them. */
    const written: string[] = [];
    let reason: RoleDeletionFailure = 'reassignment_failed';
    try {
      for (let pass = 0; ; pass++) {
        const assignments = (await User.find(members).select({ _id: 1, roleToken: 1 }).lean()).map(
          (user) => ({
            _id: user._id.toString(),
            roleToken: user.roleToken ?? null,
          }),
        );
        if (assignments.length === 0) {
          return [...reassigned];
        }
        if (pass === MAX_REASSIGN_PASSES) {
          throw new Error(`members still joining "${roleName}" after every pass`);
        }
        for (let i = 0; i < assignments.length; i += REASSIGN_BATCH_SIZE) {
          /** Members are matched by name, so every write first confirms the name still holds
           * the targeted role: never the members of a role recreated under it mid-delete. */
          if (!(await isStillTargeted())) {
            reason = 'deleted_elsewhere';
            throw new Error(`role "${roleName}" changed during its deletion`);
          }
          const batch = assignments.slice(i, i + REASSIGN_BATCH_SIZE);
          written.push(...batch.map((user) => user._id));
          await reassignBatch(User, members, batch, reassigned);
        }
      }
    } catch (error) {
      throw new RoleDeletionError(reason, [...reassigned], error);
    } finally {
      await invalidateAuthUserDocCache(written);
    }
  }

  /**
   * One batch of `reassignMembersToUser`: adds the ids of the accounts its write changed to
   * `reassigned`. When the write or its read-back rejects (the write may still have committed),
   * the accounts carrying the nonce are read once more and added before the failure propagates,
   * so a committed move is still reported.
   */
  async function reassignBatch(
    User: Model<IUser>,
    members: QueryFilter<IUser>,
    assignments: { _id: string; roleToken: string | null }[],
    reassigned: Set<string>,
  ): Promise<void> {
    /** The tag is not a schema path, so every query naming it opts out of strict filtering. */
    const nonce = new mongoose.Types.ObjectId();
    const batch = assignments.map((user) => user._id);
    const tagged = { _id: { $in: batch }, [REASSIGN_NONCE_PATH]: nonce };
    const readTagged = async () =>
      (await User.find(tagged, { _id: 1 }, { strictQuery: false }).lean()).map((u) =>
        u._id.toString(),
      );
    let modifiedCount: number;
    let keepTag = false;
    try {
      ({ modifiedCount } = await User.updateMany(
        { $and: [members, { $or: assignments }] },
        {
          $set: { role: SystemRoles.USER, roleToken: nonce.toString() },
          $push: { [REASSIGN_NONCE_PATH]: nonce },
        },
        { strict: false },
      ));
      if (modifiedCount === 0) {
        return;
      }
      for (const id of modifiedCount === batch.length ? batch : await readTagged()) {
        reassigned.add(id);
      }
    } catch (error) {
      try {
        for (const id of await readTagged()) {
          reassigned.add(id);
        }
      } catch (recoveryError) {
        /** The tag is now the only record of whom the write moved: keep it for reconciliation. */
        keepTag = true;
        logger.error(
          `[deleteRoleByName] reassigned members unreadable after a failed write; accounts tagged ${REASSIGN_NONCE_PATH}=${nonce.toString()} were moved to USER:`,
          { recoveryError },
        );
      }
      throw error;
    } finally {
      if (!keepTag) {
        try {
          const untag = { strict: false, strictQuery: false, timestamps: false };
          await User.updateMany(tagged, { $pull: { [REASSIGN_NONCE_PATH]: nonce } }, untag);
          await User.updateMany(
            { _id: { $in: batch }, [REASSIGN_NONCE_PATH]: { $size: 0 } },
            { $unset: { [REASSIGN_NONCE_PATH]: '' } },
            untag,
          );
        } catch (cleanupError) {
          /** The reassignment committed; a leftover tag is inert, so its removal does not fail it. */
          logger.error('[deleteRoleByName] reassignment tag cleanup failed:', cleanupError);
        }
      }
    }
  }

  /**
   * After the role is deleted, moves to USER the accounts an assignment gave its name between
   * the deletion's last member read and the delete, which no pass could see, and adds them to
   * `moved`. An assignment that commits after this read finds the role gone when it reads the
   * role back after its write, and undoes itself (`addRoleMember` and `writeIdpRoleChange` in
   * `@librechat/api`), so no account keeps a name its partition no longer has. Holders of a role
   * recreated under the name since are its members and stay. The deletion already committed, so
   * a failure here throws `late_reassignment_failed` with every account moved so far.
   */
  async function withLateMembers(
    roleName: string,
    partitioned: QueryFilter<IRole>,
    moved: string[],
  ): Promise<string[]> {
    const Role = mongoose.models.Role;
    const nameIsFree = async () => (await Role.exists(partitioned)) == null;
    try {
      return [...new Set([...moved, ...(await reassignMembersToUser(roleName, nameIsFree))])];
    } catch (error) {
      if (!(error instanceof RoleDeletionError)) {
        throw error;
      }
      const all = [...new Set([...moved, ...error.reassignedUserIds])];
      /** `deleted_elsewhere` here means a role of the name exists again: nothing failed. */
      if (error.reason === 'deleted_elsewhere') {
        return all;
      }
      throw new RoleDeletionError('late_reassignment_failed', all, error.cause);
    }
  }

  /**
   * Deletes the role named `roleName` in the caller's tenant partition (`tenantPartitionFilter`),
   * or with `options.id` only that role document, after moving its members there to USER, and
   * resolves to the role with every account it moved; `null` when there was no such role.
   * Without a transaction the moves and the delete are separate writes: a failure part way throws
   * `RoleDeletionError` with the accounts already moved, and a retry moves only those still left.
   */
  async function deleteRoleByName(
    roleName: string,
    options?: { id?: string; prepared?: boolean },
  ): Promise<RoleDeletion | null> {
    if (isSystemRoleName(roleName)) {
      throw new Error(`Cannot delete system role: ${roleName}`);
    }
    const Role = mongoose.models.Role;
    const partitioned = { name: roleName, ...tenantPartitionFilter('deleteRoleByName') };
    try {
      /** The role this call targets, by `_id`: the one named, or the one it was told. A role
       * recreated under this name has another `_id`, so it and its members are left alone. */
      const target = options?.id
        ? await Role.exists({ ...partitioned, _id: options.id })
        : await Role.exists(partitioned);
      if (!target) {
        return null;
      }
      if (!options?.prepared) await recoverRoleRename(roleName);
      const role = { ...partitioned, _id: target._id, rename: null };
      if (await Role.exists({ ...partitioned, _id: target._id, rename: { $ne: null } })) {
        throw new RoleConflictError(`Role "${roleName}" already exists`);
      }
      const isStillTargeted = async () => (await Role.exists(role)) != null;
      const reassignedUserIds = await reassignMembersToUser(roleName, isStillTargeted);
      let deleted: IRole | null;
      try {
        deleted = await Role.findOneAndDelete(role).lean<IRole>();
      } catch (error) {
        /** The delete may have committed with its acknowledgement lost: once the role is gone,
         * the accounts assigned to it meanwhile are moved and reported too. */
        const gone = await Role.exists(role).then(
          (found) => found == null,
          () => false,
        );
        const moved = gone
          ? await withLateMembers(roleName, partitioned, reassignedUserIds)
          : reassignedUserIds;
        throw new RoleDeletionError('delete_failed', moved, error);
      }
      if (deleted) {
        return {
          role: deleted,
          reassignedUserIds: await withLateMembers(roleName, partitioned, reassignedUserIds),
        };
      }
      if (reassignedUserIds.length > 0) {
        /** Another deletion removed the role after this one moved members: they stay moved. */
        throw new RoleDeletionError('deleted_elsewhere', reassignedUserIds);
      }
      return null;
    } finally {
      try {
        const cache = deps.getCache?.(CacheKeys.ROLES);
        if (cache) {
          // Setting null evicts the stale document. getRoleByName treats falsy cached
          // values as a miss and falls through to the DB, so this does not provide
          // negative caching; it only prevents serving the pre-deletion document.
          await cache.set(scopedCacheKey(roleName), null);
        }
      } catch (cacheError) {
        logger.error(`[deleteRoleByName] cache invalidation failed for "${roleName}":`, cacheError);
      }
    }
  }

  /** Moves the members of `oldRole` in the caller's tenant partition to `newRole` (a rename). */
  async function updateUsersByRole(oldRole: string, newRole: string): Promise<void> {
    const User = mongoose.models.User as Model<IUser>;
    const affectedUserIds = await findUserIdsByRole(oldRole);
    await User.updateMany(roleMembersFilter(oldRole, 'updateUsersByRole'), {
      $set: { role: newRole, roleToken: new mongoose.Types.ObjectId().toString() },
    });
    await invalidateAuthUserDocCache(affectedUserIds);
  }

  /** A process that dies leaves enough state to finish the sweep or undo its precise writes.
   * Recovery claims a new lease before it reconciles, fencing the interrupted document rename. */
  async function recoverRoleRename(name: string): Promise<void> {
    const Role = mongoose.models.Role as Model<IRole>;
    const role = await Role.findOne({
      ...tenantPartitionFilter('recoverRoleRename'),
      names: reservationKey(name),
      'rename.expires': { $lte: new Date() },
    })
      .read('primary')
      .select('+rename')
      .lean();
    if (!role?.rename) {
      return;
    }
    if (role.rename.pending && !role.rename.journal) {
      const { token, from, to } = role.rename;
      const warning = await Role.updateOne(
        {
          ...tenantPartitionFilter('recoverRoleRename'),
          _id: role._id,
          'rename.token': token,
          'rename.pending': true,
          'rename.warned': { $ne: true },
        },
        { $set: { 'rename.warned': true } },
      );
      if (warning.modifiedCount === 1) {
        logger.warn(
          '[roles] Interrupted legacy role rename. Verify the config profile, capability grants and ACL entries for both names before releasing either reservation.',
          { roleId: String(role._id), from, to },
        );
      }
      throw new RoleConflictError(`Role "${name}" already exists`);
    }
    try {
      await settleRoleRename(role.rename.token, false, role.rename.ttlMs, role.rename.expires);
    } catch (error) {
      await invalidateRecovery(role.rename.from, role.rename.to, role.tenantId).catch(() =>
        logger.warn('[roles] Cache invalidation failed after an interrupted rename recovery', {
          roleId: String(role._id),
        }),
      );
      throw error;
    }
  }

  async function getRoleForDeletion(name: string): Promise<IRole | null> {
    const Role = mongoose.models.Role as Model<IRole>;
    const filter = roleDocumentFilter(name, 'getRoleForDeletion');
    const role = await Role.findOne(filter).read('primary').select('+rename').lean<IRole>();
    if (!role?.rename) return role;
    await recoverRoleRename(name);
    const settled = await Role.findOne({ ...filter, _id: role._id })
      .read('primary')
      .select('+rename')
      .lean<IRole>();
    if (settled?.rename) throw new RoleConflictError('Role rename is in progress');
    return settled;
  }

  const leaseExpiry = (ttlMs = DEFAULT_ROLE_RENAME_LEASE_TTL_MS) => new Date(Date.now() + ttlMs);

  async function reserveRoleRename(
    from: string,
    to: string,
    id?: string,
    ttlMs?: number,
  ): Promise<string | null> {
    await Promise.all([recoverRoleRename(from), recoverRoleRename(to)]);
    const Role = mongoose.models.Role as Model<IRole>;
    const token = new mongoose.Types.ObjectId().toString();
    try {
      const role = await Role.findOneAndUpdate(
        { ...roleDocumentFilter(from, 'reserveRoleRename', id), rename: null },
        {
          $set: {
            names: [reservationKey(from), reservationKey(to)],
            rename: { from, to, token, ttlMs, expires: leaseExpiry(ttlMs) },
          },
        },
      )
        .select('_id')
        .lean();
      if (!role && (await Role.exists(roleDocumentFilter(from, 'reserveRoleRename', id)))) {
        throw new RoleConflictError(`Role "${from}" already exists`);
      }
      return role ? token : null;
    } catch (error) {
      if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) {
        throw new RoleConflictError(`Role "${to}" already exists`);
      }
      throw error;
    }
  }

  async function reservedRole(token: string) {
    const Role = mongoose.models.Role as Model<IRole>;
    const filter = {
      ...tenantPartitionFilter('prepareRoleMembers'),
      'rename.token': token,
      'rename.owner': null,
    };
    const role = await Role.findOne(filter).read('primary').select('+rename').lean();
    if (!role?.rename || role.name !== role.rename.from) {
      throw new RoleConflictError('Role rename changed concurrently');
    }
    return { filter, role, rename: role.rename };
  }

  async function prepareRoleMembers(token: string): Promise<void> {
    const Role = mongoose.models.Role as Model<IRole>;
    const { role, rename, filter } = await reservedRole(token);
    const { ttlMs } = rename;
    await migrateRoleMembers(role.name, rename.to, {
      token,
      isCurrent: async () =>
        (
          await Role.updateOne(
            { ...filter, name: role.name },
            { $set: { 'rename.expires': leaseExpiry(ttlMs) } },
          )
        ).matchedCount === 1,
    });
  }

  async function authorizationIds(name: string, tenantId?: string) {
    const source = { principalType: PrincipalType.ROLE, principalId: name };
    const scope = tenantPartitionFilter('authorizationIds');
    const [profile, grants, entries] = await Promise.all([
      name === BASE_CONFIG_PRINCIPAL_ID
        ? null
        : mongoose.models.Config.findOne({ ...source, ...scope })
            .read('primary')
            .select('_id')
            .lean<{ _id: string }>(),
      mongoose.models.SystemGrant.find({
        ...source,
        tenantId: tenantId || { $exists: false },
      })
        .read('primary')
        .select('_id capability')
        .lean<{ _id: string; capability: string }[]>(),
      mongoose.models.AclEntry.find({ ...source, ...scope })
        .read('primary')
        .distinct('_id'),
    ]);
    return {
      profile: profile ? String(profile._id) : null,
      grants: grants.map((grant) => String(grant._id)),
      capabilities: grants.map((grant) => grant.capability),
      entries: entries.map(String),
    };
  }

  async function prepareRoleRename(token: string): Promise<RoleRenameJournal> {
    await prepareRoleMembers(token);
    const Role = mongoose.models.Role as Model<IRole>;
    const { role, rename, filter } = await reservedRole(token);
    const { ttlMs } = rename;
    const journal = {
      ...(await authorizationIds(role.name, role.tenantId)),
      description: role.description ?? '',
    };
    const prepared = await Role.updateOne(
      { ...filter, name: role.name },
      {
        $set: {
          'rename.journal': journal,
          'rename.expires': leaseExpiry(ttlMs),
        },
      },
    );
    if (prepared.matchedCount !== 1) {
      throw new RoleConflictError('Role rename changed concurrently');
    }
    return journal;
  }

  async function confirmRoleProfile(token: string): Promise<void> {
    const result = await mongoose.models.Role.updateOne(
      {
        ...tenantPartitionFilter('confirmRoleProfile'),
        'rename.token': token,
        'rename.owner': null,
      },
      { $set: { 'rename.profileConfirmed': true } },
    );
    if (!result.matchedCount) throw new RoleConflictError('Role rename changed concurrently');
  }

  /** An independently created destination is a conflict until the move is checkpointed.
   * After that point an administrator may have replaced the moved profile. */
  async function recoverProfile(
    from: string,
    to: string,
    profile: string | null,
    confirmed?: boolean,
  ): Promise<boolean> {
    const config = createConfigMethods(mongoose);
    const type = PrincipalType.ROLE;
    const profiles = await mongoose.models.Config.find({
      ...tenantPartitionFilter('recoverProfile'),
      principalType: type,
      principalId: { $in: [from, to] },
    })
      .read('primary')
      .select('_id principalId')
      .lean<Array<{ _id: string; principalId: string }>>();
    const origin = profiles.find((entry) => entry.principalId === from);
    const target = profiles.find((entry) => entry.principalId === to);
    const ownsOrigin = origin != null && String(origin._id) === profile;
    let conflict = target != null && String(target._id) !== profile && (!confirmed || ownsOrigin);
    if (!conflict && !target && ownsOrigin) {
      try {
        await config.moveRoleProfile(type, from, to, { identity: String(origin._id) });
      } catch (error) {
        if (!isConfigMoveRefused(error, 'CONFIG_PRINCIPAL_EXISTS')) throw error;
        conflict = true;
      }
    }
    return conflict;
  }

  async function moveRemainingAuthorization(
    current: QueryFilter<IRole>,
    journal: RoleRenameJournal,
    from: string,
    to: string,
    tenantId?: string,
  ): Promise<void> {
    const remaining = await authorizationIds(from, tenantId);
    if (!remaining.grants.length && !remaining.entries.length && !remaining.profile) return;
    if (remaining.profile && journal.profile && remaining.profile !== journal.profile) {
      const moved = await mongoose.models.Config.exists({
        ...tenantPartitionFilter('moveRemainingAuthorization'),
        principalType: PrincipalType.ROLE,
        principalId: to,
        _id: journal.profile,
      }).read('primary');
      if (moved) throw new RoleConflictError('Both role names have independently edited profiles');
    }
    const role = await mongoose.models.Role.updateOne(current, {
      $addToSet: {
        'rename.journal.grants': { $each: remaining.grants },
        'rename.journal.capabilities': { $each: remaining.capabilities },
        'rename.journal.entries': { $each: remaining.entries },
      },
      ...(remaining.profile && { $set: { 'rename.journal.profile': remaining.profile } }),
    });
    if (!role.matchedCount) throw new RoleConflictError('Role rename changed concurrently');
    if (remaining.profile) {
      await createConfigMethods(mongoose).moveRoleProfile(PrincipalType.ROLE, from, to, {
        identity: remaining.profile,
      });
    }
    await settleWrites([
      createSystemGrantMethods(mongoose).moveGrantsToPrincipal(PrincipalType.ROLE, from, to, {
        tenantId: tenantId || undefined,
        ids: remaining.grants,
      }),
      createAclEntryMethods(mongoose).moveAclEntriesToPrincipal(PrincipalType.ROLE, from, to, {
        ids: remaining.entries,
      }),
    ]);
  }

  /** A superseded grant disappears by ID. Without a confirmed undo, a capability held only
   * by the independent destination could be an interrupted restoration or an intentional
   * revocation. Keep the reservation until its source capability is reconciled. */
  async function verifyRollbackGrants(
    capabilities: string[],
    from: string,
    to: string,
    tenantId?: string,
  ): Promise<void> {
    if (!capabilities.length) return;
    const grants = await mongoose.models.SystemGrant.find({
      principalType: PrincipalType.ROLE,
      principalId: { $in: [from, to] },
      capability: { $in: capabilities },
      tenantId: tenantId || { $exists: false },
    })
      .read('primary')
      .select('principalId capability')
      .lean<{ principalId: string; capability: string }[]>();
    const restored = new Set(
      grants.filter((grant) => grant.principalId === from).map((grant) => grant.capability),
    );
    if (grants.some((grant) => grant.principalId === to && !restored.has(grant.capability))) {
      throw new RoleConflictError('Role rename grant rollback could not be confirmed');
    }
  }

  async function verifyAuthorization(
    journal: RoleRenameJournal | undefined,
    source: string,
    tenantId?: string,
  ): Promise<void> {
    const remaining = { principalType: PrincipalType.ROLE, principalId: source };
    const [grant, entry, profile] = await Promise.all([
      mongoose.models.SystemGrant.exists({
        ...remaining,
        ...(journal && { _id: { $in: journal.grants } }),
        tenantId: tenantId || { $exists: false },
      }).read('primary'),
      mongoose.models.AclEntry.exists({
        ...remaining,
        ...tenantPartitionFilter('settleRoleRename'),
        ...(journal && { _id: { $in: journal.entries } }),
      }).read('primary'),
      source !== BASE_CONFIG_PRINCIPAL_ID &&
        (!journal || journal.profile) &&
        mongoose.models.Config.exists({
          ...remaining,
          ...tenantPartitionFilter('settleRoleRename'),
          ...(journal && { _id: journal.profile }),
        }).read('primary'),
    ]);
    if (grant || entry || profile) throw new RoleConflictError('Role rename changed concurrently');
  }

  async function invalidateRecovery(from: string, to: string, tenantId?: string): Promise<void> {
    const cache = deps.getCache?.(CacheKeys.ROLES);
    const evict = async (name: string) => {
      if ((await cache?.set(scopedCacheKey(name), null)) === false) {
        throw new Error('Role cache invalidation failed');
      }
    };
    await settleWrites([evict(from), evict(to), deps.invalidateRecoveredRole?.(tenantId)]);
  }

  async function settleRoleRename(
    token: string,
    confirmed = false,
    ttlMs?: number,
    expired?: Date,
  ): Promise<void | 'cache-eviction-pending'> {
    const Role = mongoose.models.Role as Model<IRole>;
    const owner = new mongoose.Types.ObjectId().toString();
    const filter = { ...tenantPartitionFilter('settleRoleRename'), 'rename.token': token };
    const role = await Role.findOneAndUpdate(
      {
        ...filter,
        ...(expired
          ? {
              'rename.expires': expired,
              $and: [
                {
                  $or: [
                    { 'rename.pending': { $ne: true } },
                    { 'rename.journal': { $exists: true } },
                  ],
                },
              ],
            }
          : { 'rename.owner': null }),
      },
      {
        $set: {
          'rename.expires': leaseExpiry(ttlMs),
          'rename.owner': owner,
        },
      },
      { returnDocument: 'after' },
    )
      .select('+rename')
      .lean();
    if (!role?.rename) {
      return;
    }
    const { from, to } = role.rename;
    const current = { ...filter, 'rename.owner': owner, name: role.name };
    let forward = role.name === to;
    const isCurrent = async () =>
      (await Role.updateOne(current, { $set: { 'rename.expires': leaseExpiry(ttlMs) } }))
        .matchedCount === 1;
    if (expired && role.rename.pending && role.rename.journal) {
      const journal = role.rename.journal;
      const config = createConfigMethods(mongoose);
      const type = PrincipalType.ROLE;
      if (forward && from !== BASE_CONFIG_PRINCIPAL_ID) {
        const conflict = await recoverProfile(
          from,
          to,
          journal.profile,
          role.rename.profileConfirmed,
        );
        if (conflict) {
          const changed = role.rename.updatedDescription;
          const restored =
            changed !== undefined &&
            (await Role.updateOne(
              { ...current, description: changed },
              { $set: { name: from, description: journal.description } },
            ));
          const rollback =
            restored && restored.matchedCount
              ? restored
              : await Role.updateOne(current, { $set: { name: from } });
          if (!rollback.matchedCount)
            throw new RoleConflictError('Role rename changed concurrently');
          current.name = from;
          role.name = from;
          forward = false;
        }
      }
      if (forward && !role.rename.profileConfirmed) {
        const checkpoint = await Role.updateOne(current, {
          $set: { 'rename.profileConfirmed': true },
        });
        if (!checkpoint.matchedCount)
          throw new RoleConflictError('Role rename changed concurrently');
      }
      const source = forward ? from : to;
      const destination = forward ? to : from;
      if (!(await isCurrent())) throw new RoleConflictError('Role rename changed concurrently');
      if (!forward && journal.profile && from !== BASE_CONFIG_PRINCIPAL_ID) {
        await config.moveRoleProfile(type, to, from, { identity: journal.profile });
      }
      await settleWrites([
        createSystemGrantMethods(mongoose).moveGrantsToPrincipal(type, source, destination, {
          tenantId: role.tenantId || undefined,
          ids: journal.grants,
        }),
        createAclEntryMethods(mongoose).moveAclEntriesToPrincipal(type, source, destination, {
          ids: journal.entries,
        }),
      ]);
    }
    if (role.rename.pending && (confirmed || (expired && role.rename.journal))) {
      const journal = role.rename.journal;
      if (journal) {
        if (forward) {
          await moveRemainingAuthorization(current, journal, from, to, role.tenantId);
        }
        if (expired && !forward) {
          await verifyRollbackGrants(journal.capabilities, from, to, role.tenantId);
        }
        await verifyAuthorization(
          forward ? undefined : journal,
          forward ? from : to,
          role.tenantId,
        );
      }
      if (expired) {
        await invalidateRecovery(from, to, role.tenantId);
      }
      const checked = await Role.updateOne(current, { $set: { 'rename.pending': false } });
      if (!checked.matchedCount) throw new RoleConflictError('Role rename changed concurrently');
      role.rename.pending = false;
    }
    if (expired && !forward) {
      /** Fence any prepared batch whose owner stalled immediately before its user write. */
      await migrateRoleMembers(from, from, { token: owner, isCurrent });
    }
    await migrateRoleMembers(forward ? from : to, role.name, {
      token: forward ? token : owner,
      fromToken: forward ? undefined : token,
      isCurrent,
    });
    if (role.rename.pending) {
      return;
    }
    // Keep the rename journal and name reservation until cache eviction
    // succeeds, so a temporary backend failure leaves a retryable settlement.
    try {
      await invalidateRecovery(from, to, role.tenantId);
    } catch (error) {
      if (expired || !confirmed) throw error;
      logger.warn('[Role Cache] Role rename settlement is awaiting cache eviction');
      return 'cache-eviction-pending';
    }
    await Role.updateOne(current, {
      $set: { names: [reservationKey(role.name)] },
      $unset: { rename: 1 },
    });
  }

  /** Moves only assignments observed before the role identity check. A rollback supplies the
   * migration token so an intervening assignment of the same role survives it. */
  async function migrateRoleMembers(
    oldRole: string,
    newRole: string,
    {
      token,
      fromToken,
      isCurrent,
    }: {
      token: string;
      fromToken?: string;
      isCurrent: () => Promise<boolean>;
    },
  ): Promise<void> {
    const User = mongoose.models.User as Model<IUser>;
    const filter = {
      ...roleMembersFilter(oldRole, 'migrateRoleMembers'),
      ...(fromToken == null ? {} : { roleToken: fromToken }),
    };
    const users = await User.find(filter).read('primary').select({ _id: 1, roleToken: 1 }).lean();
    for (let offset = 0; offset < users.length; offset += REASSIGN_BATCH_SIZE) {
      const batch = users.slice(offset, offset + REASSIGN_BATCH_SIZE);
      if (!(await isCurrent())) {
        throw new RoleConflictError('Role rename changed concurrently');
      }
      try {
        await User.updateMany(
          {
            $and: [
              filter,
              { $or: batch.map(({ _id, roleToken }) => ({ _id, roleToken: roleToken ?? null })) },
            ],
          },
          { $set: { role: newRole, roleToken: token } },
        );
      } finally {
        await invalidateAuthUserDocCache(batch.map(({ _id }) => _id.toString()));
      }
    }
  }

  /** The ids of the users holding `roleName` in the caller's tenant partition. */
  async function findUserIdsByRole(roleName: string): Promise<string[]> {
    const User = mongoose.models.User as Model<IUser>;
    const users = await User.find(roleMembersFilter(roleName, 'findUserIdsByRole'))
      .select('_id')
      .lean();
    return users.map((u) => u._id.toString());
  }

  /**
   * Sets the role of the given users. With `fromRole`, only users whose role is still that one
   * change, so undoing a migration never overwrites a reassignment made since.
   */
  async function updateUsersRoleByIds(
    userIds: string[],
    newRole: string,
    options?: { fromRole?: string },
  ): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    const User = mongoose.models.User as Model<IUser>;
    await User.updateMany(
      {
        _id: { $in: userIds },
        ...(options?.fromRole !== undefined ? { role: options.fromRole } : {}),
      },
      { $set: { role: newRole, roleToken: new mongoose.Types.ObjectId().toString() } },
    );
    await invalidateAuthUserDocCache(userIds);
  }

  async function invalidateAuthUserDocCache(userIds: string[]): Promise<void> {
    await evictAuthUserDocsForUsers(deps.getCache, userIds);
  }

  /** The users holding `roleName` in the caller's tenant partition, a page at a time. */
  async function listUsersByRole(
    roleName: string,
    options?: { limit?: number; offset?: number },
  ): Promise<IUser[]> {
    const User = mongoose.models.User as Model<IUser>;
    const limit = options?.limit ?? 50;
    const offset = options?.offset ?? 0;
    return await User.find(roleMembersFilter(roleName, 'listUsersByRole'))
      .select('_id name email avatar')
      .sort({ _id: 1 })
      .skip(offset)
      .limit(limit)
      .lean<IUser[]>();
  }

  /** Counts the users {@link listUsersByRole} lists. */
  async function countUsersByRole(roleName: string): Promise<number> {
    const User = mongoose.models.User as Model<IUser>;
    return await User.countDocuments(roleMembersFilter(roleName, 'countUsersByRole'));
  }

  return {
    listRoles,
    countRoles,
    initializeRoles,
    getRoleByName,
    getPartitionRole,
    getRoleForDeletion,
    findRolesByNames,
    updateRoleByName,
    setRolePermissions,
    markRoleMigration,
    updateAccessPermissions,
    createRoleByName,
    deleteRoleByName,
    updateUsersByRole,
    reserveRoleRename,
    prepareRoleMembers,
    prepareRoleRename,
    confirmRoleProfile,
    settleRoleRename,
    findUserIdsByRole,
    updateUsersRoleByIds,
    listUsersByRole,
    countUsersByRole,
  };
}

export type RoleMethods = ReturnType<typeof createRoleMethods>;
