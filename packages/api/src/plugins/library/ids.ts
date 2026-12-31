import { createHash } from 'crypto';

/** Where the files of such a skill come from. */
export const PLUGIN_SKILL_SOURCE = 'plugin';

/** The time in an id of the database would be the year 2106, so none of them starts like this. */
const PREFIX = 'ffffffff';

/**
 * The id of a skill in a plugin. It stays the same through updates that need no new agreement, and
 * with it everything that refers to the skill: a person's switch and what a schedule may use.
 */
export const pluginSkillId = (
  { pluginId, since }: { pluginId: string; since: number },
  name: string,
): string => {
  const hash = createHash('sha256').update(`${pluginId}:${since}:${name}`).digest('hex');
  return PREFIX + hash.slice(0, 16);
};

/** What a person's choices about the tools of a plugin are stored under. */
export const pluginGrantOwner = (pluginId: string): string => `plugin:${pluginId}`;

export const isPluginSkillId = (id: { toString(): string }): boolean =>
  id.toString().startsWith(PREFIX);
