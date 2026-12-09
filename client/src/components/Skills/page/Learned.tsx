import type { TSkill } from 'librechat-data-provider';
import { useSkillRevisionsQuery } from '~/data-provider';
import { useAuthContext, useLocalize } from '~/hooks';

/** A note for the share dialog when an agent has edited the skill, since what it learned goes out
 *  with the skill. Only the author can read the revisions that say so. The dialog mounts its body
 *  when opened, so the list is read then. */
export default function Learned({ skill }: { skill: Pick<TSkill, '_id' | 'author'> }) {
  const localize = useLocalize();
  const { user } = useAuthContext();
  const mine = skill.author === user?.id;
  const { data } = useSkillRevisionsQuery(mine ? skill._id : null);
  if (!data?.revisions.some((revision) => revision.actor === 'agent')) {
    return null;
  }
  return (
    <p className="bg-surface-secondary text-text-secondary mb-3 rounded-lg px-3 py-2 text-xs">
      {localize('com_ui_skill_learned_notice')}
    </p>
  );
}
