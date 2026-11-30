import React from 'react';
import { Ellipsis } from 'lucide-react';
import * as Ariakit from '@ariakit/react';
import { Button, DropdownPopup, useLocalize } from '@librechat/client';
import type { RefObject, ReactNode } from 'react';

type Props = {
  children: ReactNode;
  isLast?: boolean;
  triggerRef?: RefObject<HTMLButtonElement>;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
};

export default function Options({
  children,
  isLast,
  triggerRef,
  menuOpen,
  setMenuOpen,
}: Props): React.JSX.Element {
  const localize = useLocalize();
  const label = localize('com_ui_more_options');
  return (
    <DropdownPopup
      items={[]}
      menuId={React.useId()}
      isOpen={menuOpen}
      setIsOpen={setMenuOpen}
      portal
      focusLoop
      mountByState
      finalFocus={triggerRef}
      trigger={
        <Ariakit.MenuButton
          ref={triggerRef}
          render={
            <Button
              data-hover-active={menuOpen || undefined}
              variant={isLast ? 'message-hover' : 'message-hover-reveal'}
              aria-label={label}
            />
          }
        >
          <Ellipsis className="size-5" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
    >
      {children}
    </DropdownPopup>
  );
}
