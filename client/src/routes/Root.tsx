import { useState, useEffect, useRef, useCallback, startTransition } from 'react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useMediaQuery } from '@librechat/client';
import { ReplyMemoriesProvider } from '@librechat/chat/react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import {
  useFileMap,
  useAgentsMap,
  useAuthContext,
  useReplyAlerts,
  useUnseenBadge,
  useReplyWatcher,
  useSearchEnabled,
  useCatalogWarmup,
  useMessagesRetention,
  useUnseenConversations,
} from '~/hooks';
import {
  UnifiedSidebar,
  MOBILE_DRAWER_WIDTH_VAR,
  MOBILE_DRAWER_STRIP_WIDTH,
  MOBILE_DRAWER_FULL_WIDTH,
} from '~/components/UnifiedSidebar';
import {
  CodeHighlightThrottleContext,
  normalizeCodeHighlightThrottleMs,
} from '~/components/Chat/Messages/Content/Parts/useLazyHighlight';
import {
  sidebarPresentationAtom,
  resolveSidebarPresentation,
  resolveConfiguredSidebarPresentation,
} from '~/store/sidebarPresentation';
import {
  PromptGroupsProvider,
  AgentsMapContext,
  SetConvoProvider,
  FileMapContext,
  MCPAppsPolicyProvider,
} from '~/Providers';
import {
  sidebarLabelsAtom,
  resolveSidebarLabels,
  resolveConfiguredSidebarLabels,
} from '~/store/sidebarLabels';
import { ComposerHostProvider, appComposerHost } from '~/Providers/ComposerHostContext';
import { StreamHostProvider, appStreamHost } from '~/Providers/StreamHostContext';
import KeyboardShortcutsDialog from '~/components/Nav/KeyboardShortcutsDialog';
import { SteerHostProvider, appSteerHost } from '~/Providers/SteerHostContext';
import { ChatHostProvider, appChatHost } from '~/Providers/ChatHostContext';
import useDraftUndo, { DraftUndoContext } from '~/hooks/Files/useDraftUndo';
import KeyboardDeleteDialog from '~/components/Nav/KeyboardDeleteDialog';
import { useUserTermsQuery, useGetStartupConfig } from '~/data-provider';
import { MobileDrawerScrim } from '~/components/UnifiedSidebar/mobile';
import { isWorkspaceRoute } from '~/components/Workspace/presentation';
import { LeaveHistoryHost } from '~/components/Workspace/Page/guard';
import AnalyticsConsent from '~/components/System/AnalyticsConsent';
import useKeyboardShortcuts from '~/hooks/useKeyboardShortcuts';
import useDrawerDismiss from '~/hooks/Nav/useDrawerDismiss';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import EditorHost from '~/components/Workspace/Editor/Host';
import useSidebarState from '~/hooks/Nav/useSidebarState';
import { TermsAndConditionsModal } from '~/components/ui';
import useDrawerSwipe from '~/hooks/Nav/useDrawerSwipe';
import { ImportMonitor } from '~/data-provider/Imports';
import ChatSettingsProvider from './ChatSettings';
import { useHealthCheck } from '~/data-provider';
import SkipLink from '~/components/Nav/SkipLink';
import Settings from '~/components/Nav/Settings';
import { Banner } from '~/components/Banners';
import ArtifactRoom from './ArtifactRoom';
import ChatRecord from './Record';
import store from '~/store';

/** Isolates the unseen-reply subscription so its updates re-render only this node, not `Root`. */
function ReplyNotifications() {
  const replyState = useUnseenConversations();
  useReplyWatcher();
  useUnseenBadge(replyState?.unseen.length ?? 0);
  useReplyAlerts(replyState);
  return null;
}

/** Isolates the route subscription that keeps the routed conversation's history cached. */
function MessagesRetention() {
  useMessagesRetention();
  return null;
}

/** Isolates keyboard shortcut listeners so they only mount after auth. */
function KeyboardShortcutsProvider() {
  useKeyboardShortcuts();
  return (
    <>
      <KeyboardShortcutsDialog />
      <KeyboardDeleteDialog />
    </>
  );
}

