import { Types } from 'mongoose';
import { logger, tenantStorage, ResourceCapabilityMap } from '@librechat/data-schemas';
import {
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
} from 'librechat-data-provider';
import type { Connection, ConnectionAccess } from 'librechat-data-provider';
import type { SystemCapability } from '@librechat/data-schemas';
import { getRunSecrets } from '../host/context';

/** Who asks to use a connection: a subscription's owner, or the caller of a route. */
export interface SharingUser {
  id: string;
  role?: string;
  tenantId?: string;
}

/** A connection nobody owns yet, with the user who made it. */
export interface Unowned {
  resourceId: string;
  createdBy: string;
  tenantId?: string;
  /**
   * The connection's kind. A `github_token` connection is someone's own credential: its first
   * owner is who added it, and it is shared with nobody else until they share it.
   */
  kind?: Connection['kind'];
}

export interface ConnectionSharingDeps {
  /** An access role by id: the permission bits a grant of it carries. */
  findRoleByIdentifier: (
    accessRoleId: string,
  ) => Promise<{ _id: unknown; permBits: number; resourceType: string } | null>;
  /** The ACL store's own grant; `uniqueEntry` makes concurrent grants write one entry. */
  grantPermission: (
    principalType: PrincipalType,
    principalId: string | null,
    resourceType: ResourceType,
    resourceId: string,
    permBits: number,
    grantedBy?: string,
    session?: undefined,
    roleId?: unknown,
    expiredAt?: undefined,
    uniqueEntry?: boolean,
  ) => Promise<unknown>;
  /** Whether the user holds these bits on the resource, through any of their principals. */
  checkPermission: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceId: string;
    requiredPermission: PermissionBits;
  }) => Promise<boolean>;
  /** Whether the user's role holds a system capability: `manage:events` uses every connection. */
  hasCapability: (user: SharingUser, capability: SystemCapability) => Promise<boolean>;
  /** The caller's permission bits on each of these resources, in one read. */
  permissionsMap?: (params: {
    userId: string;
    role?: string;
    resourceType: ResourceType;
    resourceIds: string[];
  }) => Promise<Map<string, number>>;
  /** Users' display names by id, for the owners a list shows. */
  names?: (ids: string[]) => Promise<Map<string, string>>;
  /** The connections never adopted yet, of every tenant, or of these ids only. */
  unowned: (resourceIds?: string[]) => Promise<Unowned[]>;
  /** Claims a connection's adoption; true for the one caller allowed to write its grants. */
  claim: (resourceId: string) => Promise<boolean>;
  /** Completes a claim once its grants are written. */
  adopted: (resourceId: string) => Promise<void>;
  /** Takes back a claim whose grants failed, so it is adopted again later. */
  release: (resourceId: string) => Promise<void>;
  /** The user each connection's current owner entry names, by resource id. */
  owners: (resourceIds: string[]) => Promise<Map<string, string>>;
  /** Removes every ACL entry of a resource, for a connection that was removed. */
  removeAllPermissions: (params: {
    resourceType: ResourceType;
    resourceId: string;
  }) => Promise<unknown>;
  /** How long a yes is reused, in seconds; 0 asks every time. Default 60. */
  ttlSeconds?: () => Promise<number | undefined>;
  now?: () => number;
}

export interface ConnectionSharing {
  /**
   * Gives a connection that nobody owns its first owner, the user who made it, and lets
   * everyone in its tenant use it: what every connection allowed before connections were
   * shared. A connection already owned is left as its owner shared it.
   */
  adopt: (connection: Pick<Connection, 'resourceId'>) => Promise<void>;
  /**
   * Adopts a connection just bound or added, without failing what made it: one left unadopted
   * by a failure is adopted at the next start, or when its use is first refused.
   */
  welcome: (connection: Pick<Connection, 'resourceId' | 'createdBy'>) => Promise<void>;
  /** Removes a removed connection's ACL entries. A failure leaves only inert entries. */
  forget: (connection: Pick<Connection, 'resourceId'>) => Promise<void>;
  /** Adopts every connection, in every tenant, that nobody owns yet. Returns how many. */
  migrate: () => Promise<number>;
  /** Whether the user may use the connection: subscribe or watch through it, or run from it. */
  usable: (
    connection: Pick<Connection, 'resourceId'>,
    user: SharingUser,
    mode?: 'preview' | 'follow',
  ) => Promise<boolean>;
  /** Which connection ACL resources the caller can read now, without the execution cache. */
  visible: (resourceIds: string[], user: SharingUser) => Promise<ReadonlySet<string>>;
  /**
   * What the user may do with each connection, with its owner, in list order: `null` for one
   * not shared with them, which a list leaves out. A holder of `manage:events` holds all.
   */
  describe: (
    connections: Array<Pick<Connection, 'resourceId' | 'createdBy'>>,
    user: SharingUser,
  ) => Promise<Array<ConnectionAccess | null>>;
}

