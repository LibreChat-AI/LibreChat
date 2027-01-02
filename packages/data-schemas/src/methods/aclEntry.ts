import { Types } from 'mongoose';
import { createHash } from 'node:crypto';
import {
  ResourceType,
  PrincipalType,
  PrincipalModel,
  PermissionBits,
  permissionWriteAttemptsSchema,
} from 'librechat-data-provider';
import type {
  AnyBulkWriteOperation,
  ClientSession,
  PipelineStage,
  UpdateQuery,
  QueryFilter,
  DeleteResult,
  QueryOptions,
  Model,
} from 'mongoose';
import type { IAclEntry } from '~/types';
import { normalizePrincipalId, principalClauses } from '~/utils/principal';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { MAX_PERM_BITS } from '~/common/permissions';
import { getSafeErrorFields } from '~/utils/errors';
import { RoleBits } from '~/common/enum';
import logger from '~/config/winston';

/**
 * Empty frozen array shared by every rejection path. Returning a single
 * instance keeps the hot path allocation-free and freezes a known-safe value
 * so it can never mutate into a "match everything" list.
 */
const EMPTY_SUPERSETS: readonly number[] = Object.freeze([]);

const supersetCache = new Map<number, readonly number[]>();

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error != null && (error as { code?: unknown }).code === 11000;
}

/**
 * Matches grants whose `expiredAt` is absent, null or still in the future, so an expired grant
 * stops authorizing at once rather than at the TTL monitor's next sweep (up to a minute later).
 * `$nor` leaves the callers' top-level `$or` over principals intact.
 */
function activeGrantFilter(): { $nor: Array<{ expiredAt: { $lte: Date } }> } {
  return { $nor: [{ expiredAt: { $lte: new Date() } }] };
}

/** Names an entry after the grant it records, so two inserts of the same grant collide on `_id`. */
function grantEntryId(
  principalType: PrincipalType,
  principalId: string | Types.ObjectId | null | undefined,
  resourceType: ResourceType,
  resourceId: string | Types.ObjectId,
): Types.ObjectId {
  const grant = [resourceType, resourceId, principalType, principalId ?? ''].join(':');
  return new Types.ObjectId(createHash('sha256').update(grant).digest().subarray(0, 12));
}

/**
 * Enumerates every `permBits` value (in the range `[0, MAX_PERM_BITS]`) whose
 * set bits include all bits in `requiredBits`. Used with a `$in` filter to push
 * permission-mask matching down to the database without relying on the
 * `$bitsAllSet` query operator, which is not supported by Azure Cosmos DB for
 * MongoDB (see issue #12729).
 *
 * **Invariant:** stored `permBits` values must lie in `[0, MAX_PERM_BITS]`.
 * Values with higher-order bits set would never appear in the emitted `$in`
 * list and would silently produce false permission denials. The aclEntry
 * schema enforces this with a `max` validator; if the `PermissionBits` enum
 * grows, `MAX_PERM_BITS` auto-expands from the new enum values.
 *
 * **Cache safety:** callers sometimes forward user input directly (e.g.
 * `req.query.requiredPermission` is parsed and passed through without a range
 * check). To prevent the process-global cache from growing unboundedly from
 * attacker-supplied integers, any `requiredBits` outside `[0, MAX_PERM_BITS]`
 * or with bits set above the max returns a shared frozen empty array and is
 * NOT added to the cache. An empty `$in` list correctly matches zero rows,
 * which is the right behavior for a request asking for bits the system does
 * not recognize.
 *
 * For the current 6-bit `PermissionBits` enum the worst case is `required = 0`
 * which expands to 64 values; the best case (all bits required) expands to 1.
 * Results are memoized per `requiredBits` so the expansion runs at most once
 * per distinct mask over the process lifetime.
 */
export function permissionBitSupersets(requiredBits: number): readonly number[] {
  if (
    !Number.isInteger(requiredBits) ||
    requiredBits < 0 ||
    requiredBits > MAX_PERM_BITS ||
    (requiredBits & ~MAX_PERM_BITS) !== 0
  ) {
    return EMPTY_SUPERSETS;
  }
  const cached = supersetCache.get(requiredBits);
  if (cached !== undefined) {
    return cached;
  }
  const supersets: number[] = [];
  for (let v = 0; v <= MAX_PERM_BITS; v++) {
    if ((v & requiredBits) === requiredBits) {
      supersets.push(v);
    }
  }
  /**
   * Freeze the cached array so a future caller cannot mutate the shared cache
   * entry. All current callers only forward this to Mongoose's `$in`, which
   * does not mutate — freezing is cheap and prevents silent corruption.
   */
  const frozen = Object.freeze(supersets);
  supersetCache.set(requiredBits, frozen);
  return frozen;
}

/**
 * Attempts for a guarded permission write before it reports failure. Callers
 * may override per call; a conflict is only ever resolved by retrying, never by
 * writing over a value the caller did not observe.
 */
export const PERM_BITS_WRITE_ATTEMPTS: number = permissionWriteAttemptsSchema.parse(undefined);

/** One principal's role replacement, as requested by the caller. */
export type RoleBitsWrite = {
  /** Identity of the principal on the resource; never filters on permissions. */
  filter: Record<string, unknown>;
  /** Identity fields used only when the entry has to be created. */
  insert: Record<string, unknown>;
  /** The requested role's bits; non-role bits are masked off. */
  roleBits: number;
  /** Role metadata that must land in the SAME write as the role bits. */
  metadata: Record<string, unknown>;
};

/**
 * The permission mask a resource's owner holds: every bit, not merely VIEW. Shared so the
 * marketplace's author sort (`agent.ts`) and the owner-contact lookup below agree on which
 * ACL entry represents ownership, a disagreement would show two different authors for
 * one agent.
 */
export const OWNER_ACL_PERMISSION_BITS: number =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

