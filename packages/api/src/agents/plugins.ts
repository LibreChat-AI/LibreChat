import { AgentCapabilities, EModelEndpoint } from 'librechat-data-provider';
import type { Agent, AgentPlugin } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AgentPluginProblem, AgentPlugins, PluginAgent, PluginUser } from '~/plugins';
import type { SkillScope } from './skills';
import { pluginLimits } from '~/plugins';

/** What an agent gets in this run beside its own fields. */
export interface AddedParts<TId> {
  accessibleSkillIds?: TId[];
  pluginServers?: readonly string[];
  skillStates?: Record<string, boolean>;
  /** Set when some of the skills are the agent's, for the checks at the moment of use. */
  source?: PluginAgent;
}

interface AddContext<TId> {
  user?: { id?: string } & Omit<PluginUser, 'userId'>;
  appConfig?: AppConfig;
  addParts?: AgentPlugins<TId>['addParts'];
}

const toSource = ({ author, plugins }: Pick<Agent, 'author' | 'plugins'>): PluginAgent | null =>
  author && plugins?.length
    ? {
        author: String(author),
        plugins: plugins.map(({ id, version }) => ({ id, version })),
      }
    : null;

/**
 * Adds the plugins of an agent to what the person who runs it has. Access is checked here, so at
 * the start of every run and for every agent in it.
 */
export async function withAgentPlugins<TId>(
  agent: Pick<Agent, 'author' | 'plugins'>,
  own: Omit<AddedParts<TId>, 'source'>,
  { user, appConfig, addParts }: AddContext<TId>,
): Promise<AddedParts<TId>> {
  const { accessibleSkillIds, pluginServers, skillStates } = own;
  const source = toSource(agent);
  if (!source || !user?.id || !addParts) {
    return { accessibleSkillIds, pluginServers, skillStates };
  }
  const capabilities = appConfig?.endpoints?.[EModelEndpoint.agents]?.capabilities;
  const { skillIds, servers, added, switches } = await addParts(
    source,
    { userId: user.id, role: user.role, idOnTheSource: user.idOnTheSource },
    {
      skillIds: accessibleSkillIds ?? [],
      servers: pluginServers ?? [],
      withSkills: capabilities?.includes(AgentCapabilities.skills) === true,
    },
  );
  return {
    source,
    pluginServers: servers,
    accessibleSkillIds: skillIds,
    /** On for everybody who uses the agent, until somebody switches one off for themselves. */
    skillStates: {
      ...Object.fromEntries(added.map((id) => [id, true])),
      ...switches,
      ...skillStates,
    },
  };
}

/**
 * What the history of a chat may load again: the skills the person has, and those that belong to
 * an agent of this run.
 */
export function joinSkillScopes<TId extends { toString(): string }>(
  own: TId[],
  agents: readonly { accessibleSkillIds?: TId[]; skillScope?: SkillScope }[],
): { accessibleSkillIds: TId[]; scopes?: SkillScope[] } {
  const withPlugins = agents.filter(({ skillScope }) => skillScope?.plugins);
  if (withPlugins.length === 0) {
    return { accessibleSkillIds: own };
  }
  const ids = [
    ...own,
    ...withPlugins.flatMap(({ accessibleSkillIds }) => accessibleSkillIds ?? []),
  ];
  return {
    accessibleSkillIds: [...new Map(ids.map((id) => [id.toString(), id])).values()],
    scopes: withPlugins.flatMap(({ skillScope }) => skillScope ?? []),
  };
}

export type CheckAgentPlugins = AgentPlugins<never>['check'];

/**
 * Why an agent cannot be saved with these plugins. What it had before is not asked about, so an
 * editor who does not have a plugin of the agent can still change everything else.
 */
export async function findPluginProblem(
  next: AgentPlugin[] | undefined,
  {
    previous,
    author,
    config,
    check,
    user,
  }: {
    previous?: AgentPlugin[];
    author: string;
    config?: AppConfig;
    check: CheckAgentPlugins;
    user: { id: string } & Omit<PluginUser, 'userId'>;
  },
): Promise<AgentPluginProblem | 'plugin_limit' | null> {
  const agreed = new Map(previous?.map(({ id, version }) => [id, version]));
  const added = next?.filter(({ id, version }) => agreed.get(id) !== version) ?? [];
  if (!next || added.length === 0) {
    return null;
  }
  if (next.length > pluginLimits(config).maxPerUser) {
    return 'plugin_limit';
  }
  const { id: userId, role, idOnTheSource } = user;
  return check(added, { userId, role, idOnTheSource }, author);
}
