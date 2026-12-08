import { useId, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ArrowUpDown, Check } from 'lucide-react';
import { Button, DropdownPopup } from '@librechat/client';
import { useLocalize } from '~/hooks';

export type ProjectSort = 'name' | 'createdAt' | 'lastConversationAt';

/** How the projects list is ordered: the action-menu pattern the project page's chat sort
 *  uses, its trigger naming the current order. `iconOnly` draws it for a narrow header. */
export default function ProjectsSortMenu({
  sortBy,
  onSortChange,
  iconOnly = false,
}: {
  sortBy: ProjectSort;
  onSortChange: (sortBy: ProjectSort) => void;
  iconOnly?: boolean;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const options = useMemo(
    () => [
      { value: 'lastConversationAt' as const, label: localize('com_ui_latest_activity') },
      { value: 'createdAt' as const, label: localize('com_ui_sort_created') },
      { value: 'name' as const, label: localize('com_ui_name') },
    ],
    [localize],
  );
  const selected = options.find((option) => option.value === sortBy) ?? options[0];
  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      trigger={
        <Ariakit.MenuButton
          aria-label={localize('com_ui_sort_projects_by')}
          className="aria-expanded:bg-surface-hover shrink-0"
          render={
            <Button
              type="button"
              variant={iconOnly ? 'outline' : 'ghost'}
              size={iconOnly ? 'icon' : 'sm'}
            />
          }
        >
          <ArrowUpDown className="size-4" aria-hidden="true" />
          {iconOnly ? null : selected.label}
        </Ariakit.MenuButton>
      }
      items={options.map((option) => ({
        label: option.label,
        ariaChecked: sortBy === option.value,
        icon:
          sortBy === option.value ? (
            <Check className="text-text-secondary size-4" aria-hidden="true" />
          ) : (
            <span className="size-4" aria-hidden="true" />
          ),
        onClick: () => onSortChange(option.value),
      }))}
    />
  );
}
