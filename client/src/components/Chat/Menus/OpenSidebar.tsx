import { useParams } from 'react-router-dom';
import { TooltipAnchor, Button, Sidebar } from '@librechat/client';
import type { MouseEvent } from 'react';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { useOtherWaitingCount } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

export const CLOSE_SIDEBAR_ID = 'close-sidebar-button';
export const OPEN_SIDEBAR_ID = 'open-sidebar-button';

/**
 * `testId` exists because the sidebar rail publishes `open-sidebar-button` for its own
 * collapsed toggle. Any caller that can stay mounted alongside the rail must claim a
 * distinct id, or `getByTestId` resolves to two elements.
 */
export default function OpenSidebar({
  className,
  testId = OPEN_SIDEBAR_ID,
}: {
  className?: string;
  testId?: string;
}) {
  const localize = useLocalize();
  const { setSidebarOpen } = useSidebarToggle();
  const tooltipDescription = useShortcutHint('toggleSidebar', localize('com_nav_open_sidebar'));
  /** Another chat that waits is out of sight while the list is closed. */
  const { conversationId } = useParams();
  const waiting = useOtherWaitingCount(conversationId);
  const ariaKey = useShortcutAriaKey('toggleSidebar');

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    const opener = event.currentTarget;
    const mode = setSidebarOpen(true);
    if (mode === 'none') {
      /** Desktop only: the expanded panel claims `CLOSE_SIDEBAR_ID` and has
       * no commit-driven handoff of its own. The mobile drawer focuses its
       * toggle from the commit itself; a second timer there would steal
       * focus back from a keyboard user who has already tabbed onward. */
      setTimeout(() => {
        if (document.activeElement === opener || document.activeElement === document.body) {
          document.getElementById(CLOSE_SIDEBAR_ID)?.focus();
        }
      }, 250);
    }
  };

  return (
    <TooltipAnchor
      description={tooltipDescription}
      render={
        <Button
          id={OPEN_SIDEBAR_ID}
          size="icon"
          variant="header-action"
          data-testid={testId}
          data-icon-motion-scope="sidebar"
          aria-label={
            waiting > 0
              ? `${localize('com_nav_open_sidebar')}, ${localize('com_a11y_chats_waiting_section', { count: waiting })}`
              : localize('com_nav_open_sidebar')
          }
          aria-expanded={false}
          aria-controls="chat-history-nav"
          aria-keyshortcuts={ariaKey}
          className={cn('relative', className)}
          onClick={handleClick}
        >
          {waiting > 0 && (
            <span
              aria-hidden="true"
              className="ring-presentation bg-status-warning absolute -end-0.5 -top-0.5 size-2 rounded-full ring-2"
            />
          )}
          <SidebarIcon
            icon={Sidebar}
            animation="panel-left-open"
            className="size-4 rtl:-scale-x-100"
          />
        </Button>
      }
    />
  );
}
