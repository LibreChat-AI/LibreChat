import { memo, useId, useMemo, useState } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { DropdownPopup, buttonVariants } from '@librechat/client';
import type { NavLink } from '~/common';
import type * as t from '~/common';
import { useAskBeforePanelSwitch } from '~/components/Workspace/Page/guard';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { useActivePanel, resolveActivePanel } from '~/Providers';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/**
 * Doubles as the drawer's title: it names the panel you are in and is also how
 * you leave it. Replaces the icon rail's ten unlabelled glyphs with labelled
 * rows, and costs no standing width.
 */
function Switcher({
  links,
  onLeaveInsights,
  onNavigate,
  routeActiveId,
  currentPage,
}: {
  links: NavLink[];
  onLeaveInsights?: () => void;
  onNavigate?: () => void;
  routeActiveId?: string;
  currentPage?: string;
}) {
  const localize = useLocalize();
  const menuId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const { active, setActive } = useActivePanel();

  const askBeforeSwitch = useAskBeforePanelSwitch();
  const panelId = resolveActivePanel(active, links);
  const activeId = routeActiveId ?? panelId;
  const activeLink = links.find((link) => link.id === activeId);

  /** The drawer title describes its contents. The check in the list follows the page. */
  const currentId = links.some((link) => link.id === currentPage) ? currentPage : activeId;

  const items = useMemo<t.MenuItemProps[]>(
    () =>
      links.map((link) => ({
        id: `nav-panel-${link.id}`,
        label: localize(link.title),
        ariaChecked: link.id === currentId,
        className: link.id === currentId ? 'bg-surface-nav-selected' : undefined,
        icon: (
          <span className="text-text-primary flex" aria-hidden="true">
            <SidebarIcon icon={link.icon} className="size-5" />
          </span>
        ),
        onClick: () => {
          if (link.onClick) {
            link.onClick();
            onNavigate?.();
            return;
          }
          const open = () => {
            setActive(link.id);
            if (routeActiveId) {
              onLeaveInsights?.();
            }
          };
          if (link.id === panelId) {
            open();
          } else {
            askBeforeSwitch(open);
          }
        },
      })),
    [
      links,
      panelId,
      currentId,
      localize,
      setActive,
      onNavigate,
      routeActiveId,
      onLeaveInsights,
      askBeforeSwitch,
    ],
  );

  if (!activeLink) {
    return null;
  }

  return (
    <DropdownPopup
      /**
       * The drawer sets a transform, which makes it the containing block for
       * fixed descendants, so an in-place popup would be positioned and clipped
       * relative to it. Portaling escapes that, and the drawer cannot occlude
       * the menu: its z-index only ranks it inside `Root`'s `relative z-0`
       * stacking context, while this lands on `document.body` outside it.
       */
      portal={true}
      data-icon-motion-scope="sidebar"
      menuId={menuId}
      focusLoop={true}
      unmountOnHide={true}
      isOpen={isOpen}
      setIsOpen={setIsOpen}
      items={items}
      minWidth="15rem"
      iconClassName="me-2 size-5"
      trigger={
        <Ariakit.MenuButton
          data-testid="panel-switcher-button"
          aria-label={localize('com_nav_control_panel')}
          aria-expanded={isOpen}
          /**
           * The drawer's primary navigation control, so it takes the shared
           * button's focus ring and transition rather than restating a hover
           * treatment with no visible focus state of its own. Only the layout
           * — filling the row and left-aligning the label — stays local.
           */
          className={cn(
            buttonVariants({ variant: 'ghost' }),
            'text-text-primary h-10 min-w-0 flex-1 justify-start px-2',
          )}
        >
          <SidebarIcon icon={activeLink.icon} className="size-5 shrink-0" />
          {/* Grows so the chevron settles on the trailing edge rather than trailing the label. */}
          <span className="flex-1 truncate text-start text-sm font-medium">
            {localize(activeLink.title)}
          </span>
          <span className="text-text-secondary flex shrink-0" aria-hidden="true">
            <SidebarIcon icon={ChevronDown} className="size-4" enabled={false} />
          </span>
        </Ariakit.MenuButton>
      }
    />
  );
}

export default memo(Switcher);
