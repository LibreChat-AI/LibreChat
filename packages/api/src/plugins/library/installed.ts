import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { PluginMethods, AllMethods, AppConfig } from '@librechat/data-schemas';
import type { AgentPlugin } from 'librechat-data-provider';
import type { CheckAccessParams } from '~/middleware/access';
import type { StoredPackage } from './packages';
import { getLookupConcurrency } from '~/utils/concurrency';
import { mapWithConcurrency } from '~/utils/promise';
import { checkAccess } from '~/middleware/access';
import { hasCode } from './packages';

export interface PluginUser {
  userId: string;
  /** Read from the database if it is left out. */
  role?: string | null;
  idOnTheSource?: string | null;
}

export interface InstalledPluginsDeps {
  db: Pick<
    PluginMethods,
    'listPluginInstalls' | 'getPlugins' | 'getCurrentPluginVersions' | 'getAgreedPluginVersion'
  > &
    Pick<AllMethods, 'getUserById' | 'findUsers'>;
  /** Holds how many people's access is looked up at the same time. */
  loadConfig: () => Promise<AppConfig | undefined>;
  getRoleByName: CheckAccessParams['getRoleByName'];
  findAccessibleResources: (
    params: PluginUser & { resourceType: ResourceType; requiredPermissions: number },
  ) => Promise<{ toString(): string }[]>;
  logger: { warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

export interface FindPluginsOptions {
  /** Also the plugins in the person's list that are switched off. */
  withOff?: boolean;
  /** What the person's role has to allow besides plugins. */
  uses?: PermissionTypes;
}

/** The plugins a person has switched on, in the versions they agreed to. */
export type FindInstalledPlugins = (
  user: PluginUser,
  options?: FindPluginsOptions,
) => Promise<StoredPackage[]>;

export interface PluginFinder {
  findInstalled: FindInstalledPlugins;
  /** Whether the person's role allows plugins and all of `uses`. */
  mayUse: (user: PluginUser, ...uses: PermissionTypes[]) => Promise<boolean>;
  /**
   * What each of these people, by id, has of the plugins behind it: each in the version its
   * number stands for, by `pluginKey`. One that the person may not have, or that is gone, is
   * missing.
   */
  findAgreed: (
    wanted: ReadonlyMap<string, readonly AgentPlugin[]>,
  ) => Promise<ReadonlyMap<string, AgreedPlugins>>;
}

export type AgreedPlugins = ReadonlyMap<string, StoredPackage>;

interface PluginRequest {
  user: PluginUser;
  wanted: readonly AgentPlugin[];
}

export const pluginKey = ({ id, version }: AgentPlugin): string => `${id}:${version}`;

const COLLECTIONS = ['plugins', 'pluginversions', 'plugininstalls'] as const;

/** MongoDB's answer to a login that may not read a collection, as before its rights are renewed. */
const isRefused = (error: unknown): boolean => hasCode(error, 13);

/**
 * The only place that reads the database for a run. Whoever asks for the same person while an
 * answer is on its way gets that one.
 */
export function createPluginFinder(deps: InstalledPluginsDeps): PluginFinder {
  const { db, logger } = deps;
  let isMissingRights = false;

  async function findVersions(
    user: PluginUser,
    { withOff = false }: FindPluginsOptions = {},
  ): Promise<StoredPackage[]> {
    const installs = (await db.listPluginInstalls(user.userId))
      .filter(({ enabled }) => enabled || withOff)
      .map(({ pluginId, version }) => ({ id: pluginId, version }));
    const [versions] = await resolveAll([{ user, wanted: installs }]);
    return [...versions.values()];
  }

  /**
   * What each of these people gets of the plugins they want. Plugins and versions are read once
   * for all of them. Only the access is looked up for each, a few at a time.
   */
  async function resolveAll(requests: readonly PluginRequest[]): Promise<AgreedPlugins[]> {
    const ids = new Set(requests.flatMap(({ wanted }) => wanted.map(({ id }) => id)));
    if (ids.size === 0) {
      return requests.map(() => new Map());
    }
    const lookups =
      requests.length > 1
        ? getLookupConcurrency(await deps.loadConfig(), 'permissionPrincipalLookups')
        : 1;
    const [found, viewable] = await Promise.all([
      db.getPlugins([...ids]),
      mapWithConcurrency(requests, lookups, async ({ user }) => {
        const visible = await deps.findAccessibleResources({
          ...user,
          resourceType: ResourceType.PLUGIN,
          requiredPermissions: PermissionBits.VIEW,
        });
        return new Set(visible.map(String));
      }),
    ]);
    const allowed = requests.map(({ wanted }, index) =>
      wanted.filter(({ id }) => viewable[index].has(id)),
    );
    const agreed = new Map(allowed.flat().map((plugin) => [pluginKey(plugin), plugin]));
    const numbers = new Map<string, number[]>();
    for (const { id, version } of agreed.values()) {
      numbers.set(id, [...(numbers.get(id) ?? []), version]);
    }
    const plugins = found.filter(({ pluginId }) => numbers.has(pluginId));
    const current = await db.getCurrentPluginVersions(plugins);
    const versions = await Promise.all(
      plugins.flatMap((plugin) =>
        (numbers.get(plugin.pluginId) ?? []).map(
          async (number): Promise<[string, StoredPackage][]> => {
            const { pluginId, owner, name, displayName } = plugin;
            const key = pluginKey({ id: pluginId, version: number });
            const latest = current.get(pluginId);
            if (latest && latest.since <= number) {
              return [[key, { ...latest, owner, name, displayName }]];
            }
            const earlier = await db.getAgreedPluginVersion(plugin, number);
            if (!earlier) {
              return [];
            }
            const { contents: _contents, grants: _grants, servers: _servers, ...version } = earlier;
            return [[key, { ...version, owner, name, displayName }]];
          },
        ),
      ),
    );
    const packages = new Map(versions.flat());
    return allowed.map(
      (theirs) =>
        new Map(
          theirs.flatMap((plugin): [string, StoredPackage][] => {
            const stored = packages.get(pluginKey(plugin));
            return stored ? [[pluginKey(plugin), stored]] : [];
          }),
        ),
    );
  }

  const pending = new Map<string, Promise<StoredPackage[]>>();
  function shareVersions(user: PluginUser, { withOff }: FindPluginsOptions) {
    const key = JSON.stringify([user.userId, user.role, user.idOnTheSource, withOff === true]);
    const running = pending.get(key);
    if (running) {
      return running;
    }
    const versions = findVersions(user, { withOff }).finally(() => pending.delete(key));
    pending.set(key, versions);
    return versions;
  }

  /** Plugins are left out, and nothing else fails, while the login may not read them. */
  async function orNone<T>(none: T, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!isRefused(error)) {
        throw error;
      }
      if (!isMissingRights) {
        isMissingRights = true;
        logger.warn(
          `[plugins] Plugins people added are left out of runs: the database login of this process may not read ${COLLECTIONS.join(', ')}. Renew its rights.`,
        );
      }
      return none;
    }
  }

