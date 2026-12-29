import {
  Permissions,
  ResourceType,
  PermissionBits,
  PermissionTypes,
} from 'librechat-data-provider';
import type { PluginMethods, AllMethods } from '@librechat/data-schemas';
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

const COLLECTIONS = ['plugins', 'pluginversions', 'plugininstalls'] as const;

/** MongoDB's answer to a login that may not read a collection, as before its rights are renewed. */
const isRefused = (error: unknown): boolean => hasCode(error, 13);

/**
 * The only place that reads the database for a run. Whoever asks for the same person while an
 * answer is on its way gets that one.
 */
export function createInstalledPlugins(deps: InstalledPluginsDeps): FindInstalledPlugins {
  const { db, logger } = deps;
  let isMissingRights = false;

  async function findVersions(
    user: PluginUser,
    { withOff = false }: FindPluginsOptions = {},
  ): Promise<StoredPackage[]> {
    const installs = new Map(
      (await db.listPluginInstalls(user.userId))
        .filter(({ enabled }) => enabled || withOff)
        .map(({ pluginId, version }) => [pluginId, version]),
    );
    if (installs.size === 0) {
      return [];
    }
    const [found, viewable] = await Promise.all([
      db.getPlugins([...installs.keys()]),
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
      plugins.map(async (plugin): Promise<StoredPackage[]> => {
        const agreed = installs.get(plugin.pluginId) ?? 0;
        const latest = current.get(plugin.pluginId);
        const { owner, name, displayName } = plugin;
        if (latest && latest.since <= agreed) {
          return [{ ...latest, owner, name, displayName }];
        }
        const earlier = await db.getAgreedPluginVersion(plugin, agreed);
        if (!earlier) {
          return [];
        }
        const { contents: _contents, grants: _grants, ...version } = earlier;
        return [{ ...version, owner, name, displayName }];
      }),
    );
    return versions.flat();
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

  return async (user, options = {}) => {
    const { userId } = user;
    const role = user.role === undefined ? (await db.getUserById(userId, 'role'))?.role : user.role;
    const mayUse = (permissionType: PermissionTypes) =>
      checkAccess({
        user: { id: userId, role: role ?? undefined },
        permissionType,
        permissions: [Permissions.USE],
        getRoleByName: deps.getRoleByName,
      });
    const { uses } = options;
    if (!(await mayUse(PermissionTypes.PLUGINS)) || (uses && !(await mayUse(uses)))) {
      return [];
    }
    try {
      return await shareVersions({ ...user, role: role ?? null }, options);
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
      return [];
    }
  };
}
