import { useState } from 'react';
/** The skill kind's icon, as its rows show it. */
import { Plus, Zap as SkillIcon } from 'lucide-react';
import { SkillsScope } from 'librechat-data-provider';
import {
  Button,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  OGDialogContent,
} from '@librechat/client';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { Row, Tile } from '../Builder/Row';
import { useSkillsMode } from './skillsMode';
import AgentSkills from './AgentSkills';
import { useLocalize } from '~/hooks';

const MODE_LABELS: Record<SkillsScope, TranslationKeys> = {
  [SkillsScope.none]: 'com_ui_skills_mode_off',
  [SkillsScope.all]: 'com_ui_skills_mode_all',
  [SkillsScope.selected]: 'com_ui_skills_mode_selected',
};

/**
 * The agent's skill settings and the way to pick skills. Picked skills are rows of their
 * own above it, and each one's dialog repeats the settings; this row stays because it is
 * the only way to add a skill, and the only way in while none is picked (all skills, or
 * off). Mounted whenever skills are offered, so the mode's reconciliation runs with the
 * panel rather than only while a dialog is open.
 */
export default function SkillsRow({ onAdd }: { onAdd: () => void }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const { mode } = useSkillsMode();

  return (
    <ul className="flex flex-col gap-1">
      <li>
        <Row
          icon={
            <Tile>
              <SkillIcon className="size-4" strokeWidth={1.75} />
            </Tile>
          }
          title={localize('com_ui_skills')}
          subtitle={localize(MODE_LABELS[mode])}
          onManage={() => setOpen(true)}
        />
      </li>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogContent className="w-11/12 max-w-[35rem] gap-0 p-0" aria-describedby={undefined}>
          <OGDialogHeader className="flex flex-row items-center gap-3 space-y-0 px-6 pe-14 pt-6 pb-4 text-start">
            <Tile>
              <SkillIcon className="size-4" strokeWidth={1.75} />
            </Tile>
            <OGDialogTitle className="min-w-0 truncate text-lg font-semibold">
              {localize('com_ui_skills_for_agent')}
            </OGDialogTitle>
          </OGDialogHeader>
          <div className="@container px-6 pt-1 pb-6">
            <AgentSkills bare />
          </div>
          <div className="flex items-center gap-2 px-6 pb-6">
            {mode === SkillsScope.selected && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setOpen(false);
                  onAdd();
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                {localize('com_ui_skills_add_row')}
              </Button>
            )}
            <Button type="button" className="ms-auto" onClick={() => setOpen(false)}>
              {localize('com_ui_done')}
            </Button>
          </div>
        </OGDialogContent>
      </OGDialog>
    </ul>
  );
}
