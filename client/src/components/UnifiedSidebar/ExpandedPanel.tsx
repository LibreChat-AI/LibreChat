import { memo, useRef, useCallback, useMemo, useLayoutEffect, Suspense } from 'react';
import { useAtomValue } from 'jotai';
import { SquarePen } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { EModelEndpoint } from 'librechat-data-provider';
import { Skeleton, Sidebar, Button, TooltipAnchor, pxToRem } from '@librechat/client';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import type { NavLink } from '~/common';
import { COLLAPSED_WIDTH, LABELED_WIDTH, TRANSITION_MS, EASING } from './constants';
import { useShortcutAriaKey, useShortcutHint } from '~/hooks/useKeyboardShortcuts';
import { useActivePanel, resolveActivePanel, DEFAULT_PANEL } from '~/Providers';
import AgentMarketplaceButton from '~/components/Nav/AgentMarketplaceButton';
import { CLOSE_SIDEBAR_ID } from '~/components/Chat/Menus/OpenSidebar';
import useDirection, { inlineSide } from '~/hooks/Nav/useDirection';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { useRailReadiness } from '~/hooks/Nav/useSidebarReadiness';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import WorkspaceToggle from '~/components/Workspace/Toggle';
import { DEFAULT_APP_TITLE } from '~/utils/documentTitle';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { useGetStartupConfig } from '~/data-provider';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import Credits from '~/components/Balance/Credits';
import { useLocalize } from '~/hooks';
import './navigation.css';
import { workspacePanel } from '~/components/Workspace/presentation';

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
            href="/c/new"
            data-testid="new-chat-button"
            aria-label={localize('com_ui_new_chat')}
            aria-keyshortcuts={ariaKey}
            onClick={onNewChat}
          >
            <SidebarIcon icon={SquarePen} className="h-5 w-5 shrink-0" />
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
  expanded,
  setActive,
  onExpand,
  onCollapse,
  onNavigate,
  onLeaveInsights,
  showLabels,
}: {
  link: NavLink;
  isActive: boolean;
  expanded: boolean;
  setActive: (id: string) => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  onNavigate?: () => void;
  onLeaveInsights?: () => void;
  showLabels: boolean;
}) {
  const localize = useLocalize();
  const tooltipSide = inlineSide(useDirection(), 'end');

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
      if (!isActive) {
        setActive(link.id);
      }
      if (!expanded) {
        onExpand?.();
      } else {
        onLeaveInsights?.();
      }
    },
    [link, isActive, setActive, expanded, onExpand, onCollapse, onNavigate, onLeaveInsights],
  );

  const button = (
    <Button
      size={showLabels ? 'nav-row' : 'icon'}
      variant="nav"
      aria-label={localize(link.title)}
      aria-pressed={isActive}
      disabled={link.disabled}
      data-testid={`nav-panel-${link.id}`}
      className={showLabels ? 'w-full shrink-0' : 'h-9 w-9 max-w-full shrink-0'}
      onClick={handleClick}
    >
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
  const { active, setActive } = useActivePanel();
  const effectiveActive = resolveActivePanel(active, links);
  const isInsightsRoute = location.pathname.startsWith('/insights');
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

  const selectedPanel = workspace ? workspacePanel(location.pathname) : effectiveActive;
  const toggleLabel = expanded ? 'com_nav_close_sidebar' : 'com_nav_open_sidebar';
  const toggleClick = expanded ? onCollapse : onExpand;
  const toggleSidebarHint = useShortcutHint('toggleSidebar', localize(toggleLabel));
  const toggleSidebarAriaKey = useShortcutAriaKey('toggleSidebar');
  const { data: config } = useGetStartupConfig();
  const root = useRef<HTMLDivElement>(null);
  const held = useRef(false);
  /** The toggle changes parent when the labels flip, which drops focus to the page: hand it
   *  to the toggle that replaces it. */
  useLayoutEffect(() => {
    if (!held.current) {
      return;
    }
    held.current = false;
    const active = document.activeElement;
    if (active == null || active === document.body) {
      root.current?.querySelector<HTMLElement>('[data-testid$="-sidebar-button"]')?.focus();
    }
  }, [showLabels]);
  const toggle = workspace ? (
    <WorkspaceToggle header={showLabels} />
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

  const seat = (node: ReactNode) => (
    <span
      className="contents"
      onFocus={() => {
        held.current = true;
      }}
      onBlur={() => {
        held.current = false;
      }}
    >
      {node}
    </span>
  );

  return (
    <div
      ref={root}
      data-sidebar-labels={showLabels}
      data-sidebar-transition={animateLayout ? undefined : 'none'}
      className="border-border-light bg-surface-sidebar flex h-full shrink-0 flex-col gap-2 border-e px-2 pb-2"
      style={
        {
          width: pxToRem(showLabels ? LABELED_WIDTH : COLLAPSED_WIDTH),
          '--sidebar-navigation-duration': `${TRANSITION_MS}ms`,
          '--sidebar-navigation-easing': EASING,
        } as CSSProperties
      }
    >
      <div className="border-border-light -mx-2 flex h-[calc(var(--chrome-bar-h)+1px)] shrink-0 items-center gap-2 border-b px-2">
        <img src="assets/logo.svg" alt="" className="size-9 shrink-0 object-contain p-1" />
        {showLabels && (
          <span className="text-text-primary min-w-0 flex-1 truncate text-base font-semibold">
            {config?.appTitle || DEFAULT_APP_TITLE}
          </span>
        )}
        {showLabels && seat(toggle)}
      </div>
      {!showLabels && seat(toggle)}
      <NewChatButton
        setActive={setActive}
        switchToHistory={switchToHistory}
        showLabels={showLabels}
      />
      {coreReady ? (
        <>
          <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-x-hidden overflow-y-auto">
            <AgentMarketplaceButton layout={showLabels ? 'labels' : 'icon'} />
            {visibleLinks.map((link) => (
              <NavIconButton
                key={link.id}
                link={link}
                isActive={
                  link.id === 'insights'
                    ? isInsightsRoute
                    : !isInsightsRoute && link.id === selectedPanel
                }
                expanded={expanded ?? true}
                setActive={setActive}
                onExpand={onExpand}
                onCollapse={onCollapse}
                onNavigate={onNavigate}
                onLeaveInsights={isInsightsRoute ? onLeaveInsights : undefined}
                showLabels={showLabels}
              />
            ))}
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
