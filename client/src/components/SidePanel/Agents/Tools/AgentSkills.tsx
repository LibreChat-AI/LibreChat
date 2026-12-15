import { useId, useMemo } from 'react';
import { Radio } from '@librechat/client';
import { SkillsScope } from 'librechat-data-provider';
import { useSkillsMode } from './skillsMode';
import { Field } from '../Builder/Row';
import { useLocalize } from '~/hooks';
import Group from '../Builder/Group';

/** Which skills the agent may load: one setting for the whole agent, shown in every skill's
 *  dialog. */
export default function AgentSkills({ bare = false }: { bare?: boolean }) {
  const localize = useLocalize();
  const accessId = useId();
  const { mode, setMode } = useSkillsMode();
  /** Most to least exposure. */
  const options = useMemo(
    () => [
      { value: SkillsScope.all, label: localize('com_ui_skills_mode_all') },
      { value: SkillsScope.selected, label: localize('com_ui_skills_mode_selected') },
      { value: SkillsScope.none, label: localize('com_ui_skills_mode_off') },
    ],
    [localize],
  );

  const fields = (
    <Field label={localize('com_ui_skills_access')} id={accessId}>
      <Radio
        options={options}
        value={mode}
        onChange={setMode}
        size="sm"
        className="ms-auto"
        aria-labelledby={accessId}
      />
    </Field>
  );
  /** Bare where the dialog's own title already names the group. */
  if (bare) {
    return <div className="flex flex-col gap-2">{fields}</div>;
  }
  return (
    <Group title={localize('com_ui_skills_for_agent')} info={localize('com_ui_skills_info')}>
      {fields}
    </Group>
  );
}
