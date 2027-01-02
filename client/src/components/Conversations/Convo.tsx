import React, { memo, useId, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useDrag } from 'react-dnd';
import { Link2 } from 'lucide-react';
import { useAtomValue } from 'jotai';
import { useRecoilValue } from 'recoil';
import { useParams } from 'react-router-dom';
import { Spinner, useToastContext, useMediaQuery } from '@librechat/client';
import {
  Constants,
  PULL_REQUEST_BATCH_VERSION,
  supportsConversationTitleOwnership,
} from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { ConversationDragItem } from './dnd';
import {
  useGetStartupConfig,
  usePinConversationMutation,
  useUpdateConversationMutation,
} from '~/data-provider';
import { cn, logger, setDocumentTitle, isConversationUnseen, hasRealTitle } from '~/utils';
import { useNavigateToConvo, useLocalize, useShiftKey, useProjectsAccess } from '~/hooks';
import { isCodeConversation } from '~/components/Chat/PullRequest/code';
import PullRequestRowMark from '~/components/Chat/PullRequest/RowMark';
import { useWorkspace } from '~/components/Workspace/presentation';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import ConversationEndpointIcon from './ConversationEndpointIcon';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { focusableInRow, resolveRowBeside } from './focus';
import { areConversationRenderPropsEqual } from './utils';
import { withBasePath } from '~/utils/redirect';
import { NotificationSeverity } from '~/common';
import { CONVERSATION_DRAG_TYPE } from './dnd';
import ActivityDate from './ActivityDate';
import ProjectBadge from './ProjectBadge';
import ConvoActions from './ConvoActions';
import { rowEndClasses } from './rowEnd';
import UnpinButton from './UnpinButton';
import RenameForm from './RenameForm';
import SlackMark from './SlackMark';
import ConvoLink from './ConvoLink';
import store from '~/store';

interface ConversationProps {
  conversation: TConversation;
  retainView: () => void;
  toggleNav: (afterSlide?: () => void) => void;
  isGenerating?: boolean;
  isWorking?: boolean;
  /** The run stands still until this person answers, so nothing turns. */
  isWaiting?: boolean;
  /** Sidebar rows double as drag sources for filing the chat into a project;
   *  other surfaces leave this off. */
  draggable?: boolean;
  /** Lets a wrapper that owns its own drag source release it while the title is
   *  being edited, the way this row releases its own. */
  onRenamingChange?: (renaming: boolean) => void;
  /** Shortcuts an owning list handles for this row, declared on its focusable
   *  element so they are announced rather than left to be discovered. */
  keyShortcuts?: string;
  /** Names the chat's project on rows listed outside that project. */
  showProjectBadge?: boolean;
  /** The date a workspace page row shows at its end, already formatted by the list. */
  date?: { raw: string; label: string };
  /** For the page layout's menu: the row stands on the lines of the menu's entries, its title has
   *  the full width, and a pinned row is unpinned from its menu. */
  compact?: boolean;
}

