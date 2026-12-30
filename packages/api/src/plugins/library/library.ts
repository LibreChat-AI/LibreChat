import type { AgentMethods } from '@librechat/data-schemas';
import type { InstalledPluginsDeps, PluginUser } from './installed';
import type { PluginServer, PluginServers } from './servers';
import type { DeploymentSkill } from '~/skills/deployment';
import type { PackageCacheDeps } from './packages';
import type { AgentPlugins } from './agents';
import type { PluginSkills } from './skills';
import { createAgentFinder, createAgentPlugins } from './agents';
import { createPluginServers, readServers } from './servers';
import { createPluginSkills, readSkills } from './skills';
import { createPluginFinder } from './installed';
import { createPackageCache } from './packages';

export interface PluginLibraryDeps<TId>
  extends InstalledPluginsDeps,
    Pick<PackageCacheDeps<never>, 'store' | 'loadConfig'> {
  db: InstalledPluginsDeps['db'] & Pick<AgentMethods, 'getAgentsWithPlugins'>;
  /** An id as the caller's database has it. */
  toId: (id: string) => TId;
}

export interface PluginLibrary<TId>
  extends Omit<PluginSkills<TId>, 'listSkillIds' | 'pluginOfSkill'>,
    Pick<PluginServers, 'findServers'> {
  /** The servers of the person's own plugins. */
  findServerNames: (user: PluginUser) => Promise<string[]>;
  /**
   * All a person can switch on or off for themselves: the skills of the plugins in their list,
   * also of those that are off, and of the agents they may use.
   */
  findSwitchableSkillIds: (user: PluginUser) => Promise<TId[]>;
  agents: AgentPlugins<TId>;
}

interface PackageParts {
  skills: ReadonlyMap<string, DeploymentSkill>;
  servers: readonly PluginServer[];
}

/** What runs get from the plugins people added. Each process has one, with one set of packages. */
export function createPluginLibrary<TId extends { toString(): string }>(
  deps: PluginLibraryDeps<TId>,
): PluginLibrary<TId> {
  const { store, loadConfig, logger, toId } = deps;
  const finder = createPluginFinder(deps);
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
  const findAgents = createAgentFinder({ ...deps, ...finder });
  const { listServers, findOwnServers, findServers } = createPluginServers({
    ...finder,
    findAgents,
    packages,
    logger,
  });
  const { listSkillIds, pluginOfSkill, ...skills } = createPluginSkills({
    findPlugins: finder.findInstalled,
    packages,
    logger,
    toId,
  });
  return {
    ...skills,
    findServers,
    findSwitchableSkillIds: async (user) => {
      const [own, agents] = await Promise.all([
        finder.findInstalled(user, { withOff: true }),
        finder.mayUse(user).then((isAllowed) => (isAllowed ? findAgents(user) : [])),
      ]);
      return listSkillIds([...own, ...agents.flatMap(({ versions }) => versions)]);
    },
    findServerNames: async (user) => Object.keys(await findOwnServers(user)),
    agents: createAgentPlugins({ ...deps, ...finder, listSkillIds, pluginOfSkill, listServers }),
  };
}
