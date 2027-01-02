import { useCallback, useState, useEffect, useRef, memo } from 'react';
import { useAtom } from 'jotai';
import { useForm } from 'react-hook-form';
import { ChatProvider } from '@librechat/chat/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button, pxToRem, useRemScale, useMediaQuery } from '@librechat/client';
import type { CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react';
import type { ChatFormValues } from '~/common';
import {
  COLLAPSED_WIDTH,
  LABELED_WIDTH,
  PAGES_WIDTH,
  EXPANDED_MIN,
  TRANSITION_MS,
  EASING,
  MOBILE_DRAWER_TRANSITION,
  DRAWER_Z_INDEX,
  MOBILE_DRAWER_ID,
  MOBILE_DRAWER_WIDTH,
  DRAWER_UNPAINTED,
} from './constants';
import useSidebarToggle, { desktopToggleInstantAtom } from '~/hooks/Nav/useSidebarToggle';
import { isWorkspaceRoute, workspacePanel } from '~/components/Workspace/presentation';
import { filesDialogTriggerAtom, showFilesDialogAtom } from '~/store/filesDialog';
import { MobileHeader, MobileBottomBar, MobileShortcutTargets } from './mobile';
import AgentMarketplaceButton from '~/components/Nav/AgentMarketplaceButton';
import { MyFilesModal } from '~/components/Chat/Input/Files/MyFilesModal';
import useUnifiedSidebarLinks from '~/hooks/Nav/useUnifiedSidebarLinks';
import { ChatFormProvider, ActivePanelProvider } from '~/Providers';
import useConversationTitles from '~/hooks/Conversations/useTitles';
import SidebarIcon from '~/components/UnifiedSidebar/icons/Icon';
import { createResizeMeasure, resizeTarget } from './resize';
import useSidebarState from '~/hooks/Nav/useSidebarState';
import useSidebarSlide from '~/hooks/Nav/useSidebarSlide';
import { useEdgeFade } from '~/components/ui/EdgeFades';
import SidePanelNav from '~/components/SidePanel/Nav';
import { useAuthContext, useLocalize } from '~/hooks';
import { UpdateLine } from '~/components/Update';
import Recents from './Recents';
import Sidebar from './Sidebar';
import { cn } from '~/utils';
import './navigation.css';
import { INSIGHTS_PATH, MARKETPLACE_PATH, isPagePath } from '~/components/Workspace/paths';

function getInitialWidth(): number {
  const saved = localStorage.getItem('side:width');
  const parsed = saved ? Number(saved) : Number.NaN;
  return Number.isFinite(parsed) ? Math.max(parsed, EXPANDED_MIN) : EXPANDED_MIN;
}

/**
 * Isolates the root pane's chat contract subscriptions from the sidebar layout.
 * Atom changes (e.g. during streaming) only re-render `ChatProvider` and the
 * active panel, not the sidebar shell, resize logic, or icon strip, because
 * atom subscriptions don't propagate to parent components.
 */
function SidebarChatProvider({ children }: { children: ReactNode }) {
  const sidebarFormMethods = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  return (
    <ChatFormProvider {...sidebarFormMethods}>
      <ChatProvider index={0}>{children}</ChatProvider>
    </ChatFormProvider>
  );
}

/** Writes the titles of new chats in the page layout, where a list of them is not always there
 *  to do it: one owner for the menu and the Chats page, so neither drops what the other asked. */
export function TitleWriter() {
  const { isAuthenticated } = useAuthContext();
  useConversationTitles(isAuthenticated);
  return null;
}

function UnifiedSidebar({
  isSliding = false,
  switchToHistory,
  showLabels = false,
  presentation = 'panel',
  configSettled = true,
}: {
  isSliding?: boolean;
  /** The user's "new chat returns to the chat list" preference. App-global
   *  shell state the sidebar only reads, so the host passes it in. */
  switchToHistory: boolean;
  /** Effective layout, resolved against any enforced organization setting by the host. */
  showLabels?: boolean;
  presentation?: 'panel' | 'workspace';
  /** False while initial startup config is still loading; suppresses width transitions
   *  until after the resolved layout commits so config hydration never animates layout. */
  configSettled?: boolean;
}) {
  const localize = useLocalize();
  const location = useLocation();
  const navigate = useNavigate();
  const { isSmallScreen, expanded } = useSidebarState();
  const [showFiles, setShowFiles] = useAtom(showFilesDialogAtom);
  const [filesDialogTrigger, setFilesDialogTrigger] = useAtom(filesDialogTriggerAtom);
  const [desktopToggleInstant, setDesktopToggleInstant] = useAtom(desktopToggleInstantAtom);
  const { setSidebarOpen } = useSidebarToggle();
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [sidebarWidth, setSidebarWidth] = useState(getInitialWidth);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const remScale = useRemScale();
  const [allowLayoutTransition, setAllowLayoutTransition] = useState(configSettled);
  const asideRef = useRef<HTMLElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const separatorRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  /** Defer enabling desktop transitions until one animation frame after startup config
   *  has settled so any late per-tenant/override layout update snaps once instead of
   *  animating across multiple layout-shift frames, while user toggles keep animating. */
  useEffect(() => {
    if (!configSettled) {
      setAllowLayoutTransition(false);
      return;
    }
    if (allowLayoutTransition) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      setAllowLayoutTransition(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [configSettled, allowLayoutTransition]);

  /** A closed drawer stays mounted. Its chats are asked for once it has been opened. */
  const [drawerOpened, setDrawerOpened] = useState(false);
  const edgeFade = useEdgeFade<HTMLDivElement>();
  if (isSmallScreen && expanded && !drawerOpened) {
    setDrawerOpened(true);
  }

  const links = useUnifiedSidebarLinks();
  const isInsightsRoute = isPagePath(location.pathname, INSIGHTS_PATH);
  const isWorkspacePath = isWorkspaceRoute(location.pathname);
  const currentPage = workspacePanel(location.pathname);
  const workspaceActiveId = presentation === 'workspace' ? currentPage : undefined;
  const routeActiveId = isInsightsRoute ? 'insights' : workspaceActiveId;
  /** Like Insights, the marketplace is a full page with its own rail entry: the panel folds away
   *  while it is open, and a panel entry leads back to the chat. */
  const isMarketplaceRoute = isPagePath(location.pathname, MARKETPLACE_PATH);
  const canResize =
    !isInsightsRoute && !isMarketplaceRoute && !isWorkspacePath && presentation !== 'workspace';
  const panelExpanded = expanded && canResize;
  const labeledWidth = presentation === 'workspace' ? PAGES_WIDTH : LABELED_WIDTH;
  const railWidth = showLabels ? labeledWidth : COLLAPSED_WIDTH;
  /** Stored widths describe the compact layout, so switching labels preserves panel space. */
  const labelWidth = railWidth - COLLAPSED_WIDTH;

  /** The aside's max width is a viewport percentage, so the announced range has to track
   *  the viewport rather than a render-time snapshot of it. */
  useEffect(() => {
    const handleViewportResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', handleViewportResize);
    return () => window.removeEventListener('resize', handleViewportResize);
  }, []);

  /** Keep the handle's announced range in the same baseline units as stored widths. */
  const resizeMax = (viewportWidth * 0.4) / remScale + labelWidth;
  const resizeMin = Math.min(EXPANDED_MIN + labelWidth, resizeMax);
  const openWidth = Math.min(Math.max(sidebarWidth + labelWidth, resizeMin), resizeMax);
  const resizeNow = panelExpanded ? openWidth : railWidth;
  const renderedWidth = pxToRem(resizeNow);
  const renderedWidthRef = useRef(renderedWidth);
  renderedWidthRef.current = renderedWidth;
  const renderedResizeNowRef = useRef(Math.round(resizeNow));
  renderedResizeNowRef.current = Math.round(resizeNow);
  const instantToggle = !isSmallScreen && desktopToggleInstant;
  useSidebarSlide(asideRef, renderedWidth);
  const prevPanelExpandedRef = useRef(panelExpanded);

  /** When desktop panel collapses while focus sits inside the panel or on the
   *  resize separator, hand focus to the rail's expand trigger instead of
   *  leaving focus stranded inside an inert hidden region. */
  useEffect(() => {
    const collapsedFromOpen = !isSmallScreen && prevPanelExpandedRef.current && !panelExpanded;
    prevPanelExpandedRef.current = panelExpanded;
    if (collapsedFromOpen) {
      resizeCleanupRef.current?.();
      const active = document.activeElement;
      if (active != null && (navRef.current?.contains(active) || separatorRef.current === active)) {
        asideRef.current
          ?.querySelector<HTMLElement>('[data-testid="open-sidebar-button"]')
          ?.focus();
      }
    }
  }, [panelExpanded, isSmallScreen]);

  /** Clear the single-toggle instant flag on the next frame so subsequent
   *  pointer toggles keep their subtle opacity reveal. */
  useEffect(() => {
    if (isSmallScreen || !desktopToggleInstant) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      setDesktopToggleInstant(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [isSmallScreen, desktopToggleInstant, setDesktopToggleInstant]);

  useEffect(() => {
    // A route, preference or viewport change invalidates the drag's starting geometry.
    resizeCleanupRef.current?.();
  }, [isSmallScreen, panelExpanded, canResize, labelWidth, resizeMax, resizeNow]);

  const handleCollapse = useCallback(
    (afterSlide?: () => void) => {
      setSidebarOpen(false, afterSlide);
    },
    [setSidebarOpen],
  );

  const handleExpand = useCallback(() => {
    setSidebarOpen(true);
  }, [setSidebarOpen]);

  const handleLeaveInsights = useCallback(() => {
    navigate('/c/new');
  }, [navigate]);

  const handlePanelExpand = useCallback(() => {
    if (isInsightsRoute || isMarketplaceRoute) {
      handleLeaveInsights();
    }
    handleExpand();
  }, [handleExpand, handleLeaveInsights, isInsightsRoute, isMarketplaceRoute]);

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (
        !canResize ||
        event.isPrimary === false ||
        (event.pointerType === 'mouse' && event.button !== 0)
      ) {
        return;
      }
      resizeCleanupRef.current?.();
      const aside = asideRef.current;
      const handle = event.currentTarget;
      if (!aside) {
        return;
      }

      const pointerId = event.pointerId;
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Synthetic or JSDOM pointer events may not have an active pointer id to capture.
      }

      aside.dataset.sidebarResizing = '';
      const previousSelection = document.body.style.userSelect;
      document.body.style.userSelect = 'none';
      const panel = navRef.current;
      const startX = event.clientX;
      const maxWidth = (window.innerWidth * 0.4) / remScale;
      /** The scaled minimum can exceed the viewport cap, so it yields to the cap. */
      const minWidth = Math.min(EXPANDED_MIN, maxWidth);
      const measure = createResizeMeasure(handle);
      let rafId: number | null = null;
      let rafScheduled = false;
      let pendingClientX: number | null = null;
      const initialWidth = resizeNow - labelWidth;
      let draftWidth = initialWidth;
      let settled = false;

      const applyWidth = (clientX: number) => {
        const next = resizeTarget(measure(clientX) / remScale - labelWidth, minWidth, maxWidth);
        if (draftWidth === next) {
          return;
        }
        // Preview crossings in the same frame as the width. Commit the preference only on release.
        const open = next !== COLLAPSED_WIDTH;
        if (panel && (next === COLLAPSED_WIDTH || draftWidth === COLLAPSED_WIDTH)) {
          panel.dataset.sidebarPanelFade = open ? 'open' : 'closed';
        }
        draftWidth = next;
        aside.style.width = pxToRem(next + labelWidth);
        handle.setAttribute('aria-valuenow', String(Math.round(next + labelWidth)));
      };

      const onPointerMove = (e: PointerEvent) => {
        if (pointerId != null && e.pointerId != null && e.pointerId !== pointerId) {
          return;
        }
        pendingClientX = e.clientX;
        if (rafScheduled) {
          return;
        }
        rafScheduled = true;
        rafId = requestAnimationFrame(() => {
          rafScheduled = false;
          rafId = null;
          if (pendingClientX != null) {
            applyWidth(pendingClientX);
            pendingClientX = null;
          }
        });
      };

      const finish = (commit: boolean) => {
        if (settled) {
          return;
        }
        settled = true;
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
        window.removeEventListener('keydown', onKeyDown);
        handle.removeEventListener('lostpointercapture', onCancel);
        try {
          if (handle.hasPointerCapture?.(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        } catch {
          // Ignore release failures when pointer capture was already dropped.
        }
        if (rafId != null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        rafScheduled = false;
        if (commit && pendingClientX != null) {
          applyWidth(pendingClientX);
          pendingClientX = null;
        }
        document.body.style.userSelect = previousSelection;
        delete aside.dataset.sidebarResizing;
        resizeCleanupRef.current = null;
        if (!commit) {
          aside.style.width = renderedWidthRef.current;
          handle.setAttribute('aria-valuenow', String(renderedResizeNowRef.current));
          if (panel) {
            panel.dataset.sidebarPanelFade =
              panel.getAttribute('aria-hidden') === 'true' ? 'closed' : 'open';
          }
          return;
        }
        const open = draftWidth !== COLLAPSED_WIDTH;
        if (open !== panelExpanded) {
          setSidebarOpen(open);
        }
        if (open && draftWidth !== initialWidth) {
          localStorage.setItem('side:width', String(Math.round(draftWidth)));
          setSidebarWidth(draftWidth);
        }
      };

      const onPointerUp = (e: PointerEvent) => {
        if (pointerId != null && e.pointerId != null && e.pointerId !== pointerId) {
          return;
        }
        if (e.clientX != null) {
          pendingClientX = e.clientX === startX && draftWidth === initialWidth ? null : e.clientX;
        }
        finish(true);
      };

      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          finish(false);
        }
      };

      const onCancel = (e?: Event) => {
        if (e && 'pointerId' in e && e.pointerId !== pointerId) {
          return;
        }
        finish(false);
      };

      resizeCleanupRef.current = onCancel;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
      window.addEventListener('keydown', onKeyDown);
      handle.addEventListener('lostpointercapture', onCancel);
    },
    [canResize, labelWidth, panelExpanded, remScale, resizeNow, setSidebarOpen],
  );

  const handleResizeKeyboard = useCallback(
    (direction: 'shrink' | 'grow' | 'reset') => {
      setSidebarWidth((w) => {
        const maxWidth = (window.innerWidth * 0.4) / remScale;
        /** A width stored at a lower scale can exceed the current maximum, so it
         *  is brought into range before stepping rather than crawling down by 20. */
        const current = Math.min(w, maxWidth);
        const minWidth = Math.min(EXPANDED_MIN, maxWidth);
        const delta = direction === 'grow' ? 20 : -20;
        const next =
          direction === 'reset'
            ? minWidth
            : Math.max(minWidth, Math.min(current + delta, maxWidth));
        localStorage.setItem('side:width', String(Math.round(next)));
        return next;
      });
    },
    [remScale],
  );

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!isSmallScreen || !expanded) {
      return;
    }
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') {
        return;
      }
      /**
       * A layer above the drawer already took this Escape: a dialog opened from
       * the drawer dismisses itself and marks the event handled. Collapsing the
       * drawer too would close two levels for one keystroke and drop the focus
       * the dialog hands back to its trigger.
       */
      if (e.defaultPrevented) {
        return;
      }
      /**
       * Menus opened from the drawer portal out of it, so their Escape still
       * reaches this listener. Dismissing the whole drawer would skip the level
       * the user meant to leave.
       *
       * Presence alone is not the signal: not every menu unmounts when closed —
       * the account menu stays mounted and merely `hidden` — so matching those
       * too would suppress Escape for the drawer permanently.
       */
      if (
        document.querySelector(
          '[role="menu"]:not([hidden]), [role="listbox"]:not([hidden]), [role="combobox"][aria-expanded="true"]',
        ) != null
      ) {
        return;
      }
      handleCollapse();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [isSmallScreen, expanded, handleCollapse]);

  const sidebarContent = isSmallScreen ? (
    <div
      id={MOBILE_DRAWER_ID}
      data-drawer-state={expanded ? 'open' : 'closed'}
      className={cn(
        /** The close swipe reads horizontal touches here (the drawer holds no
         * horizontal scrollers), while pinch-zoom stays with the browser:
         * this full-height surface must not disable zooming entirely.
         * Absolute in the app container rather than fixed to the viewport, so
         * a site banner above that container stays above the drawer too
         * instead of covering its header strip, as it already does for the
         * scrim and the pane. */
        'bg-surface-sidebar text-text-primary absolute inset-y-0 inset-s-0 flex touch-pan-y touch-pinch-zoom flex-col',
        /** In dark mode the scrim and the drawer are both near-black, and no
         *  scrim opacity separates them by 3:1, so the drawer draws its own
         *  edge. Light palettes get that separation from the scrim, so the
         *  `drawer-edge` role defaults to the drawer's own fill there. */
        'border-drawer-edge border-e',
      )}
      style={{
        width: MOBILE_DRAWER_WIDTH,
        /** The strip setting changes the width without passing through the
         * snap path, so the preference has to reach the declarative style
         * too or that one change still animates. */
        transition: prefersReducedMotion ? undefined : MOBILE_DRAWER_TRANSITION,
        zIndex: DRAWER_Z_INDEX,
        /** Why a closed drawer is not painted at all: see DRAWER_UNPAINTED.
         * The travel stays painted — `isSliding` covers the frames Recoil's
         * deferred flip leaves uncovered at both ends, and a drag claims
         * painting inline (see useDrawerSwipe), which hands this value back
         * explicitly because React cannot re-assert it on its own. */
        visibility: expanded || isSliding ? undefined : DRAWER_UNPAINTED,
      }}
      inert={!expanded ? '' : undefined}
    >
      <SidebarChatProvider>
        <ActivePanelProvider>
          <MobileHeader
            links={links}
            expanded={expanded}
            onClose={handleCollapse}
            onNewChat={handleCollapse}
            switchToHistory={switchToHistory}
            onLeaveInsights={handleLeaveInsights}
            currentPage={currentPage}
            routeActiveId={routeActiveId}
            pages={presentation === 'workspace'}
          />
          {/* Above the panel rather than inside it: the marketplace is a
              destination like the panels themselves, not a row of whichever
              list happens to be showing, so it stays put while they change and
              does not scroll away with the chats. */}
          {presentation !== 'workspace' && (
            <div data-icon-motion-scope="sidebar" className="shrink-0 px-3 pt-2 empty:hidden">
              <AgentMarketplaceButton layout="row" onNavigate={handleCollapse} />
            </div>
          )}
          <nav id="chat-history-nav" className="bg-surface-sidebar min-h-0 flex-1 overflow-hidden">
            {presentation === 'workspace' ? (
              <div
                data-icon-motion-scope="sidebar"
                className="flex h-full scroll-pt-7 scroll-pb-9 flex-col gap-1 overflow-y-auto px-3 pt-3 pb-8"
                {...edgeFade}
              >
                <AgentMarketplaceButton layout="entry" onNavigate={handleCollapse} />
                {links.map((link) => {
                  const isActive = link.id === currentPage;
                  return (
                    <Button
                      key={link.id}
                      variant="nav"
                      size="nav-row"
                      disabled={link.disabled}
                      aria-pressed={isActive}
                      onClick={(event) => {
                        link.onClick?.(event);
                        handleCollapse();
                      }}
                    >
                      <SidebarIcon icon={link.icon} className="size-5 shrink-0" />
                      <span>{localize(link.title)}</span>
                    </Button>
                  );
                })}
                {drawerOpened && <Recents />}
              </div>
            ) : (
              <SidePanelNav links={links} expanded={expanded} />
            )}
          </nav>
          <MobileShortcutTargets
            links={links}
            onLeaveInsights={handleLeaveInsights}
            routeActiveId={routeActiveId}
          />
          <UpdateLine className="mx-3 my-2" />
          <MobileBottomBar links={links} pages={presentation === 'workspace'} />
        </ActivePanelProvider>
      </SidebarChatProvider>
    </div>
  ) : (
    <SidebarChatProvider>
      <ActivePanelProvider>
        <aside
          ref={asideRef}
          data-sidebar-shell=""
          data-sidebar-transition={
            prefersReducedMotion || !allowLayoutTransition || instantToggle ? 'none' : undefined
          }
          className="relative flex h-full shrink-0 overflow-hidden motion-reduce:transition-none!"
          style={
            {
              width: renderedWidth,
              '--sidebar-panel-width': pxToRem(openWidth - railWidth),
              '--sidebar-navigation-duration': `${TRANSITION_MS}ms`,
              '--sidebar-navigation-easing': EASING,
            } as CSSProperties
          }
          aria-label={localize('com_nav_control_panel')}
        >
          <Sidebar
            links={links}
            expanded={panelExpanded}
            width={resizeNow}
            minWidth={railWidth}
            maxWidth={resizeMax}
            onCollapse={handleCollapse}
            onExpand={handlePanelExpand}
            onLeaveInsights={handleLeaveInsights}
            switchToHistory={switchToHistory}
            showLabels={showLabels}
            workspace={presentation === 'workspace'}
            animateLayout={allowLayoutTransition && !prefersReducedMotion && !instantToggle}
            navRef={navRef}
            separatorRef={separatorRef}
            canResize={canResize}
            onResizeStart={handleResizeStart}
            onResizeKeyboard={handleResizeKeyboard}
          />
        </aside>
      </ActivePanelProvider>
    </SidebarChatProvider>
  );

  const closeFiles = useCallback(
    (open: boolean) => {
      setShowFiles(open);
      if (!open) {
        /** A stale opener would capture focus for the NEXT open, which the
         *  shortcut path deliberately leaves to the composer. */
        setFilesDialogTrigger(null);
      }
    },
    [setFilesDialogTrigger, setShowFiles],
  );

  return (
    <>
      {presentation === 'workspace' && <TitleWriter />}
      {sidebarContent}
      {showFiles && (
        <MyFilesModal
          open={showFiles}
          onOpenChange={closeFiles}
          triggerRef={filesDialogTrigger ?? undefined}
        />
      )}
    </>
  );
}

export default memo(UnifiedSidebar);