function RootLayout() {
  const location = useLocation();
  const [showTerms, setShowTerms] = useState(false);
  /** Shared with the drawer so the two agree on the breakpoint-transition frame. */
  const {
    isSmallScreen,
    expanded: sidebarExpanded,
    setExpanded: setSidebarExpanded,
  } = useSidebarState();
  /** The one path drawer mutations take: it kicks the slide imperatively and
   *  defers the Recoil flip, so a large conversation cannot stall first motion. */
  const { setSidebarOpen } = useSidebarToggle();
  /** The drawer snaps under reduced motion (see kickDrawerAnimation),
   *  so the scrim must not keep fading on its own. */
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  /** Off by default, matching the drawer that covers the screen and closes by
   *  swipe. Opting in narrows it and gives the strip a dismiss target. */
  const drawerStrip = useRecoilValue(store.mobileDrawerStrip);
  const newChatSwitchToHistory = useRecoilValue(store.newChatSwitchToHistory);
  const sidebarLabelsPreference = useAtomValue(sidebarLabelsAtom);
  const sidebarPresentation = useAtomValue(sidebarPresentationAtom);
  const paneRef = useRef<HTMLDivElement>(null);
  /** Keyed off the committed state rather than the scrim's own click, because
   *  the header button, Escape, conversation selection and the bottom bar all
   *  close the drawer too. */
  const { isSliding, onScrimClick } = useDrawerDismiss({
    expanded: sidebarExpanded,
    isSmallScreen,
    prefersReducedMotion,
    paneRef,
    setOpen: setSidebarOpen,
  });
  /** Focus handoff lives in the drawer header's own expanded-effect — the
   * commit drives it, so every opener (button, swipe) is covered without a
   * timer racing the deferred state flip. */
  const handleDrawerOpenChange = useCallback(
    (next: boolean) => {
      startTransition(() => {
        setSidebarExpanded(next);
      });
    },
    [setSidebarExpanded],
  );
  const { isAuthenticated, logout, user } = useAuthContext();
  /** Releases feature-catalog queries after first paint on browser idle. */
  useCatalogWarmup(isAuthenticated);

  useDrawerSwipe({
    paneRef,
    /** Auth gates the whole tree below (`return null`), so the swipe surfaces
     * only exist once authenticated — enabling earlier would attach to
     * nothing and never re-run when they mount. */
    enabled: isSmallScreen && isAuthenticated,
    open: sidebarExpanded,
    onOpenChange: handleDrawerOpenChange,
  });

  useHealthCheck(isAuthenticated);

  const agentsMap = useAgentsMap({ isAuthenticated });
  const fileMap = useFileMap({ isAuthenticated });

  const { data: config, isSuccess: isConfigReady, error: configError } = useGetStartupConfig();
  const isConfigResolved = isConfigReady || config != null;
  const configuredPresentation = resolveConfiguredSidebarPresentation(
    config?.interface?.sidebarPresentation,
    isConfigResolved,
  );
  const configuredLabels = resolveConfiguredSidebarLabels(
    config?.interface?.sidebarLabels,
    isConfigResolved,
  );
  const resolvedPresentation = resolveSidebarPresentation(
    sidebarPresentation,
    configuredPresentation,
  );
  /** On a `/workspace/:section` cold load before `/api/config` resolves without a shell
   *  override, start collapsed in workspace mode rather than mounting a 362px panel only
   *  to collapse it once config arrives. `Workspace` still waits for config before routing. */
  const effectivePresentation =
    !isConfigResolved && configuredPresentation == null && isWorkspaceRoute(location.pathname)
      ? 'workspace'
      : resolvedPresentation;
  const effectiveShowLabels = resolveSidebarLabels(sidebarLabelsPreference, configuredLabels);
  const workspaceMode = resolvedPresentation === 'workspace';
  const sidebarConfigSettled = isConfigResolved || configError != null;
  const { data: termsData } = useUserTermsQuery({
    enabled: isAuthenticated && config?.interface?.termsOfService?.modalAcceptance === true,
  });
  const highlightThrottleMs = normalizeCodeHighlightThrottleMs(
    config?.interface?.codeHighlightThrottleMs,
  );

  useSearchEnabled(isAuthenticated);

  useEffect(() => {
    if (termsData) {
      setShowTerms(!termsData.termsAccepted);
    }
  }, [termsData]);

  /** The overscroll guard in style.css keys off this attribute: drawer mode is decided
   *  against the scaled root font size, which a media query cannot read. */
  useEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute('data-drawer-nav', isSmallScreen);
    return () => root.removeAttribute('data-drawer-nav');
  }, [isSmallScreen]);

  const handleAcceptTerms = () => {
    setShowTerms(false);
  };

  const handleDeclineTerms = () => {
    setShowTerms(false);
    logout('/login?redirect=false');
  };

  if (!isAuthenticated) {
    return null;
  }

  const paneInert = isSmallScreen && (sidebarExpanded || isSliding);

  return (
    <CodeHighlightThrottleContext.Provider value={highlightThrottleMs}>
      <SetConvoProvider>
        <FileMapContext.Provider value={fileMap}>
          <AgentsMapContext.Provider value={agentsMap}>
            <PromptGroupsProvider>
              {/* The open drawer makes the pane inert, so there is nothing to skip to. */}
              {!paneInert && <SkipLink paneRef={paneRef} />}
              <div className="flex h-dvh flex-col">
                <Banner />
                <div
                  className="relative z-0 flex min-h-0 w-full flex-1 overflow-hidden"
                  /** Drawer width also defines the uncovered dismiss strip. */
                  style={
                    {
                      [MOBILE_DRAWER_WIDTH_VAR]: drawerStrip
                        ? MOBILE_DRAWER_STRIP_WIDTH
                        : MOBILE_DRAWER_FULL_WIDTH,
                    } as React.CSSProperties
                  }
                >
                  {/* The drawer stops being painted once it is closed and
                      settled, so it needs the same travel window the scrim and
                      the pane's `inert` read. */}
                  <UnifiedSidebar
                    isSliding={isSliding}
                    switchToHistory={newChatSwitchToHistory}
                    showLabels={effectiveShowLabels}
                    presentation={effectivePresentation}
                    configSettled={sidebarConfigSettled}
                  />
                  <div
                    ref={paneRef}
                    id="main-content"
                    data-testid="app-pane"
                    /** Focus target of last resort when the drawer closes on a
                     *  route that renders no opener. Not in the tab order. */
                    tabIndex={-1}
                    className="relative isolate flex h-full max-w-full flex-1 flex-col overflow-hidden focus:outline-hidden"
                    /** Keep the live conversation out of the drawer's compositor animation. */
                    /** Recoil's flip is deferred past the opening frames and
                     *  the closing transition outlives it at the other end, so
                     *  `isSliding` covers the travel `sidebarExpanded` brackets
                     *  too late and drops too early. */
                    inert={paneInert ? '' : undefined}
                  >
                    <MCPAppsPolicyProvider
                      startupConfig={config}
                      ready={isConfigReady && configError == null}
                      userId={user?.id}
                    >
                      {sidebarConfigSettled &&
                      workspaceMode &&
                      /^\/(skills|prompts)\/?$/.test(location.pathname) ? (
                        <Navigate to={`/workspace/${location.pathname.split('/')[1]}`} replace />
                      ) : (
                        <ArtifactRoom>
                          <Outlet />
                        </ArtifactRoom>
                      )}
                    </MCPAppsPolicyProvider>
                  </div>
                  {/* Without the strip the scrim exists only for the travel:
                    through a close that began while the strip was still on
                    (disabling it unmounts the scrim at once, but the drawer
                    needs the whole transition to widen), and through an open
                    the deferred flip has not committed yet. Once expanded
                    lands, a full-width drawer covers it, so keeping it
                    mounted would only expose a duplicate dismiss control. */}
                  {isSmallScreen && (drawerStrip || (isSliding && !sidebarExpanded)) && (
                    <MobileDrawerScrim
                      expanded={sidebarExpanded}
                      isSliding={isSliding}
                      prefersReducedMotion={prefersReducedMotion}
                      onClick={onScrimClick}
                    />
                  )}
                </div>
              </div>
            </PromptGroupsProvider>
            <Settings />
            <ImportMonitor />
            {effectivePresentation !== 'workspace' && <EditorHost />}
            <KeyboardShortcutsProvider />
            <LeaveHistoryHost />
            <ReplyNotifications />
            <MessagesRetention />
            <AnalyticsConsent
              gtmId={config?.analyticsGtmId}
              consentRequired={config?.interface?.analyticsConsent !== false}
            />
          </AgentsMapContext.Provider>
          {config?.interface?.termsOfService?.modalAcceptance === true && (
            <TermsAndConditionsModal
              open={showTerms}
              onOpenChange={setShowTerms}
              onAccept={handleAcceptTerms}
              onDecline={handleDeclineTerms}
              title={config.interface.termsOfService.modalTitle}
              modalContent={config.interface.termsOfService.modalContent}
            />
          )}
        </FileMapContext.Provider>
      </SetConvoProvider>
    </CodeHighlightThrottleContext.Provider>
  );
}

export default function Root() {
  const capture = useDraftUndo();
  return (
    <>
      <ChatRecord />
      {/** What the person opens in a reply stays open while this signed-in page lives. */}
      <ReplyMemoriesProvider>
        <ChatSettingsProvider>
          <SteerHostProvider host={appSteerHost}>
            <ChatHostProvider host={appChatHost}>
              <StreamHostProvider host={appStreamHost}>
                <ComposerHostProvider host={appComposerHost}>
                  <DraftUndoContext.Provider value={capture}>
                    <RootLayout />
                  </DraftUndoContext.Provider>
                </ComposerHostProvider>
              </StreamHostProvider>
            </ChatHostProvider>
          </SteerHostProvider>
        </ChatSettingsProvider>
      </ReplyMemoriesProvider>
    </>
  );
}
