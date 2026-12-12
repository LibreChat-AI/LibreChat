import { useAtomValue } from 'jotai';
import { Link, useNavigate } from 'react-router-dom';
import { Button, TooltipAnchor } from '@librechat/client';
import type { LucideIcon } from 'lucide-react';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { cn } from '~/utils';

export interface PageLinkProps {
  /** Which way the tooltip opens: the desktop rail is a left edge, the mobile
   *  drawer header is a top edge. Ignored by the `row` layout, which has no
   *  tooltip to place. */
  side?: 'right' | 'bottom';
  /** Mobile dismisses the drawer on navigation; the desktop rail stays put. */
  onNavigate?: () => void;
  /**
   * `icon` is the rail's square, labelled by a tooltip. `row` is a full-width
   * entry carrying its own label, for the mobile drawer: an icon in a header
   * strip is the easiest thing there to miss, and the list it now heads is
   * where someone already looks for somewhere to go.
   * `labels` uses the compact text row for desktop navigation.
   */
  layout?: 'icon' | 'row' | 'labels';
}

/** A sidebar entry that opens a page, such as the Agent Marketplace. */
export default function PageLink({
  to,
  icon,
  label,
  testId,
  side = 'right',
  onNavigate,
  layout = 'icon',
}: PageLinkProps & { to: string; icon: LucideIcon; label: string; testId: string }) {
  const guard = useAtomValue(leaveGuardAtom);
  const navigate = useNavigate();
  const isRow = layout !== 'icon';

  /** Composed through the shared button so the focus ring, hover fill and theme
   *  timing come from the primitive rather than being restated: a hand-rolled
   *  version of this had no focus ring at all. `asChild` keeps it a router Link,
   *  so modifier- and middle-clicks still open the page in a new tab, and
   *  those stay on the current page and so must not dismiss. */
  const button = (
    <Button
      asChild
      variant="nav"
      size={layout === 'labels' ? 'nav-row' : layout}
      className={cn('shrink-0', isRow ? 'w-full justify-start' : 'h-9 w-9')}
    >
      <Link
        to={to}
        data-testid={testId}
        aria-label={isRow ? undefined : label}
        onClick={(event) => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
          }
          /* An editor with unsaved edits asks first; leaving it here would drop them. */
          if (guard) {
            event.preventDefault();
            guard(() => {
              navigate(to);
              onNavigate?.();
            });
            return;
          }
          onNavigate?.();
        }}
      >
        <SidebarIcon icon={icon} className="h-5 w-5 shrink-0" />
        {layout === 'row' ? (
          <span className="text-text-primary min-w-0 truncate text-sm font-medium">{label}</span>
        ) : (
          <span data-sidebar-navigation-label="" aria-hidden={layout === 'icon'}>
            {label}
          </span>
        )}
      </Link>
    </Button>
  );

  if (layout === 'row') {
    return button;
  }

  return (
    <TooltipAnchor side={side} description={label} enabled={layout !== 'labels'} render={button} />
  );
}