/**
 * Every `permBits` value that still means ownership. Granting Agent Insights ORs
 * `VIEW_INSIGHTS` into an owner's role bits (`packages/api/src/acl/accessControlService.ts`),
 * so an owner entry is not always exactly {@link OWNER_ACL_PERMISSION_BITS}; matching the
 * exact value would drop that owner and hand the agent's author back to whoever `author`
 * still names. Enumerated rather than `$bitsAllSet`, which DocumentDB rejects.
 */
export const OWNER_ACL_PERMISSION_BIT_SUPERSETS: readonly number[] =
  permissionBitSupersets(OWNER_ACL_PERMISSION_BITS);

/**
 * A stringified ObjectId is always exactly 24 hex characters. Checked explicitly rather
 * than with `ObjectId.isValid`, which also accepts any 12-character string and would turn
 * a stray identifier into a garbage query instead of dropping it.
 */
const OBJECT_ID_HEX = /^[0-9a-fA-F]{24}$/;

/** The display fields of a user or group joined onto an ACL entry; never its credentials. */
export type JoinedPrincipal = {
  _id: Types.ObjectId;
  tenantId?: string;
  name?: string;
  username?: string;
  email?: string;
  avatar?: string;
  role?: string;
  description?: string;
  source?: string;
  idOnTheSource?: string;
};

/** One ACL entry of a resource with its role label and principal details, for the sharing UI. */
export type ResourcePermissionEntry = {
  _id?: Types.ObjectId | string;
  principalType: string;
  principalId?: Types.ObjectId | string;
  permBits: number;
  accessRoleId?: string;
  userInfo?: JoinedPrincipal;
  groupInfo?: JoinedPrincipal;
};

/** Storage-independent entries consumed by Slack bot sharing. */
export interface SlackBotPermissionEntry {
  id?: string;
  principalType: string;
  principalId?: string;
  groupInfo?: {
    id: string;
    name?: string;
    email?: string;
    description?: string;
    avatar?: string;
    source?: string;
    idOnTheSource?: string;
  };
}

const JOINED_FIELDS: ReadonlyArray<keyof JoinedPrincipal> = [
  '_id',
  'tenantId',
  'name',
  'username',
  'email',
  'avatar',
  'role',
  'description',
  'source',
  'idOnTheSource',
];

/** Nested inclusion paths that keep only {@link JOINED_FIELDS} of a joined principal. */
const JOINED_PROJECTION: Record<string, 1> = Object.fromEntries(
  ['userInfo', 'groupInfo'].flatMap((joined) =>
    JOINED_FIELDS.map((key) => [`${joined}.${key}`, 1 as const]),
  ),
);

/** The schema's compound index that leads with the principal, then the resource type and id. */
const PRINCIPAL_GRANT_INDEX = {
  principalId: 1,
  principalType: 1,
  resourceType: 1,
  resourceId: 1,
  tenantId: 1,
} as const;

