import { useState, useId } from 'react';
import { Ellipsis } from 'lucide-react';
import * as Ariakit from '@ariakit/react';
import { DropdownPopup, TooltipAnchor, useMediaQuery } from '@librechat/client';
import type { MenuItemProps } from '~/common';
import useChatOptions from '~/hooks/Sharing/useChatOptions';
import { useLocalize } from '~/hooks';

export default function ExportAndShareMenu({
  isSharedButtonEnabled,
  readOnly = false,
  handoffItem,
}: {
  isSharedButtonEnabled: boolean;
  readOnly?: boolean;
  handoffItem?: MenuItemProps;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [isPopoverActive, setIsPopoverActive] = useState(false);
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const { show, items, hasSharedLink, dialogs } = useChatOptions({
    isSharedButtonEnabled,
    readOnly,
    isMenuOpen: isPopoverActive,
    closeMenu: () => setIsPopoverActive(false),
  });

  if (!show && !handoffItem) {
    return null;
  }

  const description = localize(
    hasSharedLink ? 'com_ui_chat_options_link_active' : 'com_ui_chat_options',
  );

  return (
    <>
      <DropdownPopup
        data-icon-motion="off"
        portal={true}
        menuId={menuId}
        focusLoop={true}
        unmountOnHide={true}
        isOpen={isPopoverActive}
        setIsOpen={setIsPopoverActive}
        trigger={
          <TooltipAnchor
            description={description}
            render={
              <Ariakit.MenuButton
                id="export-menu-button"
                aria-label={description}
                className="border-border-light bg-presentation text-text-primary hover:bg-surface-active-alt aria-expanded:bg-surface-active-alt rounded-theme-control duration-theme-fast relative inline-flex size-9 shrink-0 items-center justify-center border transition-colors ease-out disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
              >
                <Ellipsis
                  className="icon-md text-text-primary"
                  aria-hidden="true"
                  focusable="false"
                />
                {hasSharedLink && (
                  <span
                    className="bg-status-info ring-presentation absolute -inset-e-0.5 -top-0.5 size-2 rounded-full ring-2"
                    data-testid="header-shared-link-indicator"
                    aria-hidden="true"
                  />
                )}
              </Ariakit.MenuButton>
            }
          />
        }
        items={handoffItem ? [...(show ? items : []), handoffItem] : items}
        className={isSmallScreen ? '' : 'absolute inset-e-0 top-0 mt-2'}
      />
      {dialogs}
    </>
  );
}
