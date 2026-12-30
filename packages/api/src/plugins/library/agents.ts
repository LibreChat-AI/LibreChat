import { ResourceType, PermissionBits, PermissionTypes } from 'librechat-data-provider';
import type { AgentPluginSource, AgentMethods } from '@librechat/data-schemas';
import type { AgentPlugin } from 'librechat-data-provider';
import type { InstalledPluginsDeps, PluginFinder, PluginUser } from './installed';
import type { StoredPackage } from './packages';
import type { PluginServers } from './servers';
import type { PluginSkills } from './skills';
import { toSkillStatesRecord } from '~/skills/skillStates';
import { pluginKey } from './installed';

/** The plugins of an agent go by the access of its author, whoever uses the agent. */
export type PluginAgent = Pick<AgentPluginSource, 'author' | 'plugins'>;

/** What somebody brings into a run from the plugins they have themselves. */
interface OwnParts<TId> {
  skillIds: readonly TId[];
  servers: readonly string[];
  /** Whether this deployment lets agents use skills at all. */
  withSkills: boolean;
}

export interface AgentParts<TId> {
  /** What the person brought, with what the agent has. */
  skillIds: TId[];
  servers: string[];
  /** The skills that belong to the agent. */
  added: string[];
  /** The person's saved switches, only if they brought no skill, as nobody has read them then. */
  switches?: Record<string, boolean>;
}

export type AgentPluginProblem =
  | 'plugin_not_found'
  | 'plugin_version_conflict'
  | 'plugin_author_access';

export interface AgentPlugins<TId> {
  /** Puts the plugins of an agent into its run, as far as this person's role allows. */
  addParts: (agent: PluginAgent, user: PluginUser, own: OwnParts<TId>) => Promise<AgentParts<TId>>;
  /**
   * Read again at the moment of use: the author may have lost the plugin meanwhile, and the
   * person who uses the agent the permission.
   */
  findAgentSkillIds: (agent: PluginAgent, user: PluginUser) => Promise<string[]>;
  /** Whether this person may give these plugins, in these versions, to an agent of the author. */
  check: (
    plugins: readonly AgentPlugin[],
    user: PluginUser,
    author: string,
  ) => Promise<AgentPluginProblem | null>;
}

export interface AgentPluginsDeps<TId>
  extends PluginFinder,
    Pick<PluginServers, 'listServers'>,
    Pick<PluginSkills<TId>, 'listSkillIds' | 'pluginOfSkill'> {
  db: Pick<InstalledPluginsDeps['db'], 'getPlugins' | 'getUserById'>;
  findAccessibleResources: InstalledPluginsDeps['findAccessibleResources'];
  logger: { warn: (...args: unknown[]) => void };
}

const wantedBy = (agreed: ReadonlyMap<string, StoredPackage>, plugins: readonly AgentPlugin[]) =>
  plugins.flatMap((plugin) => agreed.get(pluginKey(plugin)) ?? []);

/** Finds the agents with plugins that a person may use, with each author's access read once. */
export const createAgentFinder =
  ({
    db,
    findAgreed,
    findAccessibleResources,
  }: Pick<PluginFinder, 'findAgreed'> &
    Pick<InstalledPluginsDeps, 'findAccessibleResources'> & {
      db: Pick<AgentMethods, 'getAgentsWithPlugins'>;
    }) =>
  async (user: PluginUser): Promise<{ id: string; versions: StoredPackage[] }[]> => {
    const agents = await db.getAgentsWithPlugins();
    if (agents.length === 0) {
      return [];
    }
    const viewable = await findAccessibleResources({
      ...user,
      resourceType: ResourceType.AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });
    const visible = new Set(viewable.map(String));
    const byAuthor = new Map<string, AgentPluginSource[]>();
    for (const agent of agents) {
      if (visible.has(agent.resourceId)) {
        byAuthor.set(agent.author, [...(byAuthor.get(agent.author) ?? []), agent]);
      }
    }
    const found = await Promise.all(
      [...byAuthor].map(async ([author, theirs]) => {
        const agreed = await findAgreed(
          author,
          theirs.flatMap(({ plugins }) => plugins),
        );
        return theirs.map(({ id, plugins }) => ({ id, versions: wantedBy(agreed, plugins) }));
      }),
    );
    return found.flat();
  };

export function createAgentPlugins<TId extends { toString(): string }>({
  findAccessibleResources,
  pluginOfSkill,
  listSkillIds,
  listServers,
  findAgreed,
  mayUse,
  logger,
  db,
}: AgentPluginsDeps<TId>): AgentPlugins<TId> {
  return {
    async addParts({ author, plugins }, user, own) {
      const [withSkills, withServers] = await Promise.all([
        own.withSkills && mayUse(user, PermissionTypes.SKILLS),
        mayUse(user, PermissionTypes.MCP_SERVERS),
      ]);
      if (!withSkills && !withServers) {
        return { skillIds: [...own.skillIds], servers: [...own.servers], added: [] };
      }
      const [agreed, person] = await Promise.all([
        findAgreed(author, plugins),
        withSkills && own.skillIds.length === 0
          ? db.getUserById(user.userId, 'skillStates')
          : undefined,
      ]);
      const missing = plugins.filter((plugin) => !agreed.has(pluginKey(plugin)));
      if (missing.length > 0) {
        logger.warn('[plugins] An agent runs without plugins that its author cannot use now', {
          pluginIds: missing.map(({ id }) => id),
        });
      }
      const versions = wantedBy(agreed, plugins);
      const ids = withSkills ? listSkillIds(versions) : [];
      const servers = withServers ? Object.keys(await listServers(versions)) : [];
      /** In this agent its own version counts, also for a person who has another one. */
      const taken = new Set(versions.map(({ pluginId }) => pluginId));
      const others = own.skillIds.filter((id) => !taken.has(pluginOfSkill(id) ?? ''));
      return {
        skillIds: [...others, ...ids],
        servers: [...new Set([...own.servers, ...servers])],
        added: ids.map(String),
        ...(person && ids.length > 0 && { switches: toSkillStatesRecord(person.skillStates) }),
      };
    },

    findAgentSkillIds: async ({ author, plugins }, user) =>
      (await mayUse(user, PermissionTypes.SKILLS))
        ? listSkillIds(wantedBy(await findAgreed(author, plugins), plugins)).map(String)
        : [],

    async check(plugins, user, author) {
      if (plugins.length === 0) {
        return null;
      }
      const ids = plugins.map(({ id }) => id);
      const [isAllowed, viewable, found] = await Promise.all([
        mayUse(user),
        findAccessibleResources({
          ...user,
          resourceType: ResourceType.PLUGIN,
          requiredPermissions: PermissionBits.VIEW,
        }),
        db.getPlugins(ids),
      ]);
      const visible = new Set(viewable.map(String));
      const current = new Map(found.map((plugin) => [plugin.pluginId, plugin.currentVersion]));
      if (!isAllowed || ids.some((id) => !visible.has(id) || !current.has(id))) {
        return 'plugin_not_found';
      }
      if (plugins.some(({ id, version }) => current.get(id) !== version)) {
        return 'plugin_version_conflict';
      }
      const agreed = author === user.userId ? null : await findAgreed(author, plugins);
      return agreed && wantedBy(agreed, plugins).length < plugins.length
        ? 'plugin_author_access'
        : null;
    },
  };
}
