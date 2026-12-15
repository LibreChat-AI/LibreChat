import { useId, useMemo } from 'react';
import { Radio, Switch } from '@librechat/client';
import { PermissionTypes, Permissions, SkillsScope } from 'librechat-data-provider';
import { useHasAccess, useLocalize } from '~/hooks';
import { useSkillsMode } from './skillsMode';
import { Field } from '../Builder/Row';
import Group from '../Builder/Group';

/** Which skills the agent may load and whether it may write new ones: one setting for the
 *  whole agent, shown in every skill's dialog. */
export default function AgentSkills({ bare = false }: { bare?: boolean }) {
  const localize = useLocalize();
  const accessId = useId();
  const authoringId = useId();
  const { mode, setMode, authoring, setAuthoring } = useSkillsMode();
  const canCreate = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });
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
    <>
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
      {canCreate && (
        <Field label={localize('com_ui_skills_write_new')} htmlFor={authoringId}>
          <Switch
            id={authoringId}
            aria-label={localize('com_ui_skills_write_new')}
            className="ms-auto"
            checked={authoring}
            disabled={mode === SkillsScope.none}
            onCheckedChange={setAuthoring}
          />
        </Field>
      )}
    </>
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