export function createAclEntryMethods(mongoose: typeof import('mongoose')): {
  deleteSharedLinkAclEntries: (resourceIds: string[], keepUser?: string) => Promise<DeleteResult>;
  updateSharedLinkAclExpiration: (resourceId: string, expiredAt: Date | null) => Promise<void>;
  findEntriesByResource: (
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
  ) => Promise<IAclEntry[]>;
  findEntriesByPrincipalsAndResource: (
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
    readPrimary?: boolean,
    includeExpired?: boolean,
  ) => Promise<IAclEntry[]>;
  hasPermission: (
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    permissionBit: number,
    readPrimary?: boolean,
  ) => Promise<boolean>;
  getAgentPermissionBits: (
    principals: Array<{ principalType: PrincipalType; principalId?: string }>,
    resourceId: string,
  ) => Promise<number>;
  getEffectivePermissions: (
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
  ) => Promise<number>;
  getEffectivePermissionsForResources: (
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceIds: Array<string | Types.ObjectId>,
    readPrimary?: boolean,
  ) => Promise<Map<string, number>>;
  grantPermission: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId | null,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    permBits: number,
    grantedBy?: string | Types.ObjectId,
    session?: ClientSession,
    roleId?: string | Types.ObjectId,
    expiredAt?: Date,
    uniqueEntry?: boolean,
  ) => Promise<IAclEntry | null>;
  modifyPermissionBits: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId | null,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    addBits?: number | null,
    removeBits?: number | null,
    session?: ClientSession,
    maxAttempts?: number,
  ) => Promise<IAclEntry | null>;
  findAccessibleResources: (
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType | ResourceType[],
    requiredPermBit: number,
    resourceIds?: Types.ObjectId[],
    readPrimary?: boolean,
    limit?: number,
  ) => Promise<Types.ObjectId[]>;
  deleteAclEntriesForUser: (userId: string) => Promise<DeleteResult>;
  deleteAclEntries: (
    filter: Record<string, unknown>,
    options?: { session?: ClientSession },
  ) => Promise<DeleteResult>;
  revokePermission: (params: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    resourceType: ResourceType;
    resourceId: string | Types.ObjectId;
  }) => Promise<number>;
  deletePrincipalAclEntries: (principal: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
  }) => Promise<void>;
  moveAclEntriesToPrincipal: (
    principalType: PrincipalType,
    fromPrincipalId: string,
    toPrincipalId: string,
    options?: { ids?: readonly string[] },
  ) => Promise<string[]>;
  replaceRoleBits: (
    writes: RoleBitsWrite[],
    options?: { session?: ClientSession; maxAttempts?: number },
  ) => Promise<{ upsertedWrites: Set<number> }>;
  bulkWriteAclEntries: (
    ops: AnyBulkWriteOperation[],
    options?: { session?: ClientSession },
  ) => Promise<import('mongodb').BulkWriteResult>;
  findPublicResourceIds: (
    resourceType: ResourceType,
    requiredPermissions: number,
    resourceIds?: Types.ObjectId[],
    readPrimary?: boolean,
  ) => Promise<Types.ObjectId[]>;
  /**
   * Of these resources, the ids anyone besides `ownerId` holds an active grant on (another user,
   * a group, a role or the public), in one read.
   */
  findSharedResourceIds: (
    resourceType: ResourceType,
    resourceIds: readonly string[],
    ownerId: string,
    /** Count only grants that carry all of these bits, such as `PermissionBits.EDIT`. */
    requiredBits?: number,
    readPrimary?: boolean,
  ) => Promise<string[]>;
  aggregateAclEntries: (pipeline: PipelineStage[]) => Promise<unknown[]>;
  findResourcePermissionEntries: (
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
  ) => Promise<ResourcePermissionEntry[]>;
  findSlackBotPermissionEntries: (resourceId: string) => Promise<SlackBotPermissionEntry[]>;
  getFirstOwnerIdsByResource: (
    resourceType: ResourceType,
    resourceIds: Array<string | Types.ObjectId>,
  ) => Promise<Map<string, string>>;
  getSoleOwnedResourceIds: (
    userObjectId: Types.ObjectId,
    resourceTypes: ResourceType | ResourceType[],
  ) => Promise<Types.ObjectId[]>;
} {
  /**
   * Find ACL entries for a specific resource
   * @param resourceType - The type of resource ('agent', 'project', 'file')
   * @param resourceId - The ID of the resource
   * @returns Array of ACL entries
   */
  async function findEntriesByResource(
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
  ): Promise<IAclEntry[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query = AclEntry.find({ resourceType, resourceId });
    if (session) {
      query.session(session);
    }
    return await query.lean<IAclEntry[]>();
  }

  /**
   * Find all ACL entries for a set of principals (including public)
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @param includeExpired - Also return entries past `expiredAt`. Only for mutation snapshots,
   *   which must see every stored row they may overwrite or delete; never for authorization.
   * @returns Array of matching ACL entries
   */
  async function findEntriesByPrincipalsAndResource(
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    session?: ClientSession,
    readPrimary?: boolean,
    includeExpired?: boolean,
  ): Promise<IAclEntry[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const principalsQuery = principalClauses(principalsList);

    const query = AclEntry.find({
      $or: principalsQuery,
      resourceType,
      resourceId,
      ...(!includeExpired && activeGrantFilter()),
    });
    if (session) {
      query.session(session);
    }
    if (readPrimary && !session?.inTransaction()) {
      /** Mutation snapshots must not come from a lagging secondary; a transaction already reads from the primary. */
      query.read('primary');
    }
    return await query.lean<IAclEntry[]>();
  }

  /**
   * Check if a set of principals has a specific permission on a resource.
   * See {@link permissionBitSupersets} for the Cosmos-compatible bit filter.
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @param permissionBit - The permission bit to check (use PermissionBits enum)
   * @returns Whether any of the principals has the permission
   */
  async function hasPermission(
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    permissionBit: number,
    readPrimary?: boolean,
  ): Promise<boolean> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const principalsQuery = principalClauses(principalsList);

    const query = AclEntry.findOne({
      $or: principalsQuery,
      resourceType,
      resourceId,
      permBits: { $in: permissionBitSupersets(permissionBit) },
      ...activeGrantFilter(),
    }).select('_id');
    if (readPrimary) {
      query.read('primary');
    }

    return !!(await query.lean());
  }

  /**
   * Get the combined effective permissions for a set of principals on a resource
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @returns {Promise<number>} Effective permission bitmask
   */
  async function getEffectivePermissions(
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
  ): Promise<number> {
    const aclEntries = await findEntriesByPrincipalsAndResource(
      principalsList,
      resourceType,
      resourceId,
    );

    let effectiveBits = 0;
    for (const entry of aclEntries) {
      effectiveBits |= entry.permBits;
    }
    return effectiveBits;
  }

  /**
   * Get effective permissions for multiple resources in a single query (BATCH)
   * Returns a map of resourceId → effectivePermissionBits
   *
   * @param principalsList - List of principals (user + groups + public)
   * @param resourceType - The type of resource ('MCPSERVER', 'AGENT', etc.)
   * @param resourceIds - Array of resource IDs to check
   * @returns {Promise<Map<string, number>>} Map of resourceId → permission bits
   *
   * @example
   * const principals = await getUserPrincipals({ userId, role });
   * const serverIds = [id1, id2, id3];
   * const permMap = await getEffectivePermissionsForResources(
   *   principals,
   *   ResourceType.MCPSERVER,
   *   serverIds
   * );
   * // permMap.get(id1.toString()) → 7 (VIEW|EDIT|DELETE)
   */
  async function getEffectivePermissionsForResources(
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType,
    resourceIds: Array<string | Types.ObjectId>,
    readPrimary?: boolean,
  ): Promise<Map<string, number>> {
    if (!Array.isArray(resourceIds) || resourceIds.length === 0) {
      return new Map();
    }

    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const principalsQuery = principalClauses(principalsList);

    // Batch query for all resources at once
    const query = AclEntry.find({
      $or: principalsQuery,
      resourceType,
      resourceId: { $in: resourceIds },
      ...activeGrantFilter(),
    });
    if (readPrimary) {
      query.read('primary');
    }
    const aclEntries = await query.lean();

    // Compute effective permissions per resource
    const permissionsMap = new Map<string, number>();
    for (const entry of aclEntries) {
      const rid = entry.resourceId.toString();
      const currentBits = permissionsMap.get(rid) || 0;
      permissionsMap.set(rid, currentBits | entry.permBits);
    }

    return permissionsMap;
  }

  /**
   * Grant permission to a principal for a resource
   * @param principalType - The type of principal ('user', 'group', 'public')
   * @param principalId - The ID of the principal (null for 'public')
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @param permBits - The permission bits to grant
   * @param grantedBy - The ID of the user granting the permission
   * @param session - Optional MongoDB session for transactions
   * @param roleId - Optional role ID to associate with this permission
   * @param uniqueEntry - Derive the `_id` of a newly created entry from the principal and the
   *   resource. The upsert matches on those fields, which no unique index covers, so two grants
   *   that both find nothing each insert a row. Callers that can race set this: the second insert
   *   then collides on `_id` and is replayed as an update of the first.
   * @returns The created or updated ACL entry
   */
  async function grantPermission(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId | null,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    permBits: number,
    grantedBy?: string | Types.ObjectId,
    session?: ClientSession,
    roleId?: string | Types.ObjectId,
    expiredAt?: Date,
    uniqueEntry?: boolean,
  ): Promise<IAclEntry | null> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query: QueryFilter<IAclEntry> = {
      principalType,
      resourceType,
      resourceId,
    };

    if (principalType !== PrincipalType.PUBLIC) {
      query.principalId =
        typeof principalId === 'string' && principalType !== PrincipalType.ROLE
          ? new Types.ObjectId(principalId)
          : principalId;
      if (principalType === PrincipalType.USER) {
        query.principalModel = PrincipalModel.USER;
      } else if (principalType === PrincipalType.GROUP) {
        query.principalModel = PrincipalModel.GROUP;
      } else if (principalType === PrincipalType.ROLE) {
        query.principalModel = PrincipalModel.ROLE;
      }
    }

    const update: UpdateQuery<IAclEntry> = {
      $set: {
        permBits,
        grantedAt: new Date(),
        ...(grantedBy && { grantedBy }),
        ...(roleId && { roleId }),
        ...(expiredAt && { expiredAt }),
      },
      ...(uniqueEntry && {
        $setOnInsert: {
          _id: grantEntryId(
            principalType,
            query.principalId as string | Types.ObjectId | undefined,
            resourceType,
            resourceId,
          ),
        },
      }),
    };

    const options = {
      upsert: true,
      returnDocument: 'after',
      ...(session ? { session } : {}),
    } satisfies QueryOptions;

    try {
      return await AclEntry.findOneAndUpdate<IAclEntry>(query, update, options).exec();
    } catch (error) {
      /** A duplicate key aborts a transaction, so only a standalone write can be replayed. */
      if (!uniqueEntry || session?.inTransaction() || !isDuplicateKeyError(error)) {
        throw error;
      }
      return await AclEntry.findOneAndUpdate<IAclEntry>(query, update, options).exec();
    }
  }

  /**
   * Modify existing permission bits for a principal on a resource
   * @param principalType - The type of principal ('user', 'group', 'public')
   * @param principalId - The ID of the principal (null for 'public')
   * @param resourceType - The type of resource
   * @param resourceId - The ID of the resource
   * @param addBits - Permission bits to add
   * @param removeBits - Permission bits to remove
   * @param session - Optional MongoDB session for transactions
   * @returns The updated ACL entry
   */
  async function modifyPermissionBits(
    principalType: PrincipalType,
    principalId: string | Types.ObjectId | null,
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
    addBits?: number | null,
    removeBits?: number | null,
    session?: ClientSession,
    maxAttempts?: number,
  ): Promise<IAclEntry | null> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query: QueryFilter<IAclEntry> = {
      principalType,
      resourceType,
      resourceId,
    };

    if (principalType !== PrincipalType.PUBLIC) {
      query.principalId =
        typeof principalId === 'string' && principalType !== PrincipalType.ROLE
          ? new Types.ObjectId(principalId)
          : principalId;
    }

    const addMask = permissionMask(addBits ?? 0);
    const removeMask = permissionMask(removeBits ?? 0);
    const attempts = permissionWriteAttemptsSchema.parse(maxAttempts);
    const [entry] = await readPermissionEntries(query, session);
    if (entry == null) return null;
    if (addMask === 0 && removeMask === 0) return AclEntry.hydrate(entry);
    return mutatePermissionEntry(
      entry,
      query,
      (bits) => (bits | addMask) & ~removeMask,
      {},
      attempts,
      session,
    );
  }

  /**
   * Find accessible resources. Combine types only when they refer to the same underlying IDs.
   * See {@link permissionBitSupersets} for the Cosmos-compatible bit filter.
   * @param principalsList - List of principals, each containing { principalType, principalId }
   * @param resourceType - The type of resource
   * @param requiredPermBit - Required permission bit (use PermissionBits enum)
   * @param resourceIds - Optional candidate bound. When provided, only these
   *   resources are considered, so the query cost scales with the candidate set
   *   instead of every accessible resource of the type. An empty array matches
   *   nothing rather than lifting the bound.
   * @param readPrimary - Read from the primary so a lagging secondary cannot
   *   pin pre-mutation IDs into a caller's cache.
   * @param limit - Returns at most this many ids, newest resource first, without reading the rest.
   * @returns Array of resource IDs
   */
  async function findAccessibleResources(
    principalsList: Array<{ principalType: PrincipalType; principalId?: string | Types.ObjectId }>,
    resourceType: ResourceType | ResourceType[],
    requiredPermBit: number,
    resourceIds?: Types.ObjectId[],
    readPrimary = false,
    limit?: number,
  ): Promise<Types.ObjectId[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const principalsQuery = principalClauses(principalsList);
    const types = Array.isArray(resourceType) ? { $in: resourceType } : resourceType;
    const filter = {
      $or: principalsQuery,
      ...(resourceIds !== undefined && { resourceId: { $in: resourceIds } }),
      resourceType: types,
      permBits: { $in: permissionBitSupersets(requiredPermBit) },
      ...activeGrantFilter(),
    };

    if (limit !== undefined) {
      const cap = Math.max(0, limit);
      const permSupersets = permissionBitSupersets(requiredPermBit);
      /** No principal, zero cap, unrecognized bits, or empty candidate bound reaches nothing. */
      if (
        cap === 0 ||
        principalsQuery.length === 0 ||
        permSupersets.length === 0 ||
        (resourceIds !== undefined && resourceIds.length === 0)
      ) {
        return [];
      }
      const now = new Date();
      const base = {
        resourceType: types,
        permBits: { $in: permSupersets },
        $nor: [{ expiredAt: { $lte: now } }],
      };
      const streams = principalsQuery.map((clause) => ({
        clause,
        /** A public clause has no principal id for the principal-first index to seek. */
        useHint: clause.principalId !== undefined,
        buffer: [] as Types.ObjectId[],
        pos: 0,
        lastId: undefined as Types.ObjectId | undefined,
        exhausted: false,
      }));

      const refill = async (stream: (typeof streams)[number], batchSize: number): Promise<void> => {
        if (stream.exhausted) {
          return;
        }
        let bound: Types.ObjectId[] | undefined;
        if (resourceIds !== undefined) {
          bound = stream.lastId
            ? resourceIds.filter((id) => id.toString() < stream.lastId!.toString())
            : resourceIds;
        }
        if (bound !== undefined && bound.length === 0) {
          stream.exhausted = true;
          stream.buffer = [];
          stream.pos = 0;
          return;
        }
        const queryFilter: Record<string, unknown> = {
          ...stream.clause,
          ...base,
        };
        if (bound !== undefined) {
          queryFilter.resourceId = { $in: bound };
        } else if (stream.lastId !== undefined) {
          queryFilter.resourceId = { $lt: stream.lastId };
        }
        const run = (hinted: boolean) => {
          const query = AclEntry.find(queryFilter, { _id: 0, resourceId: 1 })
            .sort({ resourceId: -1 })
            .limit(batchSize);
          if (hinted) {
            query.hint(PRINCIPAL_GRANT_INDEX);
          }
          if (readPrimary) {
            query.read('primary');
          }
          return query.lean<Array<{ resourceId: Types.ObjectId }>>();
        };
        /** A deployment whose compound index is not built yet falls back to the planner's choice. */
        const rows = stream.useHint
          ? await run(true).catch(() => {
              stream.useHint = false;
              return run(false);
            })
          : await run(false);
        stream.buffer = rows.map((row) => row.resourceId);
        stream.pos = 0;
        if (rows.length < batchSize) {
          stream.exhausted = true;
        }
        if (rows.length > 0) {
          stream.lastId = rows[rows.length - 1].resourceId;
        }
      };

      await Promise.all(streams.map((stream) => refill(stream, cap)));

      const result: Types.ObjectId[] = [];
      while (result.length < cap) {
        const empty = streams.filter(
          (stream) => !stream.exhausted && stream.pos >= stream.buffer.length,
        );
        if (empty.length > 0) {
          const remaining = cap - result.length;
          const chunk = Math.min(cap, Math.max(remaining * 2, 64));
          await Promise.all(empty.map((stream) => refill(stream, chunk)));
        }
        let maxId: Types.ObjectId | undefined;
        let maxHex = '';
        for (const stream of streams) {
          if (stream.pos < stream.buffer.length) {
            const candidate = stream.buffer[stream.pos];
            const hex = candidate.toString();
            if (!maxId || hex > maxHex) {
              maxId = candidate;
              maxHex = hex;
            }
          }
        }
        if (!maxId) {
          break;
        }
        result.push(maxId);
        for (const stream of streams) {
          while (
            stream.pos < stream.buffer.length &&
            stream.buffer[stream.pos].toString() === maxHex
          ) {
            stream.pos += 1;
          }
        }
      }
      return result;
    }

    const query = AclEntry.find(filter);
    if (readPrimary) {
      /** Cache builds must not capture a lagging secondary's pre-mutation state */
      query.read('primary');
    }
    return await query.distinct('resourceId');
  }

  async function deleteAclEntriesForUser(userId: string) {
    return deleteAclEntries({ principalId: new Types.ObjectId(userId) });
  }

  /**
   * Deletes ACL entries matching the given filter.
   * @param filter - MongoDB filter query
   * @param options - Optional query options (e.g., { session })
   */
  async function deleteAclEntries(
    filter: Record<string, unknown>,
    options?: { session?: ClientSession },
  ): Promise<DeleteResult> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return AclEntry.deleteMany(filter, options || {});
  }

  /**
   * Removes one principal's entries on one resource. The ids are normalized to the types the
   * grant stores (ObjectId for users and groups), so a string id matches its row; the tenant
   * partition applies like any other ACL query. Returns the number of entries removed.
   */
  async function revokePermission(params: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
    resourceType: ResourceType;
    resourceId: string | Types.ObjectId;
  }): Promise<number> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const { principalType, principalId, resourceType, resourceId } = params;
    const result = await AclEntry.deleteMany({
      principalType,
      principalId: normalizePrincipalId(principalId, principalType),
      resourceType,
      resourceId: new Types.ObjectId(resourceId),
    });
    return result.deletedCount;
  }

  /**
   * Removes every ACL entry a principal holds, as the principal's deletion does. A role is keyed
   * by a name every tenant reuses, so only its entries in the caller's tenant partition
   * (`tenantPartitionFilter`) go: that tenant's, or without a tenant only platform-level ones,
   * never those of each tenant's own role that shares the name (as `moveAclEntriesToPrincipal`
   * moves them on a rename). A group or user is addressed by id, passed as stored (an ObjectId).
   */
  async function deletePrincipalAclEntries(principal: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
  }): Promise<void> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const { principalType, principalId } = principal;
    await AclEntry.deleteMany({
      principalType,
      principalId,
      ...(principalType === PrincipalType.ROLE &&
        tenantPartitionFilter('deletePrincipalAclEntries')),
    });
  }

  /**
   * Re-keys a role principal's entries to another name (a role rename) and returns the ids it
   * moved; with `ids`, moves only those (how a caller undoes a move). Entries keep their
   * identity and bits. A move that fails part-way is undone before it rethrows; an undo that
   * fails too is logged with the entry ids, so an operator can finish it.
   *
   * Only the caller's tenant partition moves (`tenantPartitionFilter`): that tenant's entries,
   * or without a tenant only platform-level ones. A rename re-keys one role, and must not re-key
   * the entries of each tenant's own role that happens to share the name.
   */
  async function moveAclEntriesToPrincipal(
    principalType: PrincipalType,
    fromPrincipalId: string,
    toPrincipalId: string,
    options?: { ids?: readonly string[] },
  ): Promise<string[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const source = {
      principalType,
      principalId: fromPrincipalId,
      ...tenantPartitionFilter('moveAclEntriesToPrincipal'),
    };
    const ids: Types.ObjectId[] = options?.ids
      ? options.ids.map((id) => new Types.ObjectId(id))
      : (await AclEntry.find(source).select('_id').lean<Array<{ _id: Types.ObjectId }>>()).map(
          ({ _id }) => _id,
        );
    if (ids.length === 0) {
      return [];
    }
    try {
      await AclEntry.updateMany(
        { ...source, _id: { $in: ids } },
        { $set: { principalId: toPrincipalId } },
      );
    } catch (error) {
      await AclEntry.updateMany(
        { principalType, principalId: toPrincipalId, _id: { $in: ids } },
        { $set: { principalId: fromPrincipalId } },
      ).catch((undoError: unknown) =>
        logger.error('[moveAclEntriesToPrincipal] undo after a failed move failed', {
          principalType,
          fromPrincipalId,
          toPrincipalId,
          entryIds: ids.map((id) => id.toString()).join(','),
          ...getSafeErrorFields(undoError),
        }),
      );
      throw error;
    }
    return ids.map((id) => id.toString());
  }

  /** Reject values JavaScript bit operations would truncate. Missing legacy fields mean zero. */
  function permissionMask(value: unknown): number {
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0x7fffffff) {
      throw new Error('Invalid permBits: expected a nonnegative 31-bit integer');
    }
    return value;
  }

  /** Pin nontransactional reads to the write authority, including explicit sessions. */
  async function readPermissionEntries(filter: Record<string, unknown>, session?: ClientSession) {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query = AclEntry.find(filter, null, session ? { session } : {}).sort({ _id: 1 });
    if (!session?.inTransaction()) query.read('primary');
    return query.lean();
  }

  /**
   * The single permission mutation primitive. One CAS changes bits and metadata
   * together. Retry only THIS document, never documents that already completed.
   * Deletion wins over a pending mutation: never retarget it to a replacement ACL.
   * Transaction conflicts and ambiguous write failures propagate to the caller;
   * only a definite zero-match result is retried here.
   */
  async function mutatePermissionEntry(
    initial: Awaited<ReturnType<typeof readPermissionEntries>>[number],
    identity: Record<string, unknown>,
    transform: (bits: number) => number,
    metadata: Record<string, unknown>,
    maxAttempts: number,
    session?: ClientSession,
  ): Promise<IAclEntry | null> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    let current: typeof initial | undefined = initial;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (current == null) return null;
      const observed = current.permBits;
      const permBits = permissionMask(transform(permissionMask(observed)));
      const guard: Record<string, unknown> = { ...identity, _id: current._id };
      // Bind the guard to the snapshot's role/audit state as well as its bits.
      for (const key of ['permBits', 'roleId', 'grantedBy', 'grantedAt']) {
        const value = (current as unknown as Record<string, unknown>)[key];
        guard[key] = value === undefined ? { $exists: false } : value;
      }
      const result = await bulkWriteAclEntries(
        [{ updateOne: { filter: guard, update: { $set: { ...metadata, permBits } } } }],
        session ? { session } : {},
      );
      if (result.matchedCount === 1) {
        return AclEntry.hydrate({ ...current, ...metadata, permBits });
      }
      [current] = await readPermissionEntries({ ...identity, _id: initial._id }, session);
    }
    if (current == null) return null;
    throw new Error(
      `Permission write conflict: permBits guard did not hold after ${maxAttempts} attempts`,
    );
  }

  /**
   * Process each observed ACL once, including duplicates. Completion is tracked
   * per document; a later failure may leave earlier writes committed on standalone
   * databases and reports that fact without replaying them. This is not a batch transaction.
   */
  async function replaceRoleBits(
    writes: RoleBitsWrite[],
    options?: { session?: ClientSession; maxAttempts?: number },
  ): Promise<{ upsertedWrites: Set<number> }> {
    const maxAttempts = permissionWriteAttemptsSchema.parse(options?.maxAttempts);
    const session = options?.session;
    const upsertedWrites = new Set<number>();
    let completedEntries = 0;
    try {
      for (const [index, write] of writes.entries()) {
        const roleOnly = permissionMask(write.roleBits) & RoleBits.OWNER;
        let existing = await readPermissionEntries(write.filter, session);
        if (existing.length === 0) {
          const result = await bulkWriteAclEntries(
            [
              {
                updateOne: {
                  filter: write.filter,
                  update: {
                    $setOnInsert: { ...write.insert, ...write.metadata, permBits: roleOnly },
                  },
                  upsert: true,
                },
              },
            ],
            session ? { session } : {},
          );
          if (result.upsertedCount === 1) {
            upsertedWrites.add(index);
            completedEntries++;
            continue;
          }
          // Another writer created this identity first. Read and mutate that row,
          // rather than claiming that a no-op identity upsert applied our role.
          existing = await readPermissionEntries(write.filter, session);
          if (existing.length === 0) throw new Error('ACL disappeared during role insertion');
        }
        for (const entry of existing) {
          const updated = await mutatePermissionEntry(
            entry,
            write.filter,
            (bits) => (bits & ~RoleBits.OWNER) | roleOnly,
            write.metadata,
            maxAttempts,
            session,
          );
          if (updated == null)
            throw new Error('ACL deleted during role update; permission was not recreated');
          completedEntries++;
        }
      }
      return { upsertedWrites };
    } catch (error) {
      // Preserve MongoDB error labels so the owner can retry/abort its transaction.
      if (error instanceof Error) {
        Object.assign(error, {
          completedEntries,
          transactional: session?.inTransaction() === true,
        });
        error.message += ` (${completedEntries} ACL writes completed before failure; transaction may roll back)`;
      }
      throw error;
    }
  }

  /**
   * Performs a bulk write operation on ACL entries.
   * @param ops - Array of bulk write operations
   * @param options - Optional query options (e.g., { session })
   */
  async function bulkWriteAclEntries(
    ops: AnyBulkWriteOperation[],
    options?: { session?: ClientSession },
  ): Promise<import('mongodb').BulkWriteResult> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return tenantSafeBulkWrite(AclEntry, ops as AnyBulkWriteOperation[], options || {});
  }

  /**
   * Finds all publicly accessible resource IDs for a given resource type.
   * See {@link permissionBitSupersets} for the Cosmos-compatible bit filter.
   * @param resourceType - The type of resource
   * @param requiredPermissions - Required permission bits
   * @param resourceIds - Optional candidate bound; see {@link findAccessibleResources}
   * @param readPrimary - Read from the primary; see {@link findAccessibleResources}
   */
  async function findPublicResourceIds(
    resourceType: ResourceType,
    requiredPermissions: number,
    resourceIds?: Types.ObjectId[],
    readPrimary = false,
  ): Promise<Types.ObjectId[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query = AclEntry.find({
      principalType: PrincipalType.PUBLIC,
      ...(resourceIds !== undefined && { resourceId: { $in: resourceIds } }),
      resourceType,
      permBits: { $in: permissionBitSupersets(requiredPermissions) },
      ...activeGrantFilter(),
    });
    if (readPrimary) {
      /** Cache builds must not capture a lagging secondary's pre-mutation state */
      query.read('primary');
    }
    return await query.distinct('resourceId');
  }

  /**
   * Runs an aggregation pipeline on the AclEntry collection.
   * @param pipeline - MongoDB aggregation pipeline stages
   */
  async function findSharedResourceIds(
    resourceType: ResourceType,
    resourceIds: readonly string[],
    ownerId: string,
    requiredBits?: number,
    readPrimary?: boolean,
  ): Promise<string[]> {
    const ids = resourceIds
      .filter((id) => OBJECT_ID_HEX.test(id))
      .map((id) => new Types.ObjectId(id));
    if (ids.length === 0 || !OBJECT_ID_HEX.test(ownerId)) {
      return [];
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const query = AclEntry.distinct('resourceId', {
      resourceType,
      resourceId: { $in: ids },
      $or: [
        { principalType: { $ne: PrincipalType.USER } },
        { principalId: { $ne: new Types.ObjectId(ownerId) } },
      ],
      ...(requiredBits != null && { permBits: { $in: permissionBitSupersets(requiredBits) } }),
      ...activeGrantFilter(),
    });
    if (readPrimary) {
      query.read('primary');
    }
    const shared = await query;
    return shared.map((id) => String(id));
  }

  async function aggregateAclEntries(pipeline: PipelineStage[]): Promise<unknown[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return AclEntry.aggregate(pipeline);
  }

  /**
   * Every ACL entry of a resource, joined with its access role label and the user or group it
   * grants to, for the sharing UI. Expired entries are kept: the dialog shows what is stored,
   * which a renewal of the share would reinstate.
   *
   * `$lookup` bypasses the tenant plugin, so the joined roles are filtered to the global
   * defaults (no `tenantId`), which tenant grants normally reference, and the entry tenant's own
   * copies. Filtered after the join because DocumentDB lacks the `let`/`pipeline` form. Joined
   * users and groups are not tenant-filtered here; callers check them against the request.
   */
  async function findResourcePermissionEntries(
    resourceType: ResourceType,
    resourceId: string | Types.ObjectId,
  ): Promise<ResourcePermissionEntry[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const hex = String(resourceId);
    const id = OBJECT_ID_HEX.test(hex) ? new Types.ObjectId(hex) : resourceId;
    return AclEntry.aggregate<ResourcePermissionEntry>([
      { $match: { resourceType, resourceId: id } },
      { $lookup: { from: 'accessroles', localField: 'roleId', foreignField: '_id', as: 'role' } },
      {
        $addFields: {
          role: {
            $filter: {
              input: '$role',
              as: 'r',
              cond: {
                $or: [
                  { $eq: [{ $ifNull: ['$$r.tenantId', null] }, null] },
                  { $eq: ['$$r.tenantId', { $ifNull: ['$tenantId', null] }] },
                ],
              },
            },
          },
        },
      },
      {
        $lookup: { from: 'users', localField: 'principalId', foreignField: '_id', as: 'userInfo' },
      },
      {
        $lookup: {
          from: 'groups',
          localField: 'principalId',
          foreignField: '_id',
          as: 'groupInfo',
        },
      },
      {
        $project: {
          principalType: 1,
          principalId: 1,
          permBits: 1,
          accessRoleId: { $arrayElemAt: ['$role.accessRoleId', 0] },
          userInfo: { $arrayElemAt: ['$userInfo', 0] },
          groupInfo: { $arrayElemAt: ['$groupInfo', 0] },
        },
      },
      {
        $project: {
          principalType: 1,
          principalId: 1,
          permBits: 1,
          accessRoleId: 1,
          ...JOINED_PROJECTION,
        },
      },
    ]);
  }

  async function findSlackBotPermissionEntries(
    resourceId: string,
  ): Promise<SlackBotPermissionEntry[]> {
    const entries = await findResourcePermissionEntries(ResourceType.SLACK_BOT, resourceId);
    return entries.map(({ _id, principalType, principalId, groupInfo }) => ({
      id: _id?.toString(),
      principalType,
      principalId: principalId?.toString(),
      ...(groupInfo && {
        groupInfo: {
          id: groupInfo._id.toString(),
          name: groupInfo.name,
          email: groupInfo.email,
          description: groupInfo.description,
          avatar: groupInfo.avatar,
          source: groupInfo.source,
          idOnTheSource: groupInfo.idOnTheSource,
        },
      }),
    }));
  }

  /**
   * The earliest user owner of each resource, keyed by stringified resource id.
   * An ownership transfer grants a second owner entry before revoking the first, and a
   * revocation that fails leaves both behind, so the earliest `(grantedAt, createdAt, _id)`
   * entry is the one that decides the resource's public author — the same tie-break the
   * marketplace's author sort applies inside its own aggregation (`agent.ts`).
   */
  async function getFirstOwnerIdsByResource(
    resourceType: ResourceType,
    resourceIds: Array<string | Types.ObjectId>,
  ): Promise<Map<string, string>> {
    /* `$match` inside an aggregation does no schema casting, so a caller that passes
       stringified ids — the shape every module outside data-schemas uses — would match
       nothing at all rather than fail loudly. */
    const matchIds: Types.ObjectId[] = [];
    for (const id of resourceIds) {
      if (typeof id !== 'string') {
        matchIds.push(id);
      } else if (OBJECT_ID_HEX.test(id)) {
        matchIds.push(new Types.ObjectId(id));
      }
    }
    if (matchIds.length === 0) {
      return new Map();
    }
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const entries = (await AclEntry.aggregate([
      {
        $match: {
          resourceType,
          resourceId: { $in: matchIds },
          principalType: PrincipalType.USER,
          permBits: { $in: [...OWNER_ACL_PERMISSION_BIT_SUPERSETS] },
        },
      },
      { $sort: { grantedAt: 1, createdAt: 1, _id: 1 } },
      { $group: { _id: '$resourceId', principalId: { $first: '$principalId' } } },
    ])) as Array<{ _id?: Types.ObjectId | string; principalId?: Types.ObjectId | string }>;
    const owners = new Map<string, string>();
    for (const entry of entries) {
      const resourceId = entry?._id?.toString();
      const ownerId = entry?.principalId?.toString();
      if (resourceId && ownerId) {
        owners.set(resourceId, ownerId);
      }
    }
    return owners;
  }

  /**
   * Returns resource IDs solely owned by the given user (no other principals
   * hold DELETE on the same resource). Handles both single and array resource types.
   * See {@link permissionBitSupersets} for the Cosmos-compatible bit filter.
   */
  async function getSoleOwnedResourceIds(
    userObjectId: Types.ObjectId,
    resourceTypes: ResourceType | ResourceType[],
  ): Promise<Types.ObjectId[]> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    const types = Array.isArray(resourceTypes) ? resourceTypes : [resourceTypes];
    const deleteSupersets = permissionBitSupersets(PermissionBits.DELETE);

    const ownedEntries = await AclEntry.find({
      principalType: PrincipalType.USER,
      principalId: userObjectId,
      resourceType: { $in: types },
      permBits: { $in: deleteSupersets },
    })
      .select('resourceId')
      .lean();

    if (ownedEntries.length === 0) {
      return [];
    }

    const ownedIds = ownedEntries.map((e) => e.resourceId);

    const otherOwners = await AclEntry.aggregate([
      {
        $match: {
          resourceType: { $in: types },
          resourceId: { $in: ownedIds },
          permBits: { $in: deleteSupersets },
          $or: [
            { principalId: { $ne: userObjectId } },
            { principalType: { $ne: PrincipalType.USER } },
          ],
        },
      },
      { $group: { _id: '$resourceId' } },
    ]);

    const multiOwnerIds = new Set(
      otherOwners.map((doc: { _id: Types.ObjectId }) => doc._id.toString()),
    );
    return ownedIds.filter((id) => !multiOwnerIds.has(id.toString()));
  }

  /**
   * Removes the ACL entries of the given shared links. `keepUser` spares that user's own entries,
   * the owner grants, which still name the links once their rows are gone.
   */
  async function deleteSharedLinkAclEntries(
    resourceIds: string[],
    keepUser?: string,
  ): Promise<DeleteResult> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    return AclEntry.deleteMany({
      resourceType: ResourceType.SHARED_LINK,
      resourceId: { $in: resourceIds },
      ...(keepUser && {
        $nor: [{ principalType: PrincipalType.USER, principalId: new Types.ObjectId(keepUser) }],
      }),
    });
  }

  async function updateSharedLinkAclExpiration(
    resourceId: string,
    expiredAt: Date | null,
  ): Promise<void> {
    const AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
    await AclEntry.updateMany(
      { resourceType: ResourceType.SHARED_LINK, resourceId },
      expiredAt instanceof Date ? { $set: { expiredAt } } : { $unset: { expiredAt: 1 } },
    );
  }

  return {
    deleteSharedLinkAclEntries,
    updateSharedLinkAclExpiration,
    findEntriesByResource,
    findEntriesByPrincipalsAndResource,
    hasPermission,
    getAgentPermissionBits(principals, resourceId) {
      // The mixed ACL field stores users and groups as ObjectIds, roles as strings.
      return getEffectivePermissions(
        principals.map(({ principalType, principalId }) => ({
          principalType,
          principalId:
            principalId == null ? undefined : normalizePrincipalId(principalId, principalType),
        })),
        ResourceType.AGENT,
        resourceId,
      );
    },
    getEffectivePermissions,
    getEffectivePermissionsForResources,
    grantPermission,
    modifyPermissionBits,
    findAccessibleResources,
    deleteAclEntriesForUser,
    deleteAclEntries,
    revokePermission,
    deletePrincipalAclEntries,
    replaceRoleBits,
    bulkWriteAclEntries,
    findPublicResourceIds,
    findSharedResourceIds,
    aggregateAclEntries,
    findResourcePermissionEntries,
    findSlackBotPermissionEntries,
    getFirstOwnerIdsByResource,
    getSoleOwnedResourceIds,
    moveAclEntriesToPrincipal,
  };
}

export type AclEntryMethods = ReturnType<typeof createAclEntryMethods>;
