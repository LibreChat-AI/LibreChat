import { useState } from 'react';
import { Plus } from 'lucide-react';
import { MenuButton } from '@ariakit/react';
import { Button, DropdownPopup } from '@librechat/client';
import { SCHEDULE_PLACEHOLDERS } from 'librechat-data-provider';
import type { SchedulePlaceholder } from 'librechat-data-provider';
import type { KeyboardEvent } from 'react';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';

const labels: Record<SchedulePlaceholder, TranslationKeys> = {
  date: 'com_ui_schedule_field_date',
  time: 'com_ui_schedule_field_time',
  weekday: 'com_ui_schedule_field_weekday',
  schedule: 'com_ui_schedule_field_name',
};

/**
 * Places a field in a schedule's prompt, filled in when the schedule runs: the occurrence's
 * date, time and weekday in the schedule's timezone, or its name. The same menu the event
 * dialog offers for an event's fields.
 */
export default function Placeholders({ onInsert }: { onInsert: (placeholder: string) => void }) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const items = SCHEDULE_PLACEHOLDERS.map((name) => ({
    label: `${localize(labels[name])} {{${name}}}`,
    onClick: () => {
      onInsert(`{{${name}}}`);
      setOpen(false);
    },
  }));
  // The host dialog handles Escape first, so close the inline menu here too.
  return (
    <div
      className="shrink-0"
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key === 'Escape' && open) setOpen(false);
      }}
    >
      <DropdownPopup
        menuId="schedule-fields"
        portal={false}
        focusLoop
        unmountOnHide
        isOpen={open}
        setIsOpen={setOpen}
        trigger={
          <Button asChild size="xs" variant="section-add">
            <MenuButton
              data-testid="schedule-fields"
              className="aria-expanded:bg-surface-secondary"
            >
              <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              {localize('com_ui_events_fields_insert')}
            </MenuButton>
          </Button>
        }
        items={items}
      />
    </div>
  );
}
