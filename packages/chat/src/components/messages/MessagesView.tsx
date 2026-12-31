import { useState, useCallback, useEffect } from 'react';
import { useAtomValue } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { cn, useLocalize } from '@librechat/client';
import type { RefObject, ReactNode, ReactElement } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { MessagesScrollButtonProps } from './ScrollButton';
import type { MessagesThreadProps } from './thread/Thread';
import {
  createRowGates,
  RowMountProvider,
  useProgressiveRowMount,
  pinsByHand,
} from '../../react/messages/useProgressiveRowMount';
import { OffscreenRowsProvider, useOffscreenRows } from '../../react/messages/offscreen';
import useMessageScrolling from '../../react/messages/useMessageScrolling';
import useConversationSeen from '../../react/messages/useConversationSeen';
import useScrollbarGutter from '../../react/messages/useScrollbarGutter';
import { useOptionalSteerHost } from '../../react/steer/host';
import { useMessagesHost } from '../../react/messages/host';
import { sentMessageFamily } from '../../react/generation';
import { useChatContext } from '../../react/chat/context';
import { useMessagePartsHost } from '../../react/host';
import useHeldEdit from '../../react/messages/edit';
import PendingSteers from './PendingSteers';
import ScrollButton from './ScrollButton';
import PendingTurn from './PendingTurn';
import MessageNav from './MessageNav';
import { scroller } from './scroller';
import Thread from './thread/Thread';
import Answering from './Answering';
import HeldSend from './HeldSend';

export type { MessagesThreadProps, MessagesScrollButtonProps };

export type MessagesViewProps = {
  messagesTree?: TMessage[] | null;
  messages?: TMessage[] | null;
  /** The viewer's preference for the scroll-to-bottom control. */
  showScrollButton: boolean;
  /** The viewer's chat-width preference. */
  maximizeChatSpace: boolean;
  /** Renders the thread as a flat row list (the default) or, when `false`, as a recursive tree. */
  flatThread?: boolean;
  /**
   * Whether this is the page's main list, which owns the `messages-end` id and the screenshot
   * target that the app and its tests look up page-wide. A list mounted beside it passes `false`
   * and leaves both to the main one.
   */
  primary?: boolean;
  /** Renders the conversation's rows; the package thread by default. */
  renderThread?: (props: MessagesThreadProps) => ReactNode;
  /** Renders the turn the reader just sent, ahead of its reply, at the thread's tail. */
  renderPendingTurn?: (props: {
    scrollableRef: RefObject<HTMLDivElement>;
    messages?: TMessage[] | null;
    maximizeChatSpace: boolean;
  }) => ReactNode;
  /** Renders the steers waiting on the conversation's run, after the last row. */
  renderPendingSteers?: (props: {
    conversationId: string;
    index: number;
    fullWidth: boolean;
  }) => ReactNode;
  /** Renders the scroll-to-bottom control; the package control by default. */
  renderScrollButton?: (props: MessagesScrollButtonProps) => ReactNode;
  /** Renders the in-thread navigation rail; the package rail by default. */
  renderNav?: (props: {
    conversationId?: string | null;
    scrollableRef: RefObject<HTMLDivElement>;
  }) => ReactNode;
};

const followByDefault = (): boolean => true;
const neverAnswering = (): boolean => false;
const renderDefaultThread = (props: MessagesThreadProps): ReactNode => <Thread {...props} />;
const renderDefaultScrollButton = (props: MessagesScrollButtonProps): ReactNode => (
  <ScrollButton {...props} />
);
/** Keyed so a warm switch releases the outgoing conversation's rail. */
const renderDefaultNav: NonNullable<MessagesViewProps['renderNav']> = ({
  conversationId,
  scrollableRef,
}) => (
  <MessageNav key={conversationId} conversationId={conversationId} scrollableRef={scrollableRef} />
);

const renderDefaultPendingTurn: NonNullable<MessagesViewProps['renderPendingTurn']> = ({
  scrollableRef,
  messages,
  maximizeChatSpace,
}) => (
  <PendingTurn
    scrollableRef={scrollableRef}
    messages={messages}
    maximizeChatSpace={maximizeChatSpace}
  />
);

const renderDefaultPendingSteers: NonNullable<MessagesViewProps['renderPendingSteers']> = (
  props,
) => <PendingSteers {...props} />;

/**
 * The message list: the scroll container, the rendered thread with its progressive mount
 * window, the pending tail, and the end marker the scroll and seen reporting watch. The
 * pending turn, pending steers, scroll control and navigation rail are the package's own
 * unless a caller passes a slot. The pending rows stay unmounted when no steer host is
 * present, so a shared page does not call the steer hooks.
 */
