import { useId } from 'react';
import * as Ariakit from '@ariakit/react';
import { bindingDisplayString, isMacPlatform } from '@librechat/chat';
import { DropdownPopup, TooltipAnchor, buttonVariants } from '@librechat/client';
import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, GripVertical } from 'lucide-react';
import type { MenuItemProps } from '@librechat/client';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

const keys = (key: string) =>
  bindingDisplayString({ key, alt: true, ctrl: false, meta: false, shift: false }, isMacPlatform);

interface BookmarkMoveMenuProps {
  name: string;
  places: { earlier?: number; later?: number; first?: number; last?: number };
  onMove: (toIndex: number) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
}

/**
 * The grip of a bookmark row. Dragging it drags the row; pressing it opens a menu with the same
 * moves, for anyone who cannot or would rather not drag.
 */
export default function BookmarkMoveMenu({
  name,
  places,
  onMove,
  open,
  setOpen,
}: BookmarkMoveMenuProps) {
  const localize = useLocalize();
  const menuId = useId();

  const item = (
    id: string,
    label: string,
    Icon: typeof ArrowUp,
    place?: number,
    shortcut?: string,
  ): MenuItemProps => ({
    id: `${menuId}-${id}`,
    label,
    shortcut,
    icon: <Icon aria-hidden="true" />,
    show: place != null,
    onClick: () => place != null && onMove(place),
  });

  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      items={[
        item('up', localize('com_ui_move_up'), ArrowUp, places.earlier, keys('ArrowUp')),
        item('down', localize('com_ui_move_down'), ArrowDown, places.later, keys('ArrowDown')),
        item('top', localize('com_ui_move_to_top'), ArrowUpToLine, places.first),
        item('bottom', localize('com_ui_move_to_bottom'), ArrowDownToLine, places.last),
      ]}
      trigger={
        <TooltipAnchor
          description={localize('com_ui_bookmarks_move_hint')}
          className="cursor-grab active:cursor-grabbing"
          render={
            <Ariakit.MenuButton
              data-action="move"
              aria-label={localize('com_ui_bookmarks_move', { 0: name })}
              /* Safari never drops what is dragged by a native button. Ariakit gives this element
                 the role and keys of one, and a tab stop too, but only after the first render,
                 when a moved bookmark has already focused it. */
              render={<div />}
              tabIndex={0}
              /* The margins take back what the target adds to the icon, so the name stays put, and
                 the focus ring is drawn inside, clear of the name. */
              className={cn(
                buttonVariants({ variant: 'row-action', size: 'icon-xs' }),
                'text-text-tertiary relative -mx-1.5 shrink-0',
                'focus-visible:ring-offset-0 focus-visible:ring-inset',
                'any-pointer-coarse:after:absolute any-pointer-coarse:after:-inset-2',
              )}
            >
              <GripVertical className="size-4" aria-hidden="true" />
            </Ariakit.MenuButton>
          }
        />
      }
    />
  );
}
