import { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { useAtom } from 'jotai';
import copy from 'copy-to-clipboard';
import * as Tabs from '@radix-ui/react-tabs';
import { Maximize2, Minimize2 } from 'lucide';
import { CopyButton } from '@librechat/chat/components';
import { useSetRecoilState, useResetRecoilState } from 'recoil';
import { Code, PanelRight, PictureInPicture2, Play, RefreshCw, X } from 'lucide-react';
import {
  DIALOG_SCRIM_CLASS,
  Radio,
  Button,
  Spinner,
  MorphIcon,
  useMediaQuery,
  useToastContext,
} from '@librechat/client';
import type { SandpackPreviewRef } from '@codesandbox/sandpack-react';
import type { CSSProperties } from 'react';
import type { ProcessedMermaidSvg } from '~/utils/diagram/export';
import useSheetGesture, {
  CLOSE_DURATION_MS,
  DEFAULT_SHEET_HEIGHT,
  MAX_SHEET_HEIGHT,
  MIN_SHEET_HEIGHT,
  backdropOpacityForHeight,
} from './useSheetGesture';
import {
  TOOL_ARTIFACT_TYPES,
  isCodeOnlyArtifact,
  isPreviewOnlyArtifact,
  normalizeArtifactType,
} from '~/utils/artifacts';
import { copyWithinDocument, openUndockedWindow, prepareUndockedDocument } from './undockedWindow';
import { artifactsOpenedArtifactId, artifactsPaneFocusRequest, undockedArtifacts } from './state';
import { displayFilename } from '~/components/Chat/Messages/Content/Parts/attachmentTypes';
import { useArtifactsContext, useShareContext, useMutationState } from '~/Providers';
import { ARTIFACTS_SHEET_MAX_WIDTH } from '~/utils/breakpoints';
import useArtifacts from '~/hooks/Artifacts/useArtifacts';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { useFocusTrap, useLocalize } from '~/hooks';
import DownloadArtifact from './DownloadArtifact';
import ArtifactVersion from './ArtifactVersion';
import MermaidExport from './Mermaid/Export';
import ArtifactTabs from './ArtifactTabs';
import { cn, logger } from '~/utils';
import store from '~/store';
import './sheet.css';

/** Bottom-sheet edge framing: theme surface radius on top, theme dialog stroke and
 *  high-contrast top edge, with no outer padding or bottom rounding. */
const SHEET_DOCKED_CLASSES =
  'rounded-t-theme-surface border-t-(length:--theme-dialog-stroke) border-border-light shadow-lg high-contrast:border-t high-contrast:border-solid high-contrast:border-border-medium high-contrast:shadow-none';

/** Flush at full height until the user drags the sheet away from the top edge. */
const SHEET_FULL_HEIGHT_CLASSES =
  'rounded-none data-[dragging]:rounded-t-theme-surface data-[dragging]:border-t-(length:--theme-dialog-stroke) data-[dragging]:border-border-light data-[dragging]:shadow-lg high-contrast:data-[dragging]:border-t high-contrast:data-[dragging]:border-solid high-contrast:data-[dragging]:border-border-medium high-contrast:data-[dragging]:shadow-none';

export default function Artifacts() {
  const localize = useLocalize();
  const { isMutating } = useMutationState();
  const { isSharedConvo } = useShareContext();
  /* A deployment can keep the docked pane: the host resolves
   * `interface.artifactUndocking` and passes the answer in. */
  const { canUndock } = useArtifactsContext();
  const [detached, setDetached] = useAtom(undockedArtifacts);
  const [paneFocusRequest, setPaneFocusRequest] = useAtom(artifactsPaneFocusRequest);
  const isUndocked = detached != null;
  const undockButtonRef = useRef<HTMLButtonElement>(null);
  /* The undocked window is its own viewport: the host's width says nothing
   * about it, and a bottom sheet — backdrop, drag handle, no dock action — is
   * not what a window wants to be. */
  const isMobile = useScaledMaxWidth(ARTIFACTS_SHEET_MAX_WIDTH) && !isUndocked;
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const previewRef = useRef<SandpackPreviewRef>();
  const artifactContainerRef = useRef<HTMLDivElement>(null);
  const [fullscreenPortal, setFullscreenPortal] = useState<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const contentInnerRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const hasEnteredRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fullscreenEnabled, setFullscreenEnabled] = useState(
    typeof document === 'undefined' ? false : document.fullscreenEnabled,
  );
  const [isMounted, setIsMounted] = useState(false);
  const [height, setHeight] = useState(DEFAULT_SHEET_HEIGHT);
  const [isCopied, setIsCopied] = useState(false);
  const [mermaidExportState, setMermaidExportState] = useState<{
    artifactId: string;
    data: ProcessedMermaidSvg | null;
  } | null>(null);
  const setArtifactsVisible = useSetRecoilState(store.artifactsVisibility);
  const resetCurrentArtifactId = useResetRecoilState(store.currentArtifactId);
  const { showToast } = useToastContext();
  /* Radix portals default to the host document's body, which is the wrong
   * window once undocked — and the wrong stacking context in fullscreen. */
  const overlayPortal = isFullscreen || isUndocked ? (fullscreenPortal ?? undefined) : undefined;

  const allTabOptions = useMemo(
    () => [
      {
        value: 'code',
        label: localize('com_ui_code'),
        icon: <Code className="size-4" />,
      },
      {
        value: 'preview',
        label: localize('com_ui_preview'),
        icon: <Play className="size-4" />,
      },
    ],
    [localize],
  );

  useEffect(() => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement !== document.body) {
      openerRef.current = activeElement;
    }
    setIsMounted(true);
    return () => {
      setIsMounted(false);
      if (closeTimerRef.current != null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      if (copyTimerRef.current != null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (refreshTimerRef.current != null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (hasEnteredRef.current || isClosing) {
      return;
    }
    if (prefersReducedMotion) {
      hasEnteredRef.current = true;
      setIsVisible(true);
      return;
    }
    const delay = isMobile ? 50 : 30;
    const timer = setTimeout(() => {
      hasEnteredRef.current = true;
      setIsVisible(true);
    }, delay);
    return () => clearTimeout(timer);
  }, [isClosing, isMobile, prefersReducedMotion]);

  /* Undocked, the pane lives in the popup's document: its fullscreen element
   * and its change events belong to that document, not the host's. The
   * container only exists once mounted, hence the dependency. */
  useEffect(() => {
    const ownerDocument = artifactContainerRef.current?.ownerDocument ?? document;
    setFullscreenEnabled(ownerDocument.fullscreenEnabled);
    const handleFullscreenChange = () => {
      const container = artifactContainerRef.current;
      setIsFullscreen(container !== null && ownerDocument.fullscreenElement === container);
    };

    ownerDocument.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => ownerDocument.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, [isMounted]);

  const {
    activeTab,
    setActiveTab,
    currentIndex,
    currentArtifact,
    orderedArtifactIds,
    setCurrentArtifactId,
  } = useArtifacts();

  const restoreArtifactTriggerFocus = useCallback(() => {
    const opener = openerRef.current;
    const artifactId = currentArtifact?.id;
    /* Intentionally not cancelled on unmount: closing clears artifactsVisibility
     * and unmounts this component immediately in Presentation/ShareArtifacts,
     * so the callback must survive unmount to restore focus to the opener. */
    requestAnimationFrame(() => {
      if (opener?.isConnected) {
        opener.focus();
        return;
      }

      const trigger = Array.from(
        document.querySelectorAll<HTMLElement>('[data-artifact-trigger]'),
      ).find((element) => element.dataset.artifactTrigger === artifactId);
      trigger?.focus();
    });
  }, [currentArtifact?.id]);

  const handleMermaidExportReady = useCallback(
    (data: ProcessedMermaidSvg | null) => {
      if (currentArtifact?.id == null) {
        return;
      }
      setMermaidExportState({ artifactId: currentArtifact.id, data });
    },
    [currentArtifact?.id],
  );

  const mermaidExportData =
    mermaidExportState != null && mermaidExportState.artifactId === currentArtifact?.id
      ? mermaidExportState.data
      : null;
  const isMermaidArtifact =
    normalizeArtifactType(currentArtifact?.type ?? '') === TOOL_ARTIFACT_TYPES.MERMAID;

  const finishClose = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    resetCurrentArtifactId();
    setArtifactsVisible(false);
    setIsClosing(false);
    setHeight(DEFAULT_SHEET_HEIGHT);
    restoreArtifactTriggerFocus();
  }, [resetCurrentArtifactId, restoreArtifactTriggerFocus, setArtifactsVisible]);

  const handleDismissStart = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setIsClosing(true);
    setIsVisible(false);
  }, []);

  const handleDismissCancel = useCallback(() => {
    if (closeTimerRef.current != null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setIsClosing(false);
    setIsVisible(true);
  }, []);

  const {
    handleHandlers,
    headerHandlers,
    panelHandlers,
    cancelDragAndSettle,
    releaseInlineStyles,
  } = useSheetGesture({
    enabled: isMobile && !isFullscreen,
    isFullscreen,
    height,
    isClosing,
    prefersReducedMotion,
    panelRef,
    backdropRef,
    handleRef,
    headerRef,
    contentInnerRef,
    footerRef,
    onHeightCommit: setHeight,
    onDismissStart: handleDismissStart,
    onDismissComplete: finishClose,
    onDismissCancel: handleDismissCancel,
  });

  /* Stop touchstart natively before it bubbles to Root's `paneRef`, where
   * `useDrawerSwipe` listens natively; React's synthetic `onTouchStart` runs
   * at `#root` above `paneRef` and cannot block that listener. */
  useEffect(() => {
    if (!isMobile || !isMounted) {
      return;
    }
    const container = artifactContainerRef.current;
    if (container == null) {
      return;
    }
    const stopTouchStart = (event: TouchEvent) => {
      event.stopPropagation();
    };
    container.addEventListener('touchstart', stopTouchStart, { passive: true });
    return () => container.removeEventListener('touchstart', stopTouchStart);
  }, [isMobile, isMounted]);

  useEffect(() => {
    if (!isMobile && closeTimerRef.current != null) {
      finishClose();
    }
  }, [finishClose, isMobile]);

  const closeArtifacts = useCallback(() => {
    if (isClosing) {
      return;
    }
    cancelDragAndSettle();
    if (isMobile) {
      releaseInlineStyles(isFullscreen ? '100%' : `${height}%`);
      setIsClosing(true);
      setIsVisible(false);
      if (prefersReducedMotion) {
        finishClose();
      } else {
        closeTimerRef.current = setTimeout(finishClose, CLOSE_DURATION_MS);
      }
      return;
    }

    finishClose();
  }, [
    cancelDragAndSettle,
    finishClose,
    height,
    isClosing,
    isFullscreen,
    isMobile,
    prefersReducedMotion,
    releaseInlineStyles,
  ]);

  const toggleUndock = useCallback(() => {
    if (isUndocked) {
      /* This button goes away with its window; the docked pane picks focus up. */
      setPaneFocusRequest(true);
      setDetached(null);
      return;
    }
    /* Opened straight from the click: popup permission follows user activation,
     * and an effect would spend it. The container is prepared here too, so the
     * pane can render into it on the very commit this state change causes —
     * a commit with the pane unmounted would reset the artifact registry. */
    const opened = openUndockedWindow(window);
    if (opened == null) {
      showToast({ status: 'error', message: localize('com_ui_undock_artifacts_blocked') });
      return;
    }
    /* The same handoff the other way: the control the user pressed goes away
     * with the docked toolbar, so focus follows the pane into the window it
     * just opened instead of being left on that window's empty document. */
    setPaneFocusRequest(true);
    setDetached({ window: opened, root: prepareUndockedDocument(document, opened.document) });
  }, [isUndocked, localize, setDetached, setPaneFocusRequest, showToast]);

  /* Moving the pane replaces one toolbar with the other: move focus to the
   * control that took the place of the one the user just pressed. The control
   * only exists once the pane has mounted, hence the dependency. */
  useEffect(() => {
    if (!paneFocusRequest || !isMounted) {
      return;
    }
    const control = undockButtonRef.current;
    if (control == null) {
      return;
    }
    control.focus();
    setPaneFocusRequest(false);
  }, [paneFocusRequest, isMounted, setPaneFocusRequest]);

  useFocusTrap(panelRef, isMobile && isVisible && !isClosing, closeArtifacts);

  /* Office artifacts have no source view, and source-code artifacts have
   * no useful rendered preview. Filter each down to the only meaningful
   * tab and label that tab with the file name instead of generic
   * "Code" / "Preview" choices. */
  const isPreviewOnly = isPreviewOnlyArtifact(currentArtifact?.type);
  const isCodeOnly = isCodeOnlyArtifact(currentArtifact?.type);
  let constrainedTab: 'preview' | 'code' | null = null;
  if (isPreviewOnly) {
    constrainedTab = 'preview';
  } else if (isCodeOnly) {
    constrainedTab = 'code';
  }
  const displayedTab = constrainedTab ?? activeTab;
  const tabOptions = useMemo(() => {
    if (constrainedTab == null) {
      return allTabOptions;
    }
    const filename = displayFilename(currentArtifact?.title);
    const tab = allTabOptions.find((opt) => opt.value === constrainedTab);
    if (!tab) {
      return allTabOptions;
    }
    return [filename ? { ...tab, label: filename } : tab];
  }, [allTabOptions, constrainedTab, currentArtifact?.title]);
  /* The panel keeps one `activeTab`, but a trigger row promises what
   * opening *that* artifact does. Writing a constrained tab back into the
   * shared state leaked it to the next artifact — after a `.py` (code-only)
   * every preview-capable row opened on Code while announcing a rendered
   * preview — so the tab is reset per artifact instead, and a manual choice
   * survives only while that artifact stays open. The marker is pane state
   * for the same reason the tab is: changing host remounts the pane, and an
   * instance ref would start empty and reset the tab of the artifact already
   * on screen. */
  const [openedArtifactId, setOpenedArtifactId] = useAtom(artifactsOpenedArtifactId);
  useEffect(() => {
    const openedId = currentArtifact?.id ?? null;
    if (openedId === openedArtifactId) {
      return;
    }
    setOpenedArtifactId(openedId);
    if (openedId != null && constrainedTab == null && activeTab !== 'preview') {
      setActiveTab('preview');
    }
  }, [
    activeTab,
    constrainedTab,
    currentArtifact?.id,
    openedArtifactId,
    setActiveTab,
    setOpenedArtifactId,
  ]);

  const handleCopyArtifact = useCallback(async () => {
    const content = currentArtifact?.content ?? '';
    if (!content) {
      return;
    }
    /* Both clipboard paths have to act on the document the user is looking at:
     * `copy-to-clipboard` drives `execCommand` on the host document, which is
     * in the background while the undocked window has focus, and an unfocused
     * document copies nothing. Success is claimed only once a write lands. */
    const paneDocument = isUndocked ? panelRef.current?.ownerDocument : undefined;
    let copied = false;
    const clipboard = paneDocument?.defaultView?.navigator.clipboard;
    if (clipboard != null) {
      try {
        await clipboard.writeText(content);
        copied = true;
      } catch (error) {
        logger.error('Failed to copy the artifact through the clipboard API:', error);
      }
    }
    if (!copied && paneDocument != null) {
      /* No Clipboard API — a non-secure deployment — so fall back to the
       * selection dance, run in the pane's document rather than the host's. */
      copied = copyWithinDocument(paneDocument, content);
    }
    if (!copied && paneDocument == null) {
      copied = copy(content, { format: 'text/plain' });
    }

    if (!copied) {
      showToast({ status: 'error', message: localize('com_ui_copy_failed') });
      return;
    }
    setIsCopied(true);
    if (copyTimerRef.current != null) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setIsCopied(false);
    }, 3000);
  }, [currentArtifact?.content, isUndocked, localize, showToast]);

  const handleDragKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (isClosing) {
      return;
    }
    let nextHeight = height;
    if (e.key === 'ArrowUp') {
      nextHeight = Math.min(MAX_SHEET_HEIGHT, height + 10);
    } else if (e.key === 'ArrowDown') {
      nextHeight = Math.max(MIN_SHEET_HEIGHT, height - 10);
    } else if (e.key === 'Home') {
      nextHeight = MIN_SHEET_HEIGHT;
    } else if (e.key === 'End') {
      nextHeight = MAX_SHEET_HEIGHT;
    } else {
      return;
    }

    e.preventDefault();
    cancelDragAndSettle();
    releaseInlineStyles(`${nextHeight}%`);
    setHeight(nextHeight);
  };

  if (!currentArtifact || !isMounted) {
    return null;
  }

  const handleRefresh = () => {
    setIsRefreshing(true);
    const client = previewRef.current?.getClient();
    if (client) {
      client.dispatch({ type: 'refresh' });
    }
    if (refreshTimerRef.current != null) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      setIsRefreshing(false);
    }, 750);
  };

  const handleFullscreen = async () => {
    const container = artifactContainerRef.current;
    if (!container) {
      return;
    }

    /* Undocked, the pane's fullscreen element and `exitFullscreen` belong to
     * the popup's document; the host's would never match, so the minimize
     * action would request fullscreen again instead of leaving it. */
    const ownerDocument = container.ownerDocument;
    try {
      if (ownerDocument.fullscreenElement === container) {
        await ownerDocument.exitFullscreen();
        return;
      }
      await container.requestFullscreen();
    } catch (error) {
      logger.error('Failed to toggle artifact fullscreen mode:', error);
    }
  };

  const backdropOpacity = isMobile ? backdropOpacityForHeight(height) : 0;

  return (
    <Tabs.Root value={displayedTab} onValueChange={setActiveTab} asChild>
      <div
        ref={artifactContainerRef}
        className={cn(
          'relative flex h-full w-full flex-col',
          (!isMobile || isFullscreen) && 'bg-surface-primary',
        )}
      >
        {isMobile && (
          <div
            ref={backdropRef}
            data-artifact-backdrop=""
            className={cn(
              DIALOG_SCRIM_CLASS,
              'absolute inset-0 z-[99] motion-reduce:transition-none',
              isVisible && !isClosing
                ? 'opacity-(--backdrop-opacity) duration-200'
                : 'pointer-events-none opacity-0 duration-150',
            )}
            style={
              {
                '--backdrop-opacity': backdropOpacity,
              } as CSSProperties
            }
            onClick={isVisible && !isClosing ? closeArtifacts : undefined}
            aria-hidden="true"
          />
        )}
        <div
          ref={panelRef}
          id="artifact-viewer"
          data-artifact-sheet={isMobile ? '' : undefined}
          data-artifact-panel={!isMobile ? '' : undefined}
          role={isMobile ? 'dialog' : 'region'}
          aria-modal={isMobile || undefined}
          aria-label={currentArtifact.title ?? localize('com_ui_artifacts')}
          {...(isMobile && !isFullscreen ? panelHandlers : undefined)}
          className={cn(
            'bg-surface-primary text-text-primary flex w-full flex-col text-xl motion-reduce:transition-none',
            isMobile
              ? cn(
                  'group absolute z-[100] overflow-hidden',
                  isFullscreen
                    ? 'inset-0 rounded-none'
                    : cn(
                        'inset-x-0 bottom-0',
                        height >= MAX_SHEET_HEIGHT
                          ? SHEET_FULL_HEIGHT_CLASSES
                          : SHEET_DOCKED_CLASSES,
                      ),
                  isVisible && !isClosing
                    ? 'translate-y-0 opacity-100'
                    : 'translate-y-full opacity-0',
                  isClosing ? 'duration-250' : 'duration-300',
                )
              : cn(
                  'h-full overflow-hidden shadow-2xl',
                  isVisible && !isClosing
                    ? 'translate-x-0 opacity-100 duration-350'
                    : 'translate-x-5 opacity-0 duration-300 rtl:-translate-x-5',
                ),
          )}
          style={isMobile ? { height: isFullscreen ? '100%' : `${height}%` } : undefined}
        >
          {isMobile && !isFullscreen && (
            <div
              ref={handleRef}
              data-artifact-sheet-handle=""
              data-full-height={height >= MAX_SHEET_HEIGHT ? '' : undefined}
              role="separator"
              tabIndex={0}
              aria-label={localize('com_ui_resize_artifact_panel')}
              aria-orientation="horizontal"
              aria-valuemin={MIN_SHEET_HEIGHT}
              aria-valuemax={MAX_SHEET_HEIGHT}
              aria-valuenow={Math.round(height)}
              className={cn(
                'bg-surface-primary-alt focus-visible:ring-focus-subtle flex shrink-0 cursor-grab touch-none items-center justify-center py-2.5 focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset active:cursor-grabbing',
                height >= MAX_SHEET_HEIGHT
                  ? 'group-data-[dragging]:rounded-t-theme-surface rounded-none'
                  : 'rounded-t-theme-surface',
              )}
              {...handleHandlers}
              onKeyDown={handleDragKeyDown}
            >
              <div className="bg-border-xheavy high-contrast:opacity-100 h-1 w-12 rounded-full opacity-40 transition-opacity duration-150 active:opacity-60 motion-reduce:transition-none" />
            </div>
          )}

          {/* Header */}
          <div
            ref={headerRef}
            data-artifact-sheet-header={isMobile ? '' : undefined}
            data-fullscreen={isMobile && isFullscreen ? '' : undefined}
            className={cn(
              'border-border-light bg-surface-primary-alt flex shrink-0 items-center justify-between gap-2 border-b p-2',
              isMobile && isFullscreen ? 'min-h-[3.25rem]' : 'h-[3.25rem]',
              isMobile ? 'justify-center' : 'overflow-hidden',
              isMobile && !isFullscreen && 'touch-none',
            )}
            {...(isMobile && !isFullscreen ? headerHandlers : undefined)}
          >
            {!isMobile && (
              <div className="flex items-center">
                <Radio
                  options={tabOptions}
                  value={displayedTab}
                  onChange={setActiveTab}
                  disabled={isMutating && displayedTab !== 'code'}
                  buttonClassName="h-9 px-3 gap-1.5"
                />
              </div>
            )}

            <div className={cn('flex items-center gap-2', isMobile ? 'min-w-max' : '')}>
              {/* Refresh drives the Sandpack preview client; the Mermaid
                  renderer has no such client and offers its own retry, so the
                  action would spin over an unchanged diagram. */}
              {displayedTab === 'preview' && !isMermaidArtifact && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9"
                  onClick={handleRefresh}
                  disabled={isRefreshing}
                  aria-label={localize('com_ui_refresh')}
                >
                  {isRefreshing ? (
                    <Spinner className="m-auto size-4" />
                  ) : (
                    <RefreshCw
                      className="size-4 transition-transform duration-200 motion-reduce:transition-none"
                      aria-hidden="true"
                    />
                  )}
                </Button>
              )}
              {(displayedTab === 'preview' || isFullscreen) && fullscreenEnabled && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9"
                  onClick={handleFullscreen}
                  aria-label={localize(
                    isFullscreen ? 'com_ui_exit_full_screen' : 'com_ui_enter_full_screen',
                  )}
                >
                  <MorphIcon icon={isFullscreen ? Minimize2 : Maximize2} className="size-4" />
                </Button>
              )}
              {displayedTab !== 'preview' && isMutating && (
                <RefreshCw className="text-text-secondary size-4 animate-spin motion-reduce:animate-none" />
              )}
              {orderedArtifactIds.length > 1 && (
                <ArtifactVersion
                  currentIndex={currentIndex}
                  totalVersions={orderedArtifactIds.length}
                  portalElement={overlayPortal}
                  onVersionChange={(index) => {
                    const target = orderedArtifactIds[index];
                    if (target) {
                      setCurrentArtifactId(target);
                    }
                  }}
                />
              )}
              <CopyButton
                isCopied={isCopied}
                iconOnly
                portalElement={overlayPortal}
                onClick={handleCopyArtifact}
              />
              {/* Mermaid diagrams route every download through the export
                  menu — SVG, PNG and the source — so the generic button does
                  not sit beside it offering a fourth, unlabelled option. */}
              {isMermaidArtifact ? (
                <MermaidExport
                  artifact={currentArtifact}
                  exportData={mermaidExportData}
                  portalElement={overlayPortal}
                />
              ) : (
                <DownloadArtifact artifact={currentArtifact} />
              )}
              {/* A capability that turns off while the pane is out there must
                  not take away the only way back, so an undocked pane always
                  keeps the control that docks it. */}
              {!isMobile && (canUndock || isUndocked) && (
                <Button
                  ref={undockButtonRef}
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9"
                  onClick={toggleUndock}
                  aria-label={localize(
                    isUndocked ? 'com_ui_dock_artifacts' : 'com_ui_undock_artifacts',
                  )}
                >
                  {isUndocked ? (
                    <PanelRight className="size-4 rtl:-scale-x-100" aria-hidden="true" />
                  ) : (
                    <PictureInPicture2 className="size-4" aria-hidden="true" />
                  )}
                </Button>
              )}
              <Button
                size="icon"
                variant="ghost"
                className="h-9 w-9"
                onClick={closeArtifacts}
                aria-label={localize('com_ui_close')}
              >
                <X className="size-4" aria-hidden="true" />
              </Button>
            </div>
          </div>

          <div
            className={cn(
              'bg-surface-primary relative flex min-h-0 flex-1 flex-col overflow-hidden',
              isMobile && isClosing && 'pointer-events-none',
            )}
          >
            <div ref={contentInnerRef} className="absolute inset-0 flex flex-col">
              <ArtifactTabs
                artifact={currentArtifact}
                previewRef={previewRef as React.MutableRefObject<SandpackPreviewRef>}
                isSharedConvo={isSharedConvo}
                onMermaidExportReady={handleMermaidExportReady}
              />
            </div>

            <div
              className={cn(
                'bg-surface-media-overlay/70 text-text-on-media absolute inset-0 z-[60] flex items-center justify-center backdrop-blur-xs transition-opacity duration-200 ease-out motion-reduce:transition-none',
                isRefreshing ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
              )}
              aria-hidden={!isRefreshing}
              role="status"
            >
              <div
                className={cn(
                  'transition-transform duration-200 ease-out motion-reduce:transition-none',
                  isRefreshing ? 'scale-100' : 'scale-95',
                )}
              >
                {isRefreshing && <Spinner className="m-auto size-6" />}
              </div>
            </div>
          </div>

          {isMobile && (
            <div
              ref={footerRef}
              data-artifact-sheet-footer=""
              className={cn(
                'border-border-light bg-surface-primary-alt shrink-0 border-t p-2',
                isClosing && 'pointer-events-none',
              )}
            >
              <Radio
                fullWidth
                options={tabOptions}
                value={displayedTab}
                onChange={setActiveTab}
                disabled={isMutating && displayedTab !== 'code'}
              />
            </div>
          )}
        </div>
        <div
          ref={setFullscreenPortal}
          className="z-[101]"
          data-testid="artifact-fullscreen-portal"
        />
      </div>
    </Tabs.Root>
  );
}
