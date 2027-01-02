import { memo, useCallback, useMemo, Suspense } from 'react';
import { useAtomValue } from 'jotai';
import { EModelEndpoint } from 'librechat-data-provider';
import { useLocation, useParams } from 'react-router-dom';
import { Button, Sidebar, pxToRem, Skeleton, SectionIcons, TooltipAnchor } from '@librechat/client';
import type { CSSProperties, MouseEvent } from 'react';
import type { NavLink } from '~/common';
import { COLLAPSED_WIDTH, LABELED_WIDTH, PAGES_WIDTH, TRANSITION_MS, EASING } from './constants';
import { useAskBeforePanelSwitch, leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { useActivePanel, resolveActivePanel, DEFAULT_PANEL } from '~/Providers';
import AgentMarketplaceButton from '~/components/Nav/AgentMarketplaceButton';
import { CLOSE_SIDEBAR_ID } from '~/components/Chat/Menus/OpenSidebar';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import { useRailReadiness } from '~/hooks/Nav/useSidebarReadiness';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import WorkspaceToggle from '~/components/Workspace/Toggle';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { useEdgeFade } from '~/components/ui/EdgeFades';
import { useOtherWaitingCount } from '~/data-provider';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import { UpdateButton } from '~/components/Update';
import Credits from '~/components/Balance/Credits';
import { withBasePath } from '~/utils/redirect';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import './navigation.css';
import { INSIGHTS_PATH, MARKETPLACE_PATH, isPagePath } from '~/components/Workspace/paths';
import { workspacePanel } from '~/components/Workspace/presentation';
import Recents from './Recents';
import Brand from './Brand';

const AccountSettings = lazyWithRecovery(() => import('~/components/Nav/AccountSettings'));

const NewChatButton = memo(function NewChatButton({
  setActive,
  switchToHistory,
  showLabels,
}: {
  setActive: (id: string) => void;
  switchToHistory: boolean;
  showLabels: boolean;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const tooltipDescription = useShortcutHint('newChat', localize('com_ui_new_chat'));
  const ariaKey = useShortcutAriaKey('newChat');

  const handlePanelSwitch = useCallback(() => {
    if (switchToHistory) {
      setActive(DEFAULT_PANEL);
    }
  }, [switchToHistory, setActive]);

  const { handleNewChatClick } = useNewChat({ onNewChat: handlePanelSwitch });
  const guard = useAtomValue(leaveGuardAtom);
  /** A new chat leaves the open editor: with unsaved edits it asks first. A modified click
   *  opens a tab and leaves this page as it is. */
  const onNewChat = (event: MouseEvent<HTMLElement>) => {
    const plain = event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey;
    if (guard && plain) {
      event.preventDefault();
      guard(() => handleNewChatClick(event));
      return;
    }
    handleNewChatClick(event);
  };

  return (
    <TooltipAnchor
      side={tooltipSide}
      description={tooltipDescription}
      enabled={!showLabels}
      render={
        <Button
          asChild
          variant="nav"
          size={showLabels ? 'nav-row' : 'icon'}
          className={showLabels ? 'w-full shrink-0' : 'h-9 w-9 shrink-0'}
        >
          <a
            href={withBasePath('/c/new')}
            data-testid="new-chat-button"
            aria-label={localize('com_ui_new_chat')}
            aria-keyshortcuts={ariaKey}
            onClick={onNewChat}
          >
            <SidebarIcon icon={SectionIcons.newChat} className="h-5 w-5 shrink-0" />
            <span data-sidebar-navigation-label="" aria-hidden={!showLabels}>
              {localize('com_ui_new_chat')}
            </span>
          </a>
        </Button>
      }
    />
  );
});

const NavIconButton = memo(function NavIconButton({
  link,
  isActive,
  isCurrent,
  expanded,
  setActive,
  onExpand,
  onCollapse,
  onNavigate,
  onLeaveInsights,
  showLabels,
  waitingCount = 0,
}: {
  link: NavLink;
  /** Its panel is the open one, so a click folds it away. */
  isActive: boolean;
  /** It is the entry marked in the rail. */
  isCurrent: boolean;
  expanded: boolean;
  setActive: (id: string) => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  onNavigate?: () => void;
  onLeaveInsights?: () => void;
  showLabels: boolean;
  /** Other chats waiting for an answer while this entry's list is out of sight. */
  waitingCount?: number;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const askBeforeSwitch = useAskBeforePanelSwitch();

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      if (link.onClick) {
        link.onClick(e);
        onNavigate?.();
        return;
      }
      if (isActive && expanded) {
        onCollapse?.();
        return;
      }
      const open = () => {
        setActive(link.id);
        if (!expanded) {
          onExpand?.();
        } else {
          onLeaveInsights?.();
        }
      };
      if (isActive) {
        open();
      } else {
        askBeforeSwitch(open);
      }
    },
    [
      link,
      isActive,
      setActive,
      expanded,
      onExpand,
      onCollapse,
      onNavigate,
      onLeaveInsights,
      askBeforeSwitch,
    ],
  );

  const button = (
    <Button
      size={showLabels ? 'nav-row' : 'icon'}
      variant="nav"
      aria-label={
        waitingCount > 0
          ? `${localize(link.title)}, ${localize('com_a11y_chats_waiting_section', { count: waitingCount })}`
          : localize(link.title)
      }
      aria-pressed={isCurrent}
      data-panel-active={isActive}
      disabled={link.disabled}
      data-testid={`nav-panel-${link.id}`}
      className={cn('relative', showLabels ? 'w-full shrink-0' : 'h-9 w-9 max-w-full shrink-0')}
      onClick={handleClick}
    >
      {waitingCount > 0 && (
        <span
          aria-hidden="true"
          className="bg-status-warning ring-surface-sidebar absolute start-6 top-1.5 size-2 rounded-full ring-2"
        />
      )}
      <SidebarIcon icon={link.icon} className="h-5 w-5 shrink-0" />
      <span data-sidebar-navigation-label="" aria-hidden={!showLabels}>
        {localize(link.title)}
      </span>
    </Button>
  );
  return (
    <TooltipAnchor
      description={localize(link.title)}
      side={tooltipSide}
      enabled={!showLabels}
      render={button}
    />
  );
});

function ExpandedPanel({
  links,
  expanded = true,
  onCollapse,
  onExpand,
  onNavigate,
  onLeaveInsights,
  switchToHistory,
  showLabels = false,
  workspace = false,
  animateLayout = true,
}: {
  links: NavLink[];
  expanded?: boolean;
  onCollapse?: () => void;
  onExpand?: () => void;
  onNavigate?: () => void;
  onLeaveInsights?: () => void;
  switchToHistory: boolean;
  showLabels?: boolean;
  workspace?: boolean;
  animateLayout?: boolean;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');
  const location = useLocation();
  const { conversationId } = useParams();
  const otherWaitingCount = useOtherWaitingCount(conversationId);
  const { active, setActive } = useActivePanel();
  const effectiveActive = resolveActivePanel(active, links);
  const isInsightsRoute = isPagePath(location.pathname, INSIGHTS_PATH);
  /** The marketplace entry marks itself there, so no panel entry is current alongside it. */
  const isMarketplaceRoute = isPagePath(location.pathname, MARKETPLACE_PATH);
  const hasAgentsLink = links.some((link) => link.id === EModelEndpoint.agents);
  const hasParametersLink = links.some((link) => link.id === 'parameters');
  const hasMcpLink = links.some((link) => link.id === 'mcp-builder');
  const { coreReady, parametersReady, mcpReady } = useRailReadiness({
    workspace,
    isInsightsRoute,
    hasAgentsLink,
    hasParametersLink,
    hasMcpLink,
  });

  /** Hold capability-gated sections until their deciding queries settle so established
   *  rail buttons do not jump vertically across sequential hydration waves. */
  const visibleLinks = useMemo(() => {
    if (!coreReady) {
      return [];
    }
    let cutoff = links.length;
    if (!parametersReady) {
      const tailIndex = links.findIndex(
        (link) => link.id === 'mcp-builder' || link.id === 'insights',
      );
      if (tailIndex >= 0) {
        cutoff = Math.min(cutoff, tailIndex);
      }
    }
    if (!mcpReady) {
      const insightsIndex = links.findIndex((link) => link.id === 'insights');
      if (insightsIndex >= 0) {
        cutoff = Math.min(cutoff, insightsIndex);
      }
    }
    return cutoff === links.length ? links : links.slice(0, cutoff);
  }, [coreReady, parametersReady, mcpReady, links]);

  const hasChats = workspace && showLabels;
  const labeledWidth = pxToRem(workspace ? PAGES_WIDTH : LABELED_WIDTH);
  const routePanel = workspacePanel(location.pathname);
  const selectedPanel = workspace ? routePanel : effectiveActive;
  /** Mark the page while keeping the open panel's click and shortcut behavior. If the
   *  page has no visible entry, selection stays with the panel. */
  const currentPage = visibleLinks.some((link) => link.id === routePanel) ? routePanel : undefined;
  const toggleLabel = expanded ? 'com_nav_close_sidebar' : 'com_nav_open_sidebar';
  const toggleClick = expanded ? onCollapse : onExpand;
  const toggleSidebarHint = useShortcutHint('toggleSidebar', localize(toggleLabel));
  const toggleSidebarAriaKey = useShortcutAriaKey('toggleSidebar');
  const edgeFade = useEdgeFade<HTMLDivElement>();
  const toggle = workspace ? (
    <WorkspaceToggle />
  ) : (
    <TooltipAnchor
      side={tooltipSide}
      description={toggleSidebarHint}
      render={
        <Button
          id={expanded ? CLOSE_SIDEBAR_ID : undefined}
          data-testid={expanded ? 'close-sidebar-button' : 'open-sidebar-button'}
          size="icon"
          variant="nav"
          aria-label={localize(toggleLabel)}
          aria-expanded={expanded}
          aria-keyshortcuts={toggleSidebarAriaKey}
          className="h-9 w-9 shrink-0"
          onClick={() => toggleClick?.()}
        >
          <SidebarIcon
            icon={Sidebar}
            animation={expanded ? 'panel-left-close' : 'panel-left-open'}
            className="h-5 w-5 shrink-0 rtl:-scale-x-100"
          />
        </Button>
      }
    />
  );

  return (
    <div
      data-icon-motion-scope="sidebar"
      data-sidebar-labels={showLabels}
      data-sidebar-pages={workspace || undefined}
      data-sidebar-transition={animateLayout ? undefined : 'none'}
      className="border-border-light bg-surface-sidebar flex h-full shrink-0 flex-col gap-2 border-e px-2 pb-2"
      style={
        {
          width: showLabels ? labeledWidth : pxToRem(COLLAPSED_WIDTH),
          '--sidebar-labeled-width': labeledWidth,
          '--sidebar-navigation-duration': `${TRANSITION_MS}ms`,
          '--sidebar-navigation-easing': EASING,
        } as CSSProperties
      }
    >
      <div className="border-border-light relative -mx-2 flex h-[calc(var(--chrome-bar-h)+1px)] shrink-0 items-center border-b px-2">
        <div
          data-sidebar-brand=""
          aria-hidden={!showLabels}
          className="pointer-events-none absolute inset-y-0 start-2 end-12 flex items-center gap-2"
        >
          <Brand />
        </div>
        <div className="ms-auto">{toggle}</div>
      </div>
      <NewChatButton
        setActive={setActive}
        switchToHistory={switchToHistory}
        showLabels={showLabels}
      />
      {coreReady ? (
        <>
          {/* A scroll container clips what its rows draw outside themselves, so it reaches into
              the rail's padding to leave room for their focus rings without moving them. */}
          <div
            className={cn(
              '-mx-2 -my-1.5 flex min-h-0 flex-1 scroll-py-1.5 flex-col gap-1 overflow-x-hidden overflow-y-auto px-2 py-1.5',
              /* With chats it is long enough to scroll, so its edges fade like the other lists. */
              hasChats && 'scroll-pt-7 scroll-pb-9 pb-8',
            )}
            /* Always heard, so that the fade knows where the list stands when the chats return. */
            {...(hasChats ? edgeFade : { onScroll: edgeFade.onScroll })}
          >
            <AgentMarketplaceButton layout={showLabels ? 'labels' : 'icon'} />
            {visibleLinks.map((link) => {
              /* On the Insights page its row is the active one, and on a marketplace page none
                 is; elsewhere the open panel's row is, the Insights panel included. */
              const isActive = isInsightsRoute
                ? link.id === 'insights'
                : !isMarketplaceRoute && link.id === selectedPanel;
              return (
                <NavIconButton
                  key={link.id}
                  link={link}
                  isActive={isActive}
                  isCurrent={currentPage != null ? link.id === currentPage : isActive}
                  expanded={expanded ?? true}
                  setActive={setActive}
                  onExpand={onExpand}
                  onCollapse={onCollapse}
                  onNavigate={onNavigate}
                  onLeaveInsights={isInsightsRoute ? onLeaveInsights : undefined}
                  showLabels={showLabels}
                  waitingCount={
                    link.id === DEFAULT_PANEL &&
                    currentPage !== DEFAULT_PANEL &&
                    !(isActive && expanded)
                      ? otherWaitingCount
                      : 0
                  }
                />
              );
            })}
            {hasChats && <Recents />}
          </div>
        </>
      ) : (
        <div className="min-h-0 flex-1" data-testid="sidebar-rail-loading" aria-busy="true" />
      )}

      {/* Keep Credits and AccountSettings as sibling flex items below the `flex-1` rail
          list rather than inside a shared `mt-auto` wrapper: mounting or unmounting Credits
          then shrinks only the scroll region's bottom without displacing AccountSettings. */}
      <div className="shrink-0 empty:hidden">
        <Credits labels={showLabels} />
      </div>
      {/* An open panel says it in a line of its own, beside the account button. */}
      {(workspace || !expanded) && <UpdateButton labels={showLabels} />}
      <div className="shrink-0">
        <Suspense
          fallback={
            <Skeleton className={showLabels ? 'h-12 w-full rounded-xl' : 'h-9 w-9 rounded-lg'} />
          }
        >
          <AccountSettings collapsed={!showLabels} />
        </Suspense>
      </div>
    </div>
  );
}

export default memo(ExpandedPanel);
