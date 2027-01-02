import { useAtomValue } from 'jotai';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Button, SectionIcons, TooltipAnchor } from '@librechat/client';
import { MARKETPLACE_PATH, isPagePath } from '~/components/Workspace/paths';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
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
   * `labels` uses the compact text row for desktop navigation, and `entry` the same row in a
   * list of pages that is always labelled.
   */
  layout?: 'icon' | 'row' | 'labels' | 'entry';
}

/** Marketplace entry in the sidebar. Self-gated on marketplace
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
  const { pathname } = useLocation();
  /** Any marketplace page (browse, a listing, the review queue) is this destination. */
  const current = isPagePath(pathname, MARKETPLACE_PATH);

  if (!showAgentMarketplace) {
    return null;
  }

  const isRow = layout !== 'icon';

  /** Composed through the shared button so the focus ring, hover fill and theme
   *  timing come from the primitive rather than being restated: a hand-rolled
   *  version of this had no focus ring at all. `asChild` keeps it a router Link,
   *  so modifier- and middle-clicks still open the marketplace in a new tab, and
   *  those stay on the current page and so must not dismiss. */
  const label = localize('com_agents_marketplace');
  const go = () => {
    navigate(MARKETPLACE_PATH);
    onNavigate?.();
  };
  const content = (
    <>
      <SidebarIcon icon={SectionIcons.marketplace} className="h-5 w-5 shrink-0" />
      {layout === 'entry' && <span>{label}</span>}
      {layout === 'row' && (
        <span className="text-text-primary min-w-0 truncate text-sm font-medium">{label}</span>
      )}
      {(layout === 'icon' || layout === 'labels') && (
        <span data-sidebar-navigation-label="" aria-hidden={layout === 'icon'}>
          {label}
        </span>
      )}
    </>
  );
  const shared = {
    variant: 'nav',
    size: layout === 'labels' || layout === 'entry' ? 'nav-row' : layout,
    className: cn('shrink-0', isRow ? 'w-full justify-start' : 'h-9 w-9'),
  } as const;

  /** A router Link on every page, so modifier- and middle-clicks still open a new tab; on a
   *  marketplace page it is the current destination (`aria-current`) and leads back to browse. */
  const button = (
    <Button asChild {...shared}>
      <Link
        to={MARKETPLACE_PATH}
        aria-current={current ? 'page' : undefined}
        data-testid="nav-agents-marketplace-button"
        aria-label={isRow ? undefined : label}
        onClick={(event) => {
          if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
            return;
          }
          /* An editor with unsaved edits asks first; leaving it here would drop them. */
          if (guard) {
            event.preventDefault();
            guard(go);
            return;
          }
          onNavigate?.();
        }}
      >
        {content}
      </Link>
    </Button>
  );

  if (layout === 'row' || layout === 'entry') {
    return button;
  }

  return (
    <TooltipAnchor side={side} description={label} enabled={layout !== 'labels'} render={button} />
  );
}
