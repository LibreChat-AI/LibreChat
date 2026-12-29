import { Types } from 'mongoose';
import { createHash } from 'crypto';

/** The time in an id of the database would be the year 2106, so none of them starts like this. */
const PREFIX = 'ffffffff';

/**
 * The id of a skill in a plugin. It stays the same through updates that need no new agreement, and
 * with it everything that refers to the skill: a person's switch and what a schedule may use.
 */
export const pluginSkillId = (
  { pluginId, since }: { pluginId: string; since: number },
  name: string,
): Types.ObjectId => {
  const hash = createHash('sha256').update(`${pluginId}:${since}:${name}`).digest('hex');
  return new Types.ObjectId(PREFIX + hash.slice(0, 16));
};

export const isPluginSkillId = (id: { toString(): string }): boolean =>
  id.toString().startsWith(PREFIX);
