import { CirclePause } from 'lucide-react';
import type { SkillLearningHoldReason } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useSkillRevisionsQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

const SHOWN = 3;

export const REASONS: Record<SkillLearningHoldReason, TranslationKeys> = {
  collaborator: 'com_ui_skill_held_collaborator',
  unused: 'com_ui_skill_held_unused',
  file: 'com_ui_skill_held_file',
  frontmatter: 'com_ui_skill_held_frontmatter',
  growth: 'com_ui_skill_held_growth',
  always_apply: 'com_ui_skill_held_always_apply',
  shared: 'com_ui_skill_held_shared',
  tainted: 'com_ui_skill_held_tainted',
  subagent: 'com_ui_skill_held_subagent',
  turn_cap: 'com_ui_skill_held_turn_cap',
  daily_cap: 'com_ui_skill_held_daily_cap',
  unresolved: 'com_ui_skill_held_unresolved',
};

/** Why the latest edits to a skill in automatic mode waited for the author's review, read from
 *  the revisions that record `held`. Nothing shows while no recent edit was held. */
export default function Held({ skillId }: { skillId: string }) {
  const localize = useLocalize();
  const { data } = useSkillRevisionsQuery(skillId);
  const held = (data?.revisions ?? []).filter((revision) => revision.held != null).slice(0, SHOWN);
  if (held.length === 0) {
    return null;
  }
  return (
    <div className="border-border-light bg-surface-primary-alt rounded-theme-surface mb-2 flex items-start gap-3 overflow-hidden border p-3">
      <span
        aria-hidden="true"
        className="bg-surface-tertiary text-text-secondary flex size-8 shrink-0 items-center justify-center rounded-sm"
      >
        <CirclePause className="size-4" />
      </span>
      <div className="flex min-h-8 min-w-0 flex-1 flex-col justify-center gap-0.5">
        <p className="text-text-primary text-sm font-medium wrap-anywhere">
          {localize('com_ui_skill_held_title')}
        </p>
        <ul className="text-text-secondary list-disc ps-5 text-sm">
          {held.map((revision) => (
            <li key={revision._id}>
              {localize((revision.held && REASONS[revision.held]) || 'com_ui_skill_held_fallback')}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
