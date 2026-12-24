import { useId, useMemo } from 'react';
import { InvocationMode } from 'librechat-data-provider';
import { Controller, useFormContext } from 'react-hook-form';
import { ControlCombobox, Radio, Switch } from '@librechat/client';
import type { TSkill } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import type { SkillValues } from './values';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { useCategories, useLocalize, useSkillActiveState } from '~/hooks';
import Learning from './Learning';

const MODES: ReadonlyArray<{ mode: InvocationMode; label: TranslationKeys }> = [
  { mode: InvocationMode.auto, label: 'com_ui_invocation_auto' },
  { mode: InvocationMode.manual, label: 'com_ui_invocation_manual' },
  { mode: InvocationMode.both, label: 'com_ui_invocation_both' },
];

function Stack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col">{children}</div>;
}

/** How the skill is filed and started. Each row is a title, an info button for what it does,
 *  and one control, so none of them changes height with its value. */
export default function Settings({
  skill,
  readOnly,
  portal = true,
  divided = true,
}: {
  /** Absent while the skill is not stored yet, which has no per-user availability. */
  skill?: TSkill;
  readOnly: boolean;
  /** A dialog locks pointer events outside itself, so its menus stay inside it. */
  portal?: boolean;
  /** Hairlines between the rows, as on a page; a dialog stacks them without. */
  divided?: boolean;
}) {
  const localize = useLocalize();
  const Wrapper = divided ? Rows : Stack;
  const ids = {
    mode: useId(),
    always: useId(),
    available: useId(),
    selected: useId(),
    category: useId(),
  };
  const { control } = useFormContext<SkillValues>();
  const { categories } = useCategories({ hasAccess: true });
  const { isActive, isDefaultActive, toggle, toggleSelected, isLoading, isError } =
    useSkillActiveState();
  const settled = !isLoading && !isError;
  /** On nowhere until the user turns it on, apart from the agents whose creator selected it. */
  const offByDefault = settled && skill != null && !isDefaultActive(skill);

  const items = useMemo(() => {
    const filed = categories.filter((category) => category.value !== '');
    return [{ label: localize('com_ui_none'), value: '' }, ...filed];
  }, [categories, localize]);
  const modes = useMemo(
    () => MODES.map(({ mode, label }) => ({ value: mode, label: localize(label) })),
    [localize],
  );

  return (
    <Section title={localize('com_nav_settings')}>
      <Wrapper>
        <Controller
          name="category"
          control={control}
          render={({ field }) => (
            <RowHead
              id={ids.category}
              label={localize('com_ui_category')}
              info={localize('com_ui_skill_category_info')}
            >
              <div className="w-44 shrink-0 sm:w-52">
                <ControlCombobox
                  selectId="skill-category"
                  selectedValue={field.value}
                  displayValue={items.find((item) => item.value === field.value)?.label}
                  setValue={field.onChange}
                  items={items}
                  variant="field"
                  portal={portal}
                  /* Inside a dialog the list opens over a surface its light edge matches, so it takes
                     a stronger one there. */
                  popoverEdge={portal ? 'light' : 'medium'}
                  disabled={readOnly}
                  ariaLabel={localize('com_ui_category')}
                  searchPlaceholder={localize('com_ui_search')}
                  isCollapsed={false}
                  showCarat={true}
                />
              </div>
            </RowHead>
          )}
        />
        <Controller
          name="mode"
          control={control}
          render={({ field }) => (
            <RowHead
              id={ids.mode}
              label={localize('com_ui_invoked_by')}
              info={localize('com_ui_skill_invoked_info')}
            >
              <Radio
                options={modes}
                value={field.value}
                onChange={field.onChange}
                disabled={readOnly}
                size="sm"
                aria-labelledby={ids.mode}
              />
            </RowHead>
          )}
        />
        <Controller
          name="alwaysApply"
          control={control}
          render={({ field }) => (
            <RowHead
              id={ids.always}
              label={localize('com_ui_skill_always_apply')}
              info={localize('com_ui_skill_always_apply_info')}
            >
              <Switch
                checked={field.value}
                onCheckedChange={field.onChange}
                disabled={readOnly}
                aria-labelledby={ids.always}
              />
            </RowHead>
          )}
        />
        {skill != null && (
          <RowHead
            id={ids.available}
            label={localize('com_ui_skill_available')}
            info={localize(
              offByDefault ? 'com_ui_skill_available_shared_hint' : 'com_ui_skill_available_hint',
            )}
          >
            {/* Yours alone, and saved the moment it flips: it is not part of the form, so a
              viewer who cannot edit the skill can still choose whether to use it. */}
            <Switch
              checked={isActive(skill)}
              onCheckedChange={() => toggle(skill)}
              disabled={!settled}
              aria-labelledby={ids.available}
            />
          </RowHead>
        )}
        {/* Turned on for every agent, the skill has nothing left to allow here. */}
        {offByDefault && !isActive(skill) && (
          <RowHead
            id={ids.selected}
            label={localize('com_ui_skill_selected_agents')}
            info={localize('com_ui_skill_selected_agents_info')}
          >
            <Switch
              checked={isActive(skill, true)}
              onCheckedChange={() => toggleSelected(skill)}
              aria-labelledby={ids.selected}
            />
          </RowHead>
        )}
        {/* Saved the moment it changes, like the rows above, and only for the skill's author. */}
        {skill != null && !readOnly && <Learning skill={skill} portal={portal} />}
      </Wrapper>
    </Section>
  );
}
