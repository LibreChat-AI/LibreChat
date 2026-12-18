import { useId } from 'react';
import { CheckIcon } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Dropdown, useToastContext } from '@librechat/client';
import { QueryKeys, skillLearningModes } from 'librechat-data-provider';
import type { SkillLearningMode, TSkill } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { useAuthContext, useGetAgentsConfig, useLocalize } from '~/hooks';
import { RowHead } from '~/components/Workspace/Page/Section';
import { useUpdateSkillMutation } from '~/data-provider';
import { skillError } from './errors';
import Held from './Held';

const LABELS: Record<SkillLearningMode, TranslationKeys> = {
  off: 'com_ui_off',
  review: 'com_ui_skill_learning_review',
  automatic: 'com_ui_skill_learning_auto',
};

/** What each mode does, listed in the hint beside the selector with the chosen one marked. */
const SUMMARIES: Record<SkillLearningMode, TranslationKeys> = {
  off: 'com_ui_skill_learning_off_summary',
  review: 'com_ui_skill_learning_review_summary',
  automatic: 'com_ui_skill_learning_auto_summary',
};

const isMode = (value: string): value is SkillLearningMode =>
  (skillLearningModes as readonly string[]).includes(value);

/** How the agent's edits to this skill are handled. Only the skill's author sees it, and only
 *  while the admin has turned learning on. It saves the moment it changes, so it is not part of
 *  the form, and a mode above the admin's ceiling is listed but cannot be chosen. */
export default function Learning({ skill, portal }: { skill: TSkill; portal: boolean }) {
  const localize = useLocalize();
  const id = useId();
  const queryClient = useQueryClient();
  const { user } = useAuthContext();
  const { showToast } = useToastContext();
  const { agentsConfig } = useGetAgentsConfig();
  const config = agentsConfig?.skills?.learning;
  const update = useUpdateSkillMutation({
    onError: (error) => {
      const { conflict, message } = skillError(error, false, localize);
      if (conflict) {
        showToast({ status: 'warning', message: localize('com_ui_skill_update_conflict') });
        void queryClient.invalidateQueries([QueryKeys.skill, skill._id]);
        return;
      }
      showToast({ status: 'error', message });
    },
  });

  if (config?.enabled !== true || skill.author !== user?.id) {
    return null;
  }

  const mode = skill.learning ?? 'off';
  const ceiling = skillLearningModes.indexOf(config.maxMode ?? 'review');
  const options = skillLearningModes.map((value) => {
    const limited = skillLearningModes.indexOf(value) > ceiling;
    const label = localize(LABELS[value]);
    return {
      value,
      label: limited ? localize('com_ui_skill_learning_limited', { 0: label }) : label,
      disabled: limited,
    };
  });

  const choose = (value: string) => {
    if (!isMode(value) || value === mode) {
      return;
    }
    update.mutate({
      id: skill._id,
      expectedVersion: skill.version,
      payload: { learning: value },
    });
  };

  return (
    <div>
      <RowHead
        id={id}
        label={localize('com_ui_skill_learning')}
        info={localize('com_ui_skill_learning')}
        infoContent={
          <>
            <p>{localize('com_ui_skill_learning_info')}</p>
            <dl className="space-y-2">
              {skillLearningModes.map((value) => (
                <div key={value} aria-current={value === mode ? 'true' : undefined}>
                  <dt className="text-text-primary flex items-center gap-1 font-medium">
                    {localize(LABELS[value])}
                    {value === mode && <CheckIcon className="size-3.5" aria-hidden="true" />}
                  </dt>
                  <dd>{localize(SUMMARIES[value])}</dd>
                </div>
              ))}
            </dl>
          </>
        }
      >
        <div className="w-44 shrink-0 sm:w-52">
          <Dropdown
            value={mode}
            options={options}
            onChange={choose}
            aria-labelledby={id}
            testId="skill-learning"
            variant="field"
            portal={portal}
            minWidth="16rem"
            disabled={update.isLoading}
          />
        </div>
      </RowHead>
      {mode === 'automatic' && <Held skillId={skill._id} />}
    </div>
  );
}
