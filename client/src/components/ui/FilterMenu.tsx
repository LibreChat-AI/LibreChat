import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Check, ListFilter, RotateCcw } from 'lucide-react';
import { Button, DropdownPopup, TooltipAnchor, useMediaQuery } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import { useLocalize } from '~/hooks';

export interface FilterGroup {
  id: string;
  label: string;
  value: string;
  options: Array<{ value: string; label: string; icon: React.ReactNode }>;
  onChange: (value: string) => void;
}

/**
 * A page's filters behind one button: a group for each, with one choice in it. The button shows
 * how many are set, and only its icon on a phone.
 */
export default function FilterMenu({
  groups,
  active,
  onClear,
}: {
  groups: FilterGroup[];
  /** How many filters differ from what the page shows by itself. */
  active: number;
  onClear: () => void;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const wide = useMediaQuery('(min-width: 640px)');

  /** Choices keep the menu open, so several can be set in one visit; Clear leads once anything
   *  is set, where a phone shows it without scrolling. */
  const items: MenuItemProps[] = [
    {
      id: 'clear',
      label: localize('com_ui_clear_filters'),
      icon: <RotateCcw />,
      show: active > 0,
      onClick: onClear,
    },
    { separate: true, show: active > 0 },
    ...groups.flatMap(({ id, label, value, options, onChange }, index): MenuItemProps[] => [
      { separate: true, show: index > 0 },
      {
        id,
        label,
        groupItems: options.map((option) => ({
          id: `${id}-${option.value}`,
          label: option.label,
          icon: option.value === value ? <Check /> : option.icon,
          ariaChecked: option.value === value,
          ariaRole: 'menuitemradio',
          hideOnClick: false,
          onClick: () => onChange(option.value),
        })),
      },
    ]),
  ];

  const title =
    active > 0
      ? localize('com_ui_filters_active', { count: active })
      : localize('com_marketplace_filters');
  return (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={items}
      trigger={
        <TooltipAnchor
          description={title}
          /* Only the icon shows on a phone, so the name comes from the tooltip there. */
          enabled={!wide}
          render={
            <Ariakit.MenuButton
              aria-label={title}
              render={
                <Button
                  type="button"
                  variant="outline-toggle"
                  aria-pressed={active > 0}
                  className="shrink-0"
                />
              }
            >
              <ListFilter className="size-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">{localize('com_marketplace_filters')}</span>
              {active > 0 && <span className="tabular-nums">{active}</span>}
            </Ariakit.MenuButton>
          }
        />
      }
    />
  );
}