  async function mayUse(
    { userId, role: known }: PluginUser,
    ...uses: PermissionTypes[]
  ): Promise<boolean> {
    const role = known === undefined ? (await db.getUserById(userId, 'role'))?.role : known;
    for (const permissionType of [PermissionTypes.PLUGINS, ...uses]) {
      const isAllowed = await checkAccess({
        user: { id: userId, role: role ?? undefined },
        permissionType,
        permissions: [Permissions.USE],
        getRoleByName: deps.getRoleByName,
      });
      if (!isAllowed) {
        return false;
      }
    }
    return true;
  }

  async function findAgreed(
    wanted: ReadonlyMap<string, readonly AgentPlugin[]>,
  ): Promise<ReadonlyMap<string, AgreedPlugins>> {
    if (wanted.size === 0) {
      return new Map();
    }
    const users = (
      await db.findUsers({ _id: { $in: [...wanted.keys()] } }, 'role idOnTheSource')
    ).map(({ _id, role = null, idOnTheSource = null }): PluginUser & { role: string | null } => ({
      userId: _id.toString(),
      role,
      idOnTheSource,
    }));
    const roles = new Map(users.map((user) => [user.role, user]));
    const allowed = new Set(
      (
        await Promise.all(
          [...roles.values()].map(async (user) => ((await mayUse(user)) ? [user.role] : [])),
        )
      ).flat(),
    );
    const requests = users
      .filter(({ role }) => allowed.has(role))
      .map((user) => ({ user, wanted: wanted.get(user.userId) ?? [] }));
    const agreed = await orNone([], () => resolveAll(requests));
    return new Map(agreed.map((plugins, index) => [requests[index].user.userId, plugins]));
  }

  return {
    mayUse,
    findAgreed,
    findInstalled: async (user, options = {}) => {
      const role =
        user.role === undefined ? (await db.getUserById(user.userId, 'role'))?.role : user.role;
      const known = { ...user, role: role ?? null };
      return (await mayUse(known, ...(options.uses ? [options.uses] : [])))
        ? orNone([], () => shareVersions(known, options))
        : [];
    },
  };
}
