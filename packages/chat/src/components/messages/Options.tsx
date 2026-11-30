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

function Options({
  children,
  isLast,
  triggerRef,
  menuOpen,
  setMenuOpen,
}: Props): React.JSX.Element {
  const localize = useLocalize();
  const label = localize('com_ui_more_options');
  const id = React.useId();
  const fallback = React.useRef<HTMLButtonElement>(null);
  const ref = triggerRef ?? fallback;
  const [activated, setActivated] = React.useState(false);
  const variant = isLast ? 'message-hover' : 'message-hover-reveal';
  // A mounted Ariakit store subscribes to document events. Activate it on first use
  // so reading a long transcript does not install a listener for every closed menu.
  if (!activated) {
    const open = () => {
      setActivated(true);
      setMenuOpen(true);
    };
    return (
      <Button
        ref={ref}
        variant={variant}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={false}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            open();
          }
        }}
      >
        <Ellipsis className="size-5" aria-hidden="true" />
      </Button>
    );
  }
  return (
    <DropdownPopup
      items={[]}
      menuId={id}
      autoFocusOnShow
      isOpen={menuOpen}
      setIsOpen={setMenuOpen}
      portal
      focusLoop
      mountByState
      finalFocus={ref}
      trigger={
        <Ariakit.MenuButton
          ref={ref}
          render={
            <Button
              data-hover-active={menuOpen || undefined}
              variant={variant}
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

const MessageOptions: React.NamedExoticComponent<Props> = React.memo(
  Options,
  (prev, next) =>
    prev.menuOpen === next.menuOpen &&
    prev.isLast === next.isLast &&
    prev.triggerRef === next.triggerRef &&
    prev.setMenuOpen === next.setMenuOpen &&
    (!next.menuOpen || prev.children === next.children),
);

export default MessageOptions;
