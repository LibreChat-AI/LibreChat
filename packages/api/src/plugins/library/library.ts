import type { InstalledPluginsDeps, PluginUser } from './installed';
import type { FindPluginServers, PluginServer } from './servers';
import type { DeploymentSkill } from '~/skills/deployment';
import type { PackageCacheDeps } from './packages';
import type { PluginSkills } from './skills';
import { createPluginServers, readServers } from './servers';
import { createPluginSkills, readSkills } from './skills';
import { createInstalledPlugins } from './installed';
import { createPackageCache } from './packages';

export interface PluginLibraryDeps<TId>
  extends InstalledPluginsDeps,
    Pick<PackageCacheDeps<never>, 'store' | 'loadConfig'> {
  /** An id as the caller's database has it. */
  toId: (id: string) => TId;
}

export interface PluginLibrary<TId> extends PluginSkills<TId> {
  findServers: FindPluginServers;
  findServerNames: (user: PluginUser) => Promise<string[]>;
}

interface PackageParts {
  skills: ReadonlyMap<string, DeploymentSkill>;
  servers: readonly PluginServer[];
}

/** What runs get from the plugins people added. Each process has one, with one set of packages. */
export function createPluginLibrary<TId>(deps: PluginLibraryDeps<TId>): PluginLibrary<TId> {
  const { store, loadConfig, logger, toId } = deps;
  const findPlugins = createInstalledPlugins(deps);
  const packages = createPackageCache<PackageParts>({
    store,
    loadConfig,
    read: async (root, stored) => {
      const [{ value: skills, sizes }, servers] = await Promise.all([
        readSkills(root, stored),
        readServers(root, stored),
      ]);
      return { sizes, value: { skills, servers } };
    },
  });
  const findServers = createPluginServers({ findPlugins, packages, logger });
  return {
    ...createPluginSkills({ findPlugins, packages, logger, toId }),
    findServers,
    findServerNames: async (user) => Object.keys(await findServers(user)),
  };
}
