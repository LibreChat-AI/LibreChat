import { useId, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { CheckCheck, ChevronDown, Pencil } from 'lucide-react';
import { cn, Button, TooltipAnchor, DropdownPopup, useLocalize } from '@librechat/client';
import type { TranslationKeys, MenuItemProps } from '@librechat/client';
import type { KeyboardEvent, ReactElement } from 'react';
import type { Unavailable } from './useDecision';
import { parseToolName, toolAndConnection } from '../../core/parts/toolLabels';
import { isCancelKey } from '../../core/shortcuts';

const REASONS: Record<NonNullable<Unavailable>, TranslationKeys> = {
  connection: 'com_ui_approve_never_connection',
  disabled: 'com_ui_approve_never_disabled',
  storage: 'com_ui_approve_never_storage',
  background: 'com_ui_approve_never_background',
};

/**
 * The second half of Approve: the two ways of approving that need more than one press. The first
 * makes a lasting permission, so its row says what it covers, or why it cannot be had.
 */
export default function ApproveMore({
  toolName,
  disabled,
  always,
  unavailable,
  onAlways,
  onEdit,
}: {
  toolName: string;
  disabled: boolean;
  /** Whether the server offers to remember this tool. */
  always: boolean;
  /** Why it does not, where it says so. */
  unavailable?: Unavailable;
  onAlways: () => void;
  onEdit?: () => void;
}): ReactElement {
  const localize = useLocalize();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const { friendlyKey } = parseToolName(toolName);
  const name = friendlyKey ? localize(friendlyKey) : toolAndConnection(toolName);
  let reason: string | undefined;
  if (always) reason = localize('com_ui_approve_always_scope', { 0: name });
  else if (unavailable) reason = localize(REASONS[unavailable]);
  const items: MenuItemProps[] = [
    {
      id: `${menuId}-always`,
      show: reason != null,
      label: localize('com_ui_approve_always'),
      description: reason,
      icon: <CheckCheck aria-hidden="true" />,
      disabled: !always,
      onClick: onAlways,
    },
    {
      id: `${menuId}-edit`,
      show: onEdit != null,
      label: localize('com_ui_edit_first'),
      icon: <Pencil aria-hidden="true" />,
      onClick: onEdit,
    },
  ];
  /** A held key must not go from opening the menu to granting a permission. */
  const guard = (event: KeyboardEvent) => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
  };
  const label = localize('com_ui_approval_more');
  return (
    <span
      className="flex"
      onKeyDownCapture={guard}
      onKeyDown={(event) => {
        /* The menu is drawn outside this span, and its events still reach it. The Escape that
         * closes the menu is not one that closes the card. */
        const inMenu = !event.currentTarget.contains(event.target as Node);
        if (inMenu && isCancelKey(event.nativeEvent)) event.stopPropagation();
      }}
    >
      <DropdownPopup
        portal
        unmountOnHide
        menuId={menuId}
        isOpen={open}
        setIsOpen={setOpen}
        placement="top-end"
        gutter={4}
        variant="tray"
        items={items}
        className="max-w-[min(20rem,calc(100vw-1rem))]"
        trigger={
          <TooltipAnchor
            description={label}
            side="top"
            showOnHover={!open}
            render={
              <Ariakit.MenuButton
                render={
                  <Button
                    size="compact-touch"
                    variant="submit"
                    disabled={disabled}
                    aria-label={label}
                    shape="split-end"
                  />
                }
              />
            }
          >
            <ChevronDown
              className={cn(
                'size-3.5 transition-transform motion-reduce:transition-none',
                open && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </TooltipAnchor>
        }
      />
    </span>
  );
}