function Conversation({
  conversation,
  retainView,
  toggleNav,
  isGenerating = false,
  isWorking = false,
  isWaiting = false,
  draggable = false,
  onRenamingChange,
  keyShortcuts,
  showProjectBadge = false,
  date,
  compact = false,
}: ConversationProps) {
  const params = useParams();
  const workspace = useWorkspace();
  const guard = useAtomValue(leaveGuardAtom);
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { navigateToConvo } = useNavigateToConvo();
  const currentConvoId = useMemo(() => params.conversationId, [params.conversationId]);
  const updateConvoMutation = useUpdateConversationMutation(currentConvoId ?? '');
  const unpinMutation = usePinConversationMutation();
  const activeConversationId = useRecoilValue(store.conversationIdByIndex(0));
  const isSmallScreen = useDrawerViewport();
  /* A deployment with shared links off leaves existing links in the database but stops
     serving them, so the row must not advertise one that no longer resolves. */
  const { data: startupConfig } = useGetStartupConfig();
  const sharedLinksEnabled = startupConfig?.sharedLinksEnabled === true;
  /* Show per-conversation icons consistently across the sidebar and Chats workspace. */
  const showIcon = startupConfig?.interface?.conversationIcons !== false;
  const isSharedBadgeVisible = conversation.isShared === true && sharedLinksEnabled;
  const projectLabelId = useId();
  const pullRequestLabelId = useId();
  const slackLabelId = useId();
  /** The mark owns the description text; the row points at it only while it is in the page. */
  const [pullRequestDescribed, setPullRequestDescribed] = useState(false);
  const showPullRequest =
    startupConfig?.pullRequestsEnabled === true &&
    startupConfig.pullRequestsBatchVersion === PULL_REQUEST_BATCH_VERSION &&
    /* A row the listing replica stamped carries its code decision, so only code conversations
       ask. One without the stamp (an older replica, a row inserted from the cache) cannot be
       told apart from an ordinary chat and keeps asking, as before. */
    (conversation.codeDecisionListed !== true || isCodeConversation(conversation)) &&
    !isGenerating;
  const { canUse: canUseProjects } = useProjectsAccess();
  const projectBadgeProjectId =
    showProjectBadge && canUseProjects ? conversation.chatProjectId : undefined;
  const isUnseen = isConversationUnseen(conversation);
  const { conversationId, title = '' } = conversation;
  const hasTitle = conversation.titleSetByUser === true || hasRealTitle(title);
  const canRename =
    supportsConversationTitleOwnership(startupConfig) || (!isGenerating && hasTitle);
  const displayTitle = title && !hasTitle ? localize('com_ui_new_chat') : title;

  const [titleInput, setTitleInput] = useState(title || '');
  const [renaming, setRenamingState] = useState(false);
  const [isPopoverActive, setIsPopoverActive] = useState(false);
  const [contextMenuPosition, setContextMenuPosition] = useState<{ x: number; y: number }>();
  const [isHovered, setIsHovered] = useState(false);
  // Lazy-load ConvoOptions to avoid running heavy hooks for all conversations
  const [hasInteracted, setHasInteracted] = useState(false);

  const previousTitle = useRef(title);
  const containerRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);

  const onRenamingChangeRef = useRef(onRenamingChange);
  onRenamingChangeRef.current = onRenamingChange;

  const setRenaming = useCallback((next: boolean) => {
    setRenamingState(next);
    onRenamingChangeRef.current?.(next);
  }, []);

  /* A row can be removed mid-rename, for instance by unpinning the same chat
   * from the project list that renders it too. Without this the owner would
   * keep treating the row as renaming and, once it came back, leave its drag
   * source released for the rest of the section's life. */
  useEffect(
    () => () => {
      onRenamingChangeRef.current?.(false);
    },
    [],
  );

  /* HTML5 drag needs a hover-capable pointer: connecting the source on touch
   * stamps `draggable="true"` on the row, and iOS Safari then hands taps to the
   * drag recognizer instead of synthesizing a click, so the row would only
   * select on the second tap. A `draggable` ancestor also swallows drag-select
   * inside the rename input, so the source is released while renaming. */
  const canHoverPointer = useMediaQuery('(hover: hover)');
  const [, dragConnector] = useDrag<ConversationDragItem, unknown, unknown>({
    type: CONVERSATION_DRAG_TYPE,
    item: () => ({
      conversationId: conversationId ?? '',
      chatProjectId: conversation.chatProjectId ?? null,
      pinned: conversation.pinned === true,
    }),
  });
  dragConnector(draggable && canHoverPointer && !renaming ? containerRef : null);

  useEffect(() => {
    if (title !== previousTitle.current) {
      setTitleInput(title as string);
      previousTitle.current = title;
    }
  }, [title]);

  const isActiveConvo = useMemo(() => {
    if (conversationId === Constants.NEW_CONVO) {
      return currentConvoId === Constants.NEW_CONVO;
    }

    if (currentConvoId !== Constants.NEW_CONVO) {
      return currentConvoId === conversationId;
    } else {
      return activeConversationId === conversationId;
    }
  }, [currentConvoId, conversationId, activeConversationId]);
  /** Only the open conversation's row answers to shift. */
  const isShiftHeld = useShiftKey(isActiveConvo);

  const handleRename = () => {
    if (!canRename) return;
    setIsPopoverActive(false);
    setContextMenuPosition(undefined);
    setTitleInput(title as string);
    setRenaming(true);
  };

  const handleRenameSubmit = async (newTitle: string) => {
    if (
      !canRename ||
      !conversationId ||
      (newTitle === title && conversation.titleSetByUser === true)
    ) {
      setRenaming(false);
      return;
    }

    try {
      await updateConvoMutation.mutateAsync({
        conversationId,
        title: newTitle.trim() || localize('com_ui_untitled'),
      });
      setRenaming(false);
    } catch (error) {
      logger.error('Error renaming conversation', error);
      setTitleInput(title as string);
      showToast({
        message: localize('com_ui_rename_failed'),
        severity: NotificationSeverity.ERROR,
        showIcon: true,
      });
      setRenaming(false);
    }
  };

  const handleCancelRename = () => {
    setTitleInput(title as string);
    setRenaming(false);
  };

  /* One-way: a row that has been reached keeps its overflow control mounted for
   * as long as the row itself lives. Resetting this on leave unmounted the
   * control and remounted it on the next entry, one frame after the row's hover
   * had already revealed its slot — so the button arrived a frame late and
   * restarted its hover fill from transparent every time the pointer crossed
   * the row's edge, which reads as a flicker.
   *
   * What stays is the trigger and its menu store. The menu's mutations, route
   * and chat-context subscriptions mount inside `ConvoOptions` only once the
   * menu is used, so a pointer sweeping the Pinned section, which mounts every
   * pinned row at once, leaves a trigger per row it touched rather than a
   * menu. */
  const handleMouseEnter = useCallback(() => {
    setHasInteracted(true);
  }, []);

  /* Matches the favorites' row-level unpin: one click on the pin badge, no
   * menu digging. The row unmounts once the pinned refetch lands, so focus is
   * handed to a neighbouring row first. Where that row is has to be resolved
   * before the mutation, not in its callback: by then the refetch may already
   * have unmounted this row and cleared the ref the search starts from. */
  const unpinConvo = useCallback(() => {
    if (!conversationId) {
      return;
    }
    const row = containerRef.current;
    /* Outside the pinned list there is no successor, because the row stays put.
     * The pin badge that had focus does not, though, so focus moves to the
     * row's own link rather than falling to the document. */
    const successor =
      row?.contains(document.activeElement) === true
        ? (resolveRowBeside(row) ?? focusableInRow(row))
        : null;
    unpinMutation.mutate(
      { conversationId, pinned: false },
      {
        onSuccess: () => {
          const activeElement = document.activeElement;
          const focusInRow = row?.contains(activeElement) === true;
          const rowRemovedFocus =
            row?.isConnected === false &&
            (activeElement === document.body || activeElement === document.documentElement);
          if (successor?.isConnected && (focusInRow || rowRemovedFocus)) {
            successor.focus();
          }
        },
        onError: () => {
          showToast({
            message: localize('com_ui_unpin_error'),
            severity: NotificationSeverity.ERROR,
            showIcon: true,
          });
        },
      },
    );
  }, [conversationId, unpinMutation, showToast, localize]);

  const handlePopoverOpenChange = useCallback((open: boolean) => {
    setIsPopoverActive(open);
    if (!open) {
      setContextMenuPosition(undefined);
    }
  }, []);

  const handleNavigation = (ctrlOrMetaKey: boolean) => {
    if (ctrlOrMetaKey && !isGenerating) {
      toggleNav();
      const baseUrl = window.location.origin;
      const path = withBasePath(`/c/${conversationId}`);
      window.open(baseUrl + path, '_blank');
      return;
    }

    if (isPopoverActive) {
      return;
    }

    if (isActiveConvo) {
      if (isSmallScreen) {
        toggleNav();
      }
      return;
    }

    /** The navigation rides `afterSlide`: run synchronously it flushes the
     * conversation-switch commit in the tap's task, stalling the drawer's
     * first frame — the exact delay the animated toggle exists to avoid. */
    const go = () =>
      toggleNav(() => {
        setDocumentTitle(title);
        navigateToConvo(conversation, {
          currentConvoId,
        });
      });
    /* A page with unsaved edits, such as a schedule beside this list, asks before it is left,
     * and before the drawer closes, so that staying leaves the drawer open. */
    if (guard) {
      guard(go);
    } else {
      go();
    }
  };

  const convoOptionsProps = {
    title,
    isPinned: conversation.pinned,
    /* The row's own state, not the list's: the sidebar shows unarchived pins beside an
       archived list, and the previous page's rows stay on screen while the next loads. */
    isArchived: conversation.isArchived === true,
    retainView,
    toggleNav,
    renameHandler: handleRename,
    canRename,
    isActiveConvo,
    isUnseen,
    conversationId,
    chatProjectId: conversation.chatProjectId ?? null,
    isPopoverActive,
    isGenerating,
    contextMenuPosition,
    onOpenChange: handlePopoverOpenChange,
    isShiftHeld: isActiveConvo && !isGenerating ? isShiftHeld : false,
  };

  /* Reserve the trailing action slot width at rest so hovering or focusing a row
   * reveals controls via compositor opacity without shifting the title, unpin
   * badge, or pull-request mark. Where any pointer is coarse, keep the slot
   * visible and tappable without waiting for hover. */
  const shiftWide = !isPopoverActive && isActiveConvo && isShiftHeld && !isGenerating;
  let actionWidthClassName = isSmallScreen ? 'w-9' : 'w-7';
  if (shiftWide) {
    actionWidthClassName = 'w-[3.75rem]';
  }
  const alwaysVisibleAction = isGenerating || isPopoverActive || isActiveConvo || isSmallScreen;
  const actionTransitionClassName = workspace
    ? 'transition-none'
    : 'no-touch:transition-opacity no-touch:duration-150 no-touch:ease-out motion-reduce:transition-none';
  const actionVisibilityClassName = alwaysVisibleAction
    ? 'pointer-events-auto opacity-100'
    : cn(
        'pointer-events-auto opacity-100 no-touch:pointer-events-none no-touch:opacity-0 no-touch:group-focus-within:pointer-events-auto no-touch:group-focus-within:opacity-100 no-touch:group-hover:pointer-events-auto no-touch:group-hover:opacity-100',
        actionTransitionClassName,
      );

  const menu = !renaming && <ConvoActions {...convoOptionsProps} hasInteracted={hasInteracted} />;
  const actions = compact ? (
    <div
      ref={actionsRef}
      className={cn(
        rowEndClasses({
          isSelected: isActiveConvo || isPopoverActive,
          isOpen: isPopoverActive || shiftWide,
        }),
        renaming && 'hidden',
      )}
    >
      <div className={cn('flex items-center justify-center', actionWidthClassName)}>{menu}</div>
    </div>
  ) : (
    <div
      className={cn(
        'relative z-10 me-1 flex shrink-0 items-center justify-center self-stretch',
        actionWidthClassName,
        actionVisibilityClassName,
      )}
    >
      {menu}
    </div>
  );

  const pullRequest = showPullRequest ? (
    <PullRequestRowMark
      conversationId={conversationId ?? ''}
      labelId={pullRequestLabelId}
      onDescribed={setPullRequestDescribed}
      rowRef={containerRef}
      selected={isActiveConvo || isPopoverActive}
    />
  ) : null;

  const sharedBadge = isSharedBadgeVisible ? (
    <Link2 className="icon-sm text-text-secondary me-1 shrink-0" aria-hidden="true" />
  ) : null;

  const leading = (
    <span
      className={cn(
        'flex shrink-0 items-center',
        !workspace && projectBadgeProjectId && 'ps-2',
        workspace && 'me-1.5 gap-1 empty:me-0',
      )}
    >
      {projectBadgeProjectId && (
        <ProjectBadge projectId={projectBadgeProjectId} labelId={projectLabelId} />
      )}
      {workspace && pullRequest}
    </span>
  );

  const unpinProps = {
    testId: 'convo-unpin-button',
    keepVisible: isPopoverActive,
    onClick: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      unpinConvo();
    },
  };

  return (
    <div
      ref={containerRef}
      data-conversation-id={conversationId}
      className={cn(
        'group relative flex h-12 w-full items-center rounded-lg outline-hidden md:h-9',
        /* Around the whole row, over its marks and actions, when the link in it has the focus. */
        'after:ring-text-primary after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-lg has-[[data-conversation-link]:focus-visible]:after:ring-2 has-[[data-conversation-link]:focus-visible]:after:ring-inset',
        workspace && 'h-11 md:h-11',
        workspace &&
          (isActiveConvo || isPopoverActive ? 'bg-surface-hover' : 'hover:bg-surface-hover'),
        /* The bar takes a layer of its own: the link after it is positioned and has its own fill. */
        !workspace &&
          (isActiveConvo || isPopoverActive
            ? 'bg-surface-nav-selected before:bg-text-primary before:pointer-events-none before:absolute before:inset-s-0 before:top-1 before:bottom-1 before:z-10 before:w-0.5 before:rounded-full'
            : 'hover:bg-surface-nav-hover'),
        /* Focus brings up the actions too, which lie on the row's fill. */
        compact &&
          !(isActiveConvo || isPopoverActive) &&
          'no-touch:focus-within:bg-surface-nav-hover',
      )}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') {
          setIsHovered(true);
          setHasInteracted(true);
        }
      }}
      onPointerLeave={() => setIsHovered(false)}
      onPointerCancel={() => setIsHovered(false)}
      onContextMenu={(event) => {
        if (
          renaming ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        setContextMenuPosition({ x: event.clientX, y: event.clientY });
        setHasInteracted(true);
        setIsPopoverActive(true);
      }}
      onMouseEnter={handleMouseEnter}
      onFocus={handleMouseEnter}
      onClick={(e) => {
        if (renaming) {
          return;
        }
        if (e.button === 0) {
          handleNavigation(e.ctrlKey || e.metaKey);
        }
      }}
      style={{ cursor: renaming ? 'default' : 'pointer' }}
      data-testid="convo-item"
    >
      {!workspace && leading}
      {renaming ? (
        <RenameForm
          titleInput={titleInput}
          setTitleInput={setTitleInput}
          onSubmit={handleRenameSubmit}
          onCancel={handleCancelRename}
          localize={localize}
        />
      ) : (
        <ConvoLink
          href={withBasePath(`/c/${conversationId ?? Constants.NEW_CONVO}`)}
          isActiveConvo={isActiveConvo}
          isPopoverActive={isPopoverActive}
          isHovered={isHovered}
          isSharedBadgeVisible={isSharedBadgeVisible}
          isUnseen={isUnseen}
          isGenerating={isGenerating}
          isWorking={isWorking}
          isWaiting={isWaiting}
          title={displayTitle}
          tile={workspace}
          compact={compact}
          coverRef={compact ? actionsRef : undefined}
          reserveStatusGutter={!showIcon}
          onRename={handleRename}
          isSmallScreen={isSmallScreen}
          localize={localize}
          keyShortcuts={keyShortcuts}
          caption={
            workspace && conversation.channel ? (
              <SlackMark
                channel={conversation.channel}
                labelId={slackLabelId}
                caption={!isSmallScreen}
              />
            ) : undefined
          }
          describedBy={
            [
              projectBadgeProjectId ? projectLabelId : null,
              conversation.channel ? slackLabelId : null,
              showPullRequest && pullRequestDescribed ? pullRequestLabelId : null,
            ]
              .filter(Boolean)
              .join(' ') || undefined
          }
        >
          {/* Status sits on the avatar when icons are enabled, or in a reserved leading gutter
              when icons are disabled, so read, unread, and running titles stay aligned on one x.
              The ring is 2.125rem around the 1.25rem icon: offset by half the difference. */}
          {showIcon && (
            <span className="relative flex size-5 shrink-0 items-center justify-center">
              <ConversationEndpointIcon conversation={conversation} size={20} context="menu-item" />
              {isWaiting && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'bg-status-warning pointer-events-none absolute -inset-e-0.5 -bottom-0.5 size-2 rounded-full ring-2',
                    workspace &&
                      (isActiveConvo || isPopoverActive
                        ? 'ring-surface-hover'
                        : 'ring-surface-primary-alt group-hover:ring-surface-hover'),
                    !workspace &&
                      (isActiveConvo || isPopoverActive
                        ? 'ring-surface-nav-selected'
                        : 'ring-surface-sidebar group-hover:ring-surface-nav-hover'),
                  )}
                />
              )}
              {(isGenerating || isWorking) && !isWaiting && (
                <Spinner
                  size={34}
                  strokeWidth={1.9}
                  bgOpacity={0.14}
                  className="pointer-events-none absolute -inset-s-[0.4375rem] -top-[0.4375rem] size-[2.125rem]"
                />
              )}
              {isUnseen && !isGenerating && !isWaiting && (
                /* `ConvoLink`'s aria-label carries the text equivalent of the ring and the dot. */
                <span
                  aria-hidden="true"
                  className={cn(
                    'bg-status-info pointer-events-none absolute -inset-e-0.5 -bottom-0.5 size-2 rounded-full ring-2',
                    workspace &&
                      (isActiveConvo || isPopoverActive
                        ? 'ring-surface-hover'
                        : 'ring-surface-primary-alt group-hover:ring-surface-hover'),
                    !workspace &&
                      (isActiveConvo || isPopoverActive
                        ? 'ring-surface-nav-selected'
                        : 'ring-surface-sidebar group-hover:ring-surface-nav-hover'),
                  )}
                />
              )}
            </span>
          )}
          {!showIcon && isWaiting && (
            <span
              aria-hidden="true"
              className={cn(
                'bg-status-warning pointer-events-none absolute top-1/2 size-2 -translate-y-1/2 rounded-full',
                compact ? 'inset-s-3.5' : 'inset-s-1',
              )}
            />
          )}
          {!showIcon && (isGenerating || (isWorking && !isUnseen)) && !isWaiting && (
            <Spinner
              size={12}
              strokeWidth={3.3}
              bgOpacity={0.14}
              className={cn(
                'pointer-events-none absolute top-1/2 size-3 -translate-y-1/2',
                compact ? 'inset-s-3' : 'inset-s-0.5',
              )}
            />
          )}
          {!showIcon && isUnseen && !isGenerating && !isWaiting && (
            /* `ConvoLink`'s aria-label carries the text equivalent of the dot. */
            <span
              aria-hidden="true"
              className={cn(
                'bg-status-info pointer-events-none absolute top-1/2 size-2 -translate-y-1/2 rounded-full',
                compact ? 'inset-s-3.5' : 'inset-s-1',
              )}
            />
          )}
        </ConvoLink>
      )}
      {workspace && leading}
      {!workspace && (sharedBadge != null || conversation.channel != null) && (
        <span
          className={cn(
            'flex shrink-0 items-center',
            /* They give way to the actions, which lie over this end of the row. */
            compact &&
              'no-touch:transition-opacity no-touch:duration-150 no-touch:ease-out no-touch:group-focus-within:opacity-0 no-touch:group-hover:opacity-0 motion-reduce:transition-none',
            compact && (isPopoverActive || shiftWide) && 'no-touch:opacity-0',
          )}
        >
          {sharedBadge}
          {conversation.channel && (
            <span className="me-1 flex shrink-0 items-center">
              <SlackMark channel={conversation.channel} labelId={slackLabelId} />
            </span>
          )}
        </span>
      )}
      {conversation.pinned === true && !workspace && !compact && (
        <UnpinButton {...unpinProps} className="me-1" />
      )}
      {!workspace && (
        <span
          className={cn(
            'flex shrink-0 items-center',
            /* A button of its own, so the actions stand beside it instead of over it. */
            compact && pullRequestDescribed && 'no-touch:relative no-touch:z-20 no-touch:me-7',
          )}
        >
          {pullRequest}
        </span>
      )}
      {workspace ? (
        /* The date and the row's menu share the end of the row. Where a pointer can hover, the
           menu takes the date's place immediately while the row is hovered or focused, so neither
           moves the title; on touch both stay, side by side. The date stays non-interactive so
           its hidden stacking context never intercepts clicks on the overflow menu button. */
        <div className="no-touch:grid flex shrink-0 items-center justify-items-end gap-1 self-stretch *:[grid-area:1/1]">
          {date != null && (
            <ActivityDate
              date={date}
              className={cn(
                'no-touch:pe-3 pointer-events-none transition-none',
                'no-touch:group-focus-within:opacity-0 no-touch:group-hover:opacity-0',
                alwaysVisibleAction && 'no-touch:opacity-0',
              )}
            />
          )}
          {actions}
        </div>
      ) : (
        actions
      )}
    </div>
  );
}

export default memo(Conversation, areConversationRenderPropsEqual);
