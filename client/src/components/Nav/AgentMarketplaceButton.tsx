import { useAtomValue } from 'jotai';
import { LayoutGrid } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, TooltipAnchor } from '@librechat/client';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { MARKETPLACE_PATH } from '~/components/Workspace/paths';
import { useLocalize, useShowMarketplace } from '~/hooks';
import { cn } from '~/utils';

interface AgentMarketplaceButtonProps {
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

/** Agent Marketplace entry in the sidebar. Self-gated on marketplace
 *  permissions, so a deployment without access is left with no gap. */
export default function AgentMarketplaceButton({
  side = 'right',
  onNavigate,
  layout = 'icon',
}: AgentMarketplaceButtonProps) {
  const localize = useLocalize();
  const showAgentMarketplace = useShowMarketplace();
  const guard = useAtomValue(leaveGuardAtom);
  const navigate = useNavigate();

  if (!showAgentMarketplace) {
    return null;
  }

  const isRow = layout !== 'icon';

  /** Composed through the shared button so the focus ring, hover fill and theme
   *  timing come from the primitive rather than being restated: a hand-rolled
   *  version of this had no focus ring at all. `asChild` keeps it a router Link,
   *  so modifier- and middle-clicks still open the marketplace in a new tab, and
   *  those stay on the current page and so must not dismiss. */
  const button = (
    <Button
      asChild
      variant="nav"
      size={layout === 'labels' ? 'nav-row' : layout}
      className={cn('shrink-0', isRow ? 'w-full justify-start' : 'h-9 w-9')}
    >
      <Link
        to={MARKETPLACE_PATH}
        data-testid="nav-agents-marketplace-button"
        aria-label={isRow ? undefined : localize('com_agents_marketplace')}
        onClick={(event) => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
          }
          /* An editor with unsaved edits asks first; leaving it here would drop them. */
          if (guard) {
            event.preventDefault();
            guard(() => {
              navigate(MARKETPLACE_PATH);
              onNavigate?.();
            });
            return;
          }
          onNavigate?.();
        }}
      >
        <SidebarIcon icon={LayoutGrid} className="h-5 w-5 shrink-0" />
        {layout === 'row' ? (
          <span className="text-text-primary min-w-0 truncate text-sm font-medium">
            {localize('com_agents_marketplace')}
          </span>
        ) : (
          <span data-sidebar-navigation-label="" aria-hidden={layout === 'icon'}>
            {localize('com_agents_marketplace')}
          </span>
        )}
      </Link>
    </Button>
  );

  if (layout === 'row') {
    return button;
  }

  return (
    <TooltipAnchor
      side={side}
      description={localize('com_agents_marketplace')}
      enabled={layout !== 'labels'}
      render={button}
    />
  );
}
