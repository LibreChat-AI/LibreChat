import { useState } from 'react';
import { Button, ControlCombobox } from '@librechat/client';
import { useChatProjectPicker } from '~/components/SidePanel/Schedules/useScheduleProjects';
import { ProjectIcon } from '~/components/Projects/icon';
import useDrainPages from '~/hooks/Nav/useDrainPages';
import { useProjectQuery } from '~/data-provider';
import { useLocalize } from '~/hooks';

export default function Project({
  id,
  value,
  canUse,
  canSelect,
  onChange,
  portal = false,
}: {
  id: string;
  value: string | null;
  canUse: boolean;
  canSelect: boolean;
  onChange: (value: string | null) => void;
  portal?: boolean;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const picker = useChatProjectPicker(canSelect);
  useDrainPages({ ...picker, active: open && canSelect });
  const name = value == null ? undefined : picker.namesById.get(value);
  const { data, isError, isFetching } = useProjectQuery(
    canUse && name == null ? value : undefined,
    { retry: false },
  );
  const none = localize('com_ui_schedule_project_none');
  const display =
    value == null
      ? none
      : (name ??
        data?.name ??
        localize(isFetching ? 'com_ui_loading' : 'com_ui_events_project_unavailable'));
  return (
    <fieldset className="space-y-2" aria-describedby={`${id}-hint`}>
      <legend className="text-sm font-medium">{localize('com_ui_project')}</legend>
      <ControlCombobox
        selectId={id}
        ariaLabel={localize('com_ui_project')}
        ariaDescribedBy={`${id}-hint`}
        selectedValue={value ?? ''}
        displayValue={display}
        selectPlaceholder={none}
        searchPlaceholder={localize('com_ui_search_projects')}
        items={[{ value: '', label: none }, ...(canSelect ? picker.items : [])]}
        setValue={(next) => onChange(next || null)}
        SelectIcon={<ProjectIcon className="text-text-secondary h-4 w-4" aria-hidden="true" />}
        isCollapsed={false}
        showCarat={true}
        placement="bottom-start"
        portal={portal}
        variant="field"
        matchTriggerWidth={true}
        onOpenChange={setOpen}
      />
      <p id={`${id}-hint`} className="text-text-secondary text-xs">
        {localize('com_ui_events_project_note')}
      </p>
      {(picker.isError || isError) && (
        <p role="alert" className="text-text-secondary flex items-center gap-2 text-xs">
          {localize(
            picker.isError ? 'com_ui_projects_load_error' : 'com_ui_events_project_unavailable',
          )}
          {picker.isError && (
            <Button
              type="button"
              variant="link"
              size="sm"
              onClick={picker.retry}
              disabled={picker.isFetchingNextPage}
            >
              {localize('com_ui_retry')}
            </Button>
          )}
        </p>
      )}
    </fieldset>
  );
}
