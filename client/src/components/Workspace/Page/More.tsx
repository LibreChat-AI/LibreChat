import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Ellipsis } from 'lucide-react';
import { Button, DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import { useLocalize } from '~/hooks';

/** The page bar's overflow menu: everything about the item that is not its content, rare
 *  and partly destructive, behind one button instead of lining the bar. An item that opens
 *  a dialog sets `hideOnClick: false` and hands the dialog its own ref, so focus has
 *  somewhere to return to. */
export default function More({ items }: { items: MenuItemProps[] }) {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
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
          description={localize('com_ui_more_options')}
          render={
            <Ariakit.MenuButton
              aria-label={localize('com_ui_more_options')}
              render={<Button type="button" variant="ghost" size="icon-button-sm" />}
            >
              <Ellipsis className="size-4" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
        />
      }
    />
  );
}

/** Whether a menu would show anything, so a bar can drop the button when it would be empty. */
export function hasItems(items: MenuItemProps[]): boolean {
  return items.some((item) => item.show !== false && item.separate !== true);
}
