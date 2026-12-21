import { useId, useMemo, useState } from 'react';
import { Ellipsis } from 'lucide-react';
import * as Ariakit from '@ariakit/react';
import { Button, DropdownPopup, TooltipAnchor } from '@librechat/client';
import type { MenuItemProps } from '~/common/menus';
import { rowActionSlotClasses } from '~/utils';
import { useLocalize } from '~/hooks';

/** The page bar's overflow menu: everything about the item that is not its content, rare
 *  and partly destructive, behind one button instead of lining the bar. An item that opens
 *  a dialog sets `hideOnClick: false` and hands the dialog its own ref, so focus has
 *  somewhere to return to; it renders as a button, as the Share/Export dialog items do. */
export default function More({
  items,
  footer = false,
  row = false,
}: {
  items: MenuItemProps[];
  /** Sized and outlined like the buttons beside it, for a dialog's action row. */
  footer?: boolean;
  row?: boolean;
}) {
  const localize = useLocalize();
  const shown = useMemo(
    () =>
      items.map((item) =>
        item.hideOnClick === false && item.render == null
          ? { ...item, render: (props: object) => <button type="button" {...props} /> }
          : item,
      ),
    [items],
  );
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const menu = (
    <DropdownPopup
      portal
      focusLoop
      unmountOnHide
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={shown}
      trigger={
        <TooltipAnchor
          description={localize('com_ui_more_options')}
          render={
            <Ariakit.MenuButton
              aria-label={localize('com_ui_more_options')}
              render={
                row ? (
                  <Button
                    type="button"
                    variant="row-action-reveal"
                    size="icon-xs"
                    data-open={open || undefined}
                  />
                ) : (
                  <Button
                    type="button"
                    variant={footer ? 'outline' : 'ghost'}
                    size={footer ? 'icon' : 'icon-button-sm'}
                  />
                )
              }
            >
              <Ellipsis className="size-4" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
        />
      }
    />
  );
  return row ? <div className={rowActionSlotClasses({ open })}>{menu}</div> : menu;
}

/** Whether a menu would show anything, so a bar can drop the button when it would be empty. */
export function hasItems(items: MenuItemProps[]): boolean {
  return items.some((item) => item.show !== false && item.separate !== true);
}

/** A menu of one visible item is that item as a button in the bar, of none is nothing, and
 *  of several is "...". The button keeps the item's ref, so a dialog it opens returns focus. */
export function Actions({ items, row = false }: { items: MenuItemProps[]; row?: boolean }) {
  const shown = items.filter((item) => item.show !== false && item.separate !== true);
  if (shown.length === 0) {
    return null;
  }
  if (shown.length > 1) {
    return <More items={items} row={row} />;
  }
  const [item] = shown;
  const button = (
    <TooltipAnchor
      description={item.label ?? ''}
      render={
        <Button
          ref={item.ref}
          type="button"
          variant={row ? 'row-action-reveal' : 'ghost'}
          size={row ? 'icon-xs' : 'icon-button-sm'}
          aria-label={item.label}
          disabled={item.disabled}
          onClick={item.onClick as React.MouseEventHandler<HTMLButtonElement> | undefined}
        >
          {item.icon}
        </Button>
      }
    />
  );
  return row ? <div className={rowActionSlotClasses()}>{button}</div> : button;
}
