import { useCallback, useRef, memo, useMemo, useState, useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useParams } from 'react-router-dom';
import { handoffId } from 'librechat-data-provider';
import { useIsSubmitting } from '@librechat/chat/react';
import { hasConcreteConversationId } from '@librechat/chat';
import {
  getConfigDefaults,
  Constants,
  PermissionTypes,
  Permissions,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import { OpenSidebar, PresetsMenu, NewChat, HeaderMenu } from './Menus';
import { TemporaryChat, TemporaryChatIndicator } from './TemporaryChat';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import ModelSelector from './Menus/Endpoints/ModelSelector';
import useScaledMaxWidth from '~/hooks/useScaledMaxWidth';
import { BackgroundTasksButton } from './BackgroundTasks';
import { isCodeConversation } from './PullRequest/code';
import { TraceButton, useTraceControl } from './Trace';
import { useGetStartupConfig } from '~/data-provider';
import ExportAndShareMenu from './ExportAndShareMenu';
import SubagentThreadLink from './SubagentThreadLink';
import { headerWorkspaceSlot } from './Session/state';
import { useAuthContext } from '~/hooks/AuthContext';
import { useHandoffAction } from './Handoff/action';
import { UpdateButton } from '~/components/Update';
import { OpenInSlack, SlackChip } from './Slack';
import { PullRequestChip } from './PullRequest';
import BookmarkMenu from './Menus/BookmarkMenu';
import { useChatContext } from '~/Providers';
import AddMultiConvo from './AddMultiConvo';
import { ShowChanges } from './Work/Entry';
import { useHasAccess } from '~/hooks';
import { Session } from './Session';
import { cn } from '~/utils';
import store from '~/store';

const defaultInterface = getConfigDefaults().interface;

/** Keep one DOM order while sharing the sidebar's scaled drawer breakpoint. */
function Header({
  parentConversationId,
  readOnly = false,
}: {
  parentConversationId?: string;
  readOnly?: boolean;
}) {
  const { data: startupConfig } = useGetStartupConfig();
  const navVisible = useRecoilValue(store.sidebarExpanded);
  const isSubmitting = useIsSubmitting(0);
  const isSmallScreen = useDrawerViewport();
  const [hasShownMobileMenu, setHasShownMobileMenu] = useState(false);
  useEffect(() => {
    if (isSmallScreen) setHasShownMobileMenu(true);
  }, [isSmallScreen]);

  /** The mobile row only offers a new chat when there is one to leave. Read
   *  from the route rather than the context conversation, which still holds the
   *  previous chat for a render after a history or link navigation. An unsaved
   *  conversation has no id in the route yet, so absence counts as new too. */
  const { conversationId: routeConversationId } = useParams();
  const isNewChat = routeConversationId == null || routeConversationId === Constants.NEW_CONVO;
  /** The context conversation can still be the previous chat for a render, so it counts only
   *  once it is the routed one. Only a code conversation can have a pull request. */
  const { conversation, getMessages, latestMessageId } = useChatContext();
  const acknowledgedId = conversation?.conversationId;
  // The first reply can finish before the router adopts its acknowledged conversation.
  // Keep the same Session mounted while the visible /new cache still belongs to that chat.
  const firstReplyConversationId =
    isNewChat &&
    latestMessageId != null &&
    hasConcreteConversationId(acknowledgedId) &&
    getMessages()?.some(
      (message) =>
        message.messageId === latestMessageId && message.conversationId === acknowledgedId,
    )
      ? acknowledgedId
      : undefined;
  const sessionConversationId = isNewChat ? firstReplyConversationId : routeConversationId;
  const [occupied, setOccupied] = useState<string | null>(null);
  // At large text sizes the workspace slot may disappear while a question is open.
  // Keep the overflow menu in that space even between two occupied states.
  const narrow = useScaledMaxWidth(288);
  const crowded =
    isSmallScreen && !!sessionConversationId && (narrow || occupied === sessionConversationId);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const setPlace = useSetAtom(headerWorkspaceSlot);
  const place = useCallback(
    (element: HTMLDivElement | null) => {
      if (!sessionConversationId) return;
      if (element)
        setPlace({ element, id: sessionConversationId, small: isSmallScreen, setOccupied });
      else setPlace((current) => (current?.id === sessionConversationId ? null : current));
    },
    [setPlace, sessionConversationId, isSmallScreen],
  );
  const showPullRequest =
    !isNewChat &&
    parentConversationId == null &&
    conversation?.conversationId === routeConversationId &&
    isCodeConversation(conversation);

  const { user } = useAuthContext();
  const canHandoff = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const handoff = useHandoffAction(
    startupConfig?.sessionHandoff === true &&
      !startupConfig.modelSpecs?.enforce &&
      canHandoff === true &&
      !readOnly &&
      parentConversationId == null &&
      acknowledgedId === routeConversationId &&
      typeof routeConversationId === 'string' &&
      handoffId.safeParse(routeConversationId).success &&
      user?.id != null &&
      conversation?.user === user.id
      ? {
          user: user.id,
          conversation: routeConversationId,
          anchor: isSubmitting ? undefined : latestMessageId,
          getMessages,
        }
      : undefined,
  );

  const interfaceConfig = useMemo(
    () => startupConfig?.interface ?? defaultInterface,
    [startupConfig],
  );

  const presets =
    !readOnly && interfaceConfig.presets === true && interfaceConfig.modelSelect === true;
  const hasAccessToBookmarks = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });

  const hasAccessToMultiConvo = useHasAccess({
    permissionType: PermissionTypes.MULTI_CONVO,
    permission: Permissions.USE,
  });

  const hasAccessToTemporaryChat = useHasAccess({
    permissionType: PermissionTypes.TEMPORARY_CHAT,
    permission: Permissions.USE,
  });
  /** An administrator-enforced mode is not a role grant, so it is overlaid here rather than
   *  written into the role's stored permissions; the control is read-only either way. */
  const showTemporaryChat =
    hasAccessToTemporaryChat === true || isForcedTemporaryRetention(interfaceConfig.retentionMode);

  /** Child threads are view-only records of their parent's run and have no trace of their own. */
  const trace = useTraceControl({
    conversationId: isNewChat ? null : routeConversationId,
    traceViewer: interfaceConfig.traceViewer,
    isSubmitting,
    enabled: parentConversationId == null,
  });

  /** The session rail replaces the popover unless the deployment turned it off. Until the
   *  config answers, neither is drawn, so a deployment without the rail never shows its control. */
  const sessionRail = startupConfig != null && interfaceConfig.sessionRail !== false;

  /** The Slack thread this chat came from; the context can still hold the previous chat. */
  const slack =
    !isNewChat && conversation?.conversationId === routeConversationId
      ? conversation?.channel
      : undefined;

  /** The drawer covers the header on mobile; keep its controls out of the tab order. */
  const hiddenBehindNav = navVisible === true && isSmallScreen && 'hidden';

  return (
    /* The composer review is in a z-10 stacking context. Keep header controls
       above it when a tall review reaches the top of a short viewport.
       On a phone the buttons fill the row, so the row stays solid behind them and only its
       lower edge fades: scrolled text would otherwise show in the gaps between them. */
    <div
      data-chat-header=""
      className={cn(
        'has-[[data-agent-work]]:bg-surface-canvas has-[[data-workspace-header]]:bg-surface-canvas from-surface-canvas text-text-primary md:from-surface-canvas/80 md:via-surface-canvas/50 2xl:from-surface-canvas/0 theme-chrome-quiet:bg-surface-canvas theme-chrome-quiet:bg-none absolute top-0 z-20 flex h-[3.25rem] w-full items-center gap-2 bg-gradient-to-b from-85% to-transparent p-2 font-semibold has-[[data-agent-work]]:bg-none has-[[data-workspace-header]]:bg-none md:from-0% 2xl:via-transparent',
        crowded && 'max-[24rem]:gap-1 max-[22.5rem]:px-1',
      )}
    >
      <div className={cn('flex-shrink-0 items-center', isSmallScreen ? 'flex' : 'hidden')}>
        <OpenSidebar testId="header-open-sidebar-button" />
      </div>

      <div
        className={cn(
          'flex min-w-0 flex-1 items-center gap-2',
          !isSmallScreen && 'ps-3',
          crowded && 'max-[24rem]:gap-1',
          hiddenBehindNav,
        )}
      >
        {parentConversationId != null && (
          <SubagentThreadLink threadId={parentConversationId} labelClassName="hidden lg:inline" />
        )}
        {!readOnly && <ModelSelector startupConfig={startupConfig} />}
        {presets && (
          <PresetsMenu
            open={presetsOpen}
            setOpen={setPresetsOpen}
            overflow={crowded ? anchor : undefined}
          />
        )}
        {hasAccessToBookmarks === true && (
          <div className={cn('items-center empty:hidden', isSmallScreen ? 'hidden' : 'flex')}>
            <BookmarkMenu />
          </div>
        )}
        {!readOnly && hasAccessToMultiConvo === true && (
          <div className={cn('items-center empty:hidden', isSmallScreen ? 'hidden' : 'flex')}>
            <AddMultiConvo />
          </div>
        )}
        {!readOnly && parentConversationId == null && sessionConversationId && (
          <div
            ref={place}
            className="flex min-w-10.5 shrink-[100] items-center empty:hidden max-md:shrink-[9999] md:has-[[data-workspace-retry]]:min-w-[5.375rem] md:has-[[data-workspace-retry]]:gap-2"
          />
        )}
        {/* Desktop only: its details open to the right, into the room this cluster leaves free.
            Small screens reach the same card from the overflow menu. */}
        {!isSmallScreen && showPullRequest && (
          <PullRequestChip key={`pr-${routeConversationId}`} conversationId={routeConversationId} />
        )}
        {!isSmallScreen && slack && <SlackChip channel={slack} />}
      </div>

      <div
        className={cn(
          'flex shrink-0 items-center gap-2',
          crowded && 'max-[24rem]:gap-1',
          hiddenBehindNav,
        )}
      >
        {isSmallScreen && <UpdateButton header />}
        {slack && <OpenInSlack channel={slack} compact={isSmallScreen} />}
        {showTemporaryChat && <TemporaryChatIndicator />}
        {!isNewChat && !crowded && <NewChat className={isSmallScreen ? undefined : 'hidden'} />}
        {sessionConversationId && !readOnly && parentConversationId == null && (
          <ShowChanges id={sessionConversationId} />
        )}
        {sessionRail && sessionConversationId != null && parentConversationId == null && (
          <Session
            key={sessionConversationId}
            conversationId={sessionConversationId}
            latestMessageId={latestMessageId}
            agentId={conversation?.agent_id}
            isSubmitting={isSubmitting}
            autoOpen={interfaceConfig.sessionRailAutoOpen !== false}
            files={!readOnly}
          />
        )}
        {startupConfig != null && !sessionRail && !isNewChat && parentConversationId == null && (
          <BackgroundTasksButton
            key={routeConversationId}
            conversationId={routeConversationId}
            isSubmitting={isSubmitting}
          />
        )}
        {/* Avoid mounting a second action tree on desktop startup. Once visited, retain it
            so resizing does not discard dialogs opened from the mobile menu. */}
        {(isSmallScreen || hasShownMobileMenu) && (
          <HeaderMenu
            newChat={crowded && !isNewChat}
            anchor={anchor}
            presetsOpen={crowded && presetsOpen}
            openPresets={crowded && presets ? () => setPresetsOpen(true) : undefined}
            handoffItem={isSmallScreen ? handoff?.item : undefined}
            startupConfig={startupConfig}
            trace={trace}
            readOnly={readOnly}
            pullRequestConversationId={showPullRequest ? routeConversationId : undefined}
            className={isSmallScreen ? undefined : 'hidden'}
          />
        )}
        <div className={cn('items-center gap-2', isSmallScreen ? 'hidden' : 'flex')}>
          {trace.show && <TraceButton onClick={trace.open} />}
          <ExportAndShareMenu
            handoffItem={!isSmallScreen ? handoff?.item : undefined}
            isSharedButtonEnabled={startupConfig?.sharedLinksEnabled ?? false}
            readOnly={readOnly}
          />
          {showTemporaryChat && <TemporaryChat />}
        </div>
      </div>
      {handoff?.dialog}
    </div>
  );
}

const MemoizedHeader = memo(Header);
MemoizedHeader.displayName = 'Header';

export default MemoizedHeader;