/** Every bit a connection's owner holds: use, edit, remove and share. */
const ALL =
  PermissionBits.VIEW | PermissionBits.EDIT | PermissionBits.DELETE | PermissionBits.SHARE;

/** Answers reused at most; the oldest is dropped first. */
const CAPACITY = 10_000;
const DEFAULT_TTL_SECONDS = 60;

/**
 * Connections as shared credentials: each has an owner in the access control list, and only
 * users it is shared with may use it. A subscription's owner is asked about when it is saved
 * and again for each delivery, so a share taken back stops its runs within the reuse window.
 */
export function createConnectionSharing(deps: ConnectionSharingDeps): ConnectionSharing {
  const now = deps.now ?? Date.now;
  const held = new Map<string, number>();

  async function grants(item: Unowned): Promise<void> {
    const own = getRunSecrets()?.own;
    if (own) return own({ type: ResourceType.EVENT_CONNECTION, id: item.resourceId });
    // One replica adopts a connection: whoever claims it. Another that read it as unadopted
    // a moment earlier writes nothing, so it cannot undo a share narrowed since.
    if (!(await deps.claim(item.resourceId))) return;
    try {
      await write(item);
    } catch (error) {
      await deps.release(item.resourceId).catch((failed: unknown) =>
        // An unreleased claim lapses with its lease, and the connection is adopted then.
        logger.warn('[events] an adoption claim could not be released', {
          error: failed instanceof Error ? failed.name : 'unknown',
        }),
      );
      throw error;
    }
    // Only now is it adopted for good: a replica that stops before this leaves a claim that
    // lapses, so the connection is adopted again rather than left without its grants.
    await deps.adopted(item.resourceId);
  }

  async function write(item: Unowned): Promise<void> {
    const [owner, viewer] = await Promise.all([
      deps.findRoleByIdentifier(AccessRoleIds.EVENT_CONNECTION_OWNER),
      deps.findRoleByIdentifier(AccessRoleIds.EVENT_CONNECTION_VIEWER),
    ]);
    if (!owner || !viewer) throw new Error('Connection access roles are not seeded');
    const person = Types.ObjectId.isValid(item.createdBy) ? item.createdBy : undefined;
    // A connection the deployment holds is everyone's to use, as before connections were
    // shared credentials. A person's own token is theirs alone until they share it.
    const personal = item.kind === 'github_token';
    const writes: Promise<unknown>[] = personal
      ? []
      : [
          deps.grantPermission(
            PrincipalType.PUBLIC,
            null,
            ResourceType.EVENT_CONNECTION,
            item.resourceId,
            viewer.permBits,
            person,
            undefined,
            viewer._id,
            undefined,
            true,
          ),
        ];
    // A connection made by something other than a user keeps no owner: only holders of
    // `manage:events` can then edit or share it.
    if (person)
      writes.push(
        deps.grantPermission(
          PrincipalType.USER,
          person,
          ResourceType.EVENT_CONNECTION,
          item.resourceId,
          owner.permBits,
          person,
          undefined,
          owner._id,
          undefined,
          true,
        ),
      );
    await Promise.all(writes);
  }

  async function adopt(connection: Pick<Connection, 'resourceId'>): Promise<void> {
    if (!connection.resourceId) return;
    const [item] = await deps.unowned([connection.resourceId]);
    if (item) await tenantStorage.run({ tenantId: item.tenantId }, async () => grants(item));
  }

  async function welcome(connection: Pick<Connection, 'resourceId' | 'createdBy'>): Promise<void> {
    await adopt(connection).catch((error: unknown) =>
      logger.warn('[events] a new connection could not be given its owner yet', {
        error: error instanceof Error ? error.name : 'unknown',
      }),
    );
  }

  async function forget(connection: Pick<Connection, 'resourceId'>): Promise<void> {
    if (!connection.resourceId) return;
    held.clear();
    await deps
      .removeAllPermissions({
        resourceType: ResourceType.EVENT_CONNECTION,
        resourceId: connection.resourceId,
      })
      .catch((error: unknown) =>
        logger.warn('[events] a removed connection kept its access entries', {
          error: error instanceof Error ? error.name : 'unknown',
        }),
      );
  }

  async function migrate(): Promise<number> {
    const items = await deps.unowned();
    for (const item of items) {
      // Each grant is written in its connection's own tenant.
      await tenantStorage.run({ tenantId: item.tenantId }, async () => grants(item));
    }
    if (items.length > 0)
      logger.info(`[events] gave ${items.length} connection(s) an owner and shared them`);
    return items.length;
  }

  const keep = (key: string, ttlMs: number): void => {
    if (ttlMs <= 0) return;
    held.delete(key);
    if (held.size >= CAPACITY) {
      const oldest = held.keys().next();
      if (!oldest.done) held.delete(oldest.value);
    }
    held.set(key, now() + ttlMs);
  };

  async function usable(
    connection: Pick<Connection, 'resourceId'>,
    user: SharingUser,
    mode?: 'preview' | 'follow',
  ): Promise<boolean> {
    const resourceId = connection.resourceId;
    if (!resourceId || !user.id) return false;
    const key = `${user.tenantId ?? ''}\n${user.id}\n${resourceId}`;
    // A follow checks the share on both sides of the approval, even inside the delivery TTL.
    if (!mode) {
      const until = held.get(key);
      if (until != null && until > now()) return true;
      held.delete(key);
    }
    const capability = ResourceCapabilityMap[ResourceType.EVENT_CONNECTION];
    const bypass = await deps.hasCapability(user, capability).catch((error: unknown) => {
      logger.warn('[events] connection capability check failed, denying bypass', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    });
    const check = () =>
      deps.checkPermission({
        userId: user.id,
        role: user.role,
        resourceType: ResourceType.EVENT_CONNECTION,
        resourceId,
        requiredPermission: PermissionBits.VIEW,
      });
    let allowed = bypass || (await check());
    if (mode === 'preview') {
      if (allowed) return true;
      // Mirror the initial grants of an older connection without claiming or adopting it.
      const [item] = await deps.unowned([resourceId]);
      return (
        item != null &&
        item.tenantId === user.tenantId &&
        (item.kind !== 'github_token' ||
          (Types.ObjectId.isValid(item.createdBy) && item.createdBy === user.id))
      );
    }
    if (!allowed) {
      // A connection a replica on an earlier release bound has no owner yet: it is adopted
      // here, as the startup migration would, and asked about again.
      const [item] = await deps.unowned([resourceId]);
      if (item) {
        await grants(item);
        allowed = await check();
      }
    }
    // Only a yes is reused: a share given is seen at once, one taken back within the window.
    if (allowed) keep(key, ((await deps.ttlSeconds?.()) ?? DEFAULT_TTL_SECONDS) * 1000);
    return allowed;
  }

  async function permissions(resourceIds: string[], user: SharingUser) {
    if (resourceIds.length === 0 || !user.id) return new Map<string, number>();
    const resourceType = ResourceType.EVENT_CONNECTION;
    const capability = ResourceCapabilityMap[resourceType];
    const [manager, bits] = await Promise.all([
      deps.hasCapability(user, capability).catch(() => false),
      deps.permissionsMap?.({ userId: user.id, role: user.role, resourceType, resourceIds }) ??
        Promise.resolve(new Map<string, number>()),
    ]);
    return manager ? new Map(resourceIds.map((id) => [id, ALL])) : bits;
  }

  async function visible(resourceIds: string[], user: SharingUser): Promise<ReadonlySet<string>> {
    if (!user.id) return new Set();
    const bits = await permissions(resourceIds, user);
    const allowed = new Set<string>();
    const denied: string[] = [];
    for (const id of resourceIds) {
      if (((bits.get(id) ?? 0) & PermissionBits.VIEW) !== 0) allowed.add(id);
      else denied.push(id);
    }
    if (denied.length === 0) return allowed;

    // Older replicas can still create connections without grants during a rolling upgrade.
    const items = await deps.unowned(denied);
    if (items.length === 0) return allowed;
    for (const item of items)
      await tenantStorage.run({ tenantId: item.tenantId }, () => grants(item));
    const refreshed = await permissions(
      items.map(({ resourceId }) => resourceId),
      user,
    );
    for (const [id, permission] of refreshed) {
      if ((permission & PermissionBits.VIEW) !== 0) allowed.add(id);
    }
    return allowed;
  }

  async function describe(
    connections: Array<Pick<Connection, 'resourceId' | 'createdBy'>>,
    user: SharingUser,
  ): Promise<Array<ConnectionAccess | null>> {
    const ids = connections.flatMap((connection) =>
      connection.resourceId ? [connection.resourceId] : [],
    );
    const [bits, owners] = await Promise.all([permissions(ids, user), deps.owners(ids)]);
    const names =
      deps.names && owners.size > 0
        ? await deps.names([...new Set(owners.values())]).catch(() => new Map<string, string>())
        : new Map<string, string>();
    return connections.map((connection) => {
      if (!connection.resourceId) return null;
      const permissions = bits.get(connection.resourceId) ?? 0;
      if ((permissions & PermissionBits.VIEW) === 0) return null;
      // The owner is whoever the ACL says owns it now, which a transfer changes; none is named
      // for a connection its owner was deleted from.
      const owner = owners.get(connection.resourceId);
      const name = owner != null ? names.get(owner) : undefined;
      return {
        resourceId: connection.resourceId,
        ...(owner != null && { owner: { id: owner, ...(name != null && { name }) } }),
        permissions,
      };
    });
  }

  return { adopt, welcome, forget, migrate, usable, visible, describe };
}
