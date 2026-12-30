import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { PluginMethods, AllMethods } from '@librechat/data-schemas';
import type { AgentPlugin } from 'librechat-data-provider';
import type { CheckAccessParams } from '~/middleware/access';
import type { StoredPackage } from './packages';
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
    Pick<AllMethods, 'getUserById'>;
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
   * Each of these in the version its number stands for, by `pluginKey`. One that this person
   * may not have, or that is gone, is missing.
   */
  findAgreed: (userId: string, plugins: readonly AgentPlugin[]) => Promise<AgreedPlugins>;
}

export type AgreedPlugins = ReadonlyMap<string, StoredPackage>;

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
    return [...(await resolve(user, installs)).values()];
  }

  async function resolve(
    user: PluginUser,
    wanted: readonly AgentPlugin[],
  ): Promise<Map<string, StoredPackage>> {
    if (wanted.length === 0) {
      return new Map();
    }
    const [found, viewable] = await Promise.all([
      db.getPlugins([...new Set(wanted.map(({ id }) => id))]),
      deps.findAccessibleResources({
        ...user,
        resourceType: ResourceType.PLUGIN,
        requiredPermissions: PermissionBits.VIEW,
      }),
    ]);
    const visible = new Set(viewable.map(String));
    const plugins = found.filter(({ pluginId }) => visible.has(pluginId));
    const current = await db.getCurrentPluginVersions(plugins);
    const versions = await Promise.all(
      plugins.flatMap((plugin) => {
        const latest = current.get(plugin.pluginId);
        const { owner, name, displayName } = plugin;
        const numbers = wanted.flatMap(({ id, version }) =>
          id === plugin.pluginId ? [version] : [],
        );
        return [...new Set(numbers)].map(async (agreed): Promise<[string, StoredPackage][]> => {
          const key = pluginKey({ id: plugin.pluginId, version: agreed });
          if (latest && latest.since <= agreed) {
            return [[key, { ...latest, owner, name, displayName }]];
          }
          const earlier = await db.getAgreedPluginVersion(plugin, agreed);
          if (!earlier) {
            return [];
          }
          const { contents: _contents, grants: _grants, ...version } = earlier;
          return [[key, { ...version, owner, name, displayName }]];
        });
      }),
    );
    return new Map(versions.flat());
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
    userId: string,
    plugins: readonly AgentPlugin[],
  ): Promise<AgreedPlugins> {
    const stored = await db.getUserById(userId, 'role idOnTheSource');
    if (!stored) {
      return new Map();
    }
    const { role = null, idOnTheSource = null } = stored;
    const user = { userId, role, idOnTheSource };
    return (await mayUse(user)) ? orNone(new Map(), () => resolve(user, plugins)) : new Map();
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
