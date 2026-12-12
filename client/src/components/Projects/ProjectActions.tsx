import { useCallback, useId, useMemo, useRef, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { Ellipsis, Pencil, Trash2 } from 'lucide-react';
import { DropdownPopup, buttonVariants } from '@librechat/client';
import type { TChatProject } from 'librechat-data-provider';
import type { RefObject } from 'react';
import type { MenuItemProps } from '~/common';
import { cn, rowActionClasses } from '~/utils';
import { useLocalize, useProjectPermissions } from '~/hooks';

export type ProjectDialogOpener = (
  project: TChatProject,
  triggerRef: RefObject<HTMLButtonElement>,
  closeMenu: () => void,
) => void;

/** Edit and delete for one project. The dialogs live with the list, so a menu only asks.
 *  `reveal` draws the trigger the way a side panel row's actions are: shown on hover or focus. */
export default function ProjectActions({
  project,
  onEdit,
  onDelete,
  reveal = false,
  onOpenChange,
}: {
  project: TChatProject;
  onEdit: ProjectDialogOpener;
  onDelete: ProjectDialogOpener;
  reveal?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const localize = useLocalize();
  const permissions = useProjectPermissions(project);
  const menuId = useId();
  const editRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const [open, setOpenState] = useState(false);
  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const closeMenu = useCallback(() => setOpen(false), [setOpen]);
  const items = useMemo<MenuItemProps[]>(
    () => [
      ...(permissions.canEdit
        ? [
            {
              id: `${menuId}-edit`,
              label: localize('com_ui_edit_project'),
              icon: <Pencil className="text-text-secondary size-4" aria-hidden="true" />,
              onClick: () => onEdit(project, editRef, closeMenu),
              hideOnClick: false,
              ref: editRef,
              render: (props) => <button {...props} />,
            },
          ]
        : []),
      ...(permissions.canManage
        ? [
            {
              id: `${menuId}-delete`,
              label: localize('com_ui_delete'),
              icon: <Trash2 className="text-text-secondary size-4" aria-hidden="true" />,
              onClick: () => onDelete(project, deleteRef, closeMenu),
              hideOnClick: false,
              ref: deleteRef,
              render: (props) => <button {...props} />,
            },
          ]
        : []),
    ],
    [
      closeMenu,
      localize,
      menuId,
      onDelete,
      onEdit,
      permissions.canEdit,
      permissions.canManage,
      project,
    ],
  );
  /** A viewer of a shared project can open it but neither edit nor delete it. */
  if (items.length === 0) {
    return null;
  }
  return (
    <DropdownPopup
      portal={true}
      focusLoop={true}
      unmountOnHide={true}
      menuId={menuId}
      isOpen={open}
      setIsOpen={setOpen}
      className="z-[125]"
      minWidth="11rem"
      trigger={
        <Ariakit.MenuButton
          aria-label={localize('com_ui_more_options')}
          className={
            reveal
              ? rowActionClasses({ open })
              : cn(
                  buttonVariants({ variant: 'row-action', size: 'icon-sm' }),
                  open && 'bg-surface-hover-alt text-text-primary',
                )
          }
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={items}
    />
  );
}