export default function MessagesView({
  messagesTree,
  messages,
  showScrollButton,
  maximizeChatSpace,
  flatThread,
  primary = true,
  renderThread = renderDefaultThread,
  renderPendingTurn: renderPendingTurnSlot,
  renderPendingSteers: renderPendingSteersSlot,
  renderScrollButton = renderDefaultScrollButton,
  renderNav = renderDefaultNav,
}: MessagesViewProps): ReactElement {
  const localize = useLocalize();
  const host = useMessagesHost();
  const steerHost = useOptionalSteerHost();
  const renderPendingTurn =
    renderPendingTurnSlot ?? (steerHost == null ? undefined : renderDefaultPendingTurn);
  const renderPendingSteers =
    renderPendingSteersSlot ?? (steerHost == null ? undefined : renderDefaultPendingSteers);
  const hostFlatThread = host.useFlatThread();
  const flat = flatThread ?? hostFlatThread;
  const fontSize = useMessagePartsHost().useFontSize();
  const screenshotTargetRef = host.useScreenshotTarget();
  const [currentEditId, setCurrentEditId] = useState<string | number | null>(-1);

  const {
    index,
    conversation,
    isSubmitting,
    abortScroll,
    setAbortScroll,
    latestMessageId,
    latestMessageDepth,
    messagesKey,
    getMessages,
  } = useChatContext();
  const conversationId = conversation?.conversationId;
  useHeldEdit({ index, getMessages, isSubmitting, conversationId, open: setCurrentEditId });
  const autoScroll = host.useAutoScroll();
  const { useFollowResponse = followByDefault, useIsAnswering = neverAnswering } = host;
  const followResponse = useFollowResponse();
  const isAnswering = useIsAnswering(conversationId);
  const sentMessageId = useAtomValue(sentMessageFamily(index));
  const {
    contentRef,
    scrollableRef,
    messagesEndRef,
    handleSmoothToRef,
    debouncedHandleScroll,
    handleNearBottomChange,
    handleInsertAbove,
    isGliding,
  } = useMessageScrolling({
    messagesTree,
    conversationId,
    isSubmitting,
    isAnswering,
    abortScroll,
    setAbortScroll,
    autoScroll,
    followResponse,
    sentMessageId,
  });

  useScrollbarGutter(scrollableRef);
  const observeRow = useOffscreenRows(scrollableRef);

  /** Re-arm from the conversation that owns the RENDERED tree: the app's conversation id lags
   *  the route during warm-cache navigation, and keying off it would first mount the new tree
   *  unwindowed, then narrow it after the fact, visibly unmounting rows the user is already
   *  reading. An empty tree has no message to name its owner, so the route's key stands in. */
  const treeConversationId = messagesTree?.[0]?.conversationId ?? (messagesKey || conversationId);

  /** Direct measurement for the one trigger the observer cannot serve: after a messages
   *  revalidation commits, the end marker may sit where no threshold was crossed, so no
   *  report comes; the seen hook re-measures the committed tree instead. Mirrors the
   *  observer's near-bottom meaning: the end marker inside the scrollable viewport. */
  const measureNearBottom = useCallback(() => {
    const end = messagesEndRef.current;
    const scrollable = scrollableRef.current;
    if (!end || !scrollable) {
      return null;
    }
    return end.getBoundingClientRect().top <= scrollable.getBoundingClientRect().bottom + 1;
  }, [messagesEndRef, scrollableRef]);

  /** MessageRow owns the durable DOM id. Scoping the lookup to this content root prevents a stale
   * row in another mounted surface from proving a hidden sibling branch visible. A body child is
   * required because progressive mounting can expose the row shell before its body commits. */
  const isResponseRendered = useCallback(
    (messageId: string) => {
      const content = contentRef.current;
      const row = document.getElementById(messageId);
      if (!content || !row || !content.contains(row)) {
        return false;
      }
      const body = row.querySelector('[data-testid="message-body"]');
      return (
        body != null && (body.childElementCount > 0 || (body.textContent?.trim().length ?? 0) > 0)
      );
    },
    [contentRef],
  );

  /** Piggybacks the messages-end observer rather than adding a second one, and stays a plain
   *  callback so intersection flips keep re-rendering only the scroll control. */
  const reportNearBottom = useConversationSeen(
    host.useSeenSource(),
    conversationId ?? undefined,
    isSubmitting,
    measureNearBottom,
    isResponseRendered,
  );
  const handleNearBottom = useCallback(
    (isNearBottom: boolean) => {
      handleNearBottomChange(isNearBottom);
      reportNearBottom(isNearBottom);
    },
    [handleNearBottomChange, reportNearBottom],
  );

  const [gates] = useState(createRowGates);
  const mountWindow = useProgressiveRowMount({
    tailDepth: latestMessageDepth,
    anchorBottom: autoScroll || isSubmitting,
    isSubmitting,
    conversationId: treeConversationId,
    scrollableRef,
    gates,
    onInsertAbove: handleInsertAbove,
  });
  useEffect(() => {
    const isNearBottom = measureNearBottom();
    if (isNearBottom != null) {
      reportNearBottom(isNearBottom);
    }
  }, [latestMessageId, measureNearBottom, mountWindow, reportNearBottom, messagesTree]);

  /* Pending steers render inside the streaming reply rather than as a stack floating over the
     bottom of the thread, so there is no band to reserve here and nothing publishes an overlay
     height. Composer panels that do float (an answer popover, a tool-approval review) are
     handled by the scroll control through `composerOverlayCountFamily`. */
  const overlayConversationId = conversationId ?? Constants.NEW_CONVO;
  const nav = renderNav?.({ conversationId: treeConversationId, scrollableRef });
  return (
    <div
      className="relative flex-1 overflow-hidden overflow-y-auto"
      data-chat-view={primary ? '' : undefined}
    >
      {/* `NAV_CLEARANCE` keys off this mark, so controls give way only where a rail is drawn and
          its box reaches the column. */}
      <div className="relative h-full" data-message-nav={nav == null ? undefined : ''}>
        {/* While the mount hook pins the anchor row itself (document-space measurement), the
            browser's scroll anchoring is off: the two reacting to the same insertions would
            double-correct. Otherwise the browser holds the reader and the hook stands down. */}
        <div
          {...scroller}
          className={cn(
            scroller.className,
            mountWindow != null && pinsByHand(isSubmitting) && '[overflow-anchor:none]',
          )}
          onScroll={debouncedHandleScroll}
          ref={scrollableRef}
          data-chat-scroll=""
        >
          <div ref={contentRef} data-chat-content="" className="flex flex-col pt-14 pb-9">
            {messagesTree === null || messagesTree?.length === 0 ? (
              <div
                className={cn(
                  'text-text-secondary flex w-full items-center justify-center p-3',
                  fontSize,
                )}
              >
                {localize('com_ui_nothing_found')}
              </div>
            ) : (
              <>
                <div
                  key={treeConversationId}
                  ref={primary ? screenshotTargetRef : undefined}
                  data-conversation-id={treeConversationId}
                  data-testid={primary ? 'screenshot-target' : undefined}
                  data-print-thread={primary ? '' : undefined}
                >
                  <RowMountProvider mountWindow={mountWindow} gates={gates}>
                    <OffscreenRowsProvider observe={observeRow}>
                      {renderThread({
                        messagesTree,
                        messages,
                        conversationId: treeConversationId,
                        flat,
                        currentEditId,
                        setCurrentEditId,
                      })}
                    </OffscreenRowsProvider>
                  </RowMountProvider>
                </div>
                {/* It has nothing to show while the page writes the answer itself, and the list
                    renders on every frame of that. */}
                {!isSubmitting && <Answering messages={messages} fullWidth={maximizeChatSpace} />}
                {renderPendingTurn?.({ scrollableRef, messages, maximizeChatSpace })}
              </>
            )}
            {/** The pending surface is renderer-independent: every thread renderer ends at
             * this shared tail. Keeping its mount here also preserves recovery controls when
             * the tree is temporarily empty during navigation or delivery.
             *
             * It keys off the RENDERED tree for the same reason the mount window does: during
             * warm-cache navigation the app's conversation id still names the source chat, and
             * its Cancel and Escalate actions would mutate that run while sitting at the
             * destination thread's tail. */}
            {treeConversationId != null &&
              renderPendingSteers?.({
                conversationId: treeConversationId,
                index,
                fullWidth: maximizeChatSpace,
              })}
            <HeldSend
              conversationId={treeConversationId}
              index={index}
              fullWidth={maximizeChatSpace}
            />
            <div
              id={primary ? 'messages-end' : undefined}
              className="group h-0 w-full shrink-0"
              ref={messagesEndRef}
            />
          </div>
        </div>

        {renderScrollButton?.({
          conversationId: overlayConversationId,
          enabled: showScrollButton,
          maximizeChatSpace,
          scrollableRef,
          messagesEndRef,
          scrollHandler: handleSmoothToRef,
          onNearBottomChange: handleNearBottom,
          isGliding,
        })}

        {nav}
      </div>
    </div>
  );
}
