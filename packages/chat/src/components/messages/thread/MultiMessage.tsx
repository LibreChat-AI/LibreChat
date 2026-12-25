import { memo, useEffect, useRef, useCallback } from 'react';
import { useAtom, useStore } from 'jotai';
import type { NamedExoticComponent, ReactElement, ReactNode } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { ThreadMessageProps } from '../../../react/messages/types';
import { useRowMounted } from '../../../react/messages/useProgressiveRowMount';
import { siblingIdxFamily, siblingKey } from '../../../react/thread';
import { activityParentMessageIds } from '../../../core/activity';
import { useMessagesHost } from '../../../react/messages/host';
import { promotedSiblingIndex } from '../../../core/thread';
import { hasParallelLanes } from '../../../core/lanes';
import ThreadMessage from './Message';

type MultiMessageProps = Pick<ThreadMessageProps, 'currentEditId' | 'setCurrentEditId'> & {
  /** The parent whose children this level picks one of; the conversation id at the root. */
  messageId?: string | null;
  messagesTree?: TMessage[];
};

/** First-run sentinel for `parentRef`: `messageId` itself may legitimately be
 *  null/undefined at the root level, so those can't mark "not yet bound". */
const UNBOUND_PARENT: unique symbol = Symbol('multiMessageUnboundParent');

function MultiMessage({
  // messageId is used recursively here
  messageId,
  messagesTree,
  currentEditId,
  setCurrentEditId,
}: MultiMessageProps): ReactElement | null {
  const { renderActivity } = useMessagesHost();
  const store = useStore();
  const [siblingIdx, setSiblingIdx] = useAtom(siblingIdxFamily(siblingKey(messageId)));
  /** Every message at this level sits at the same depth, whichever sibling is showing. A row
   *  outside the progressive mount window renders nothing while the recursion continues, so
   *  descendants keep their atoms, effects, and streaming spine; the window only ever widens,
   *  so rows never unmount. */
  const rowMounted = useRowMounted(messagesTree?.[0]?.depth ?? 0);

  const setSiblingIdxRev = useCallback(
    (value: number) => {
      setSiblingIdx((messagesTree?.length ?? 0) - value - 1);
    },
    [messagesTree?.length, setSiblingIdx],
  );

  const siblingIdxRef = useRef(siblingIdx);
  siblingIdxRef.current = siblingIdx;
  /** Identity of this level's last committed display (`viewedId`) and its
   *  newest child (`newestId`), for the reconciliation below. */
  const displayedRef = useRef<{ newestId?: string; viewedId?: string }>({});
  const treeRef = useRef<typeof messagesTree | null>(null);
  const parentRef = useRef<string | null | undefined | typeof UNBOUND_PARENT>(UNBOUND_PARENT);

  /**
   * Sibling selection is positional (reversed index), so a change to the
   * children array would silently change WHAT this level displays. Reconcile
   * by identity instead of blanket-resetting:
   *
   * - An APPENDED newest child means a submission landed here (send,
   *   regenerate, edit-resubmit all append): follow it, the long-standing
   *   behavior. An append is a newest-id change where the prior newest still
   *   exists; when it vanished instead, the same row was RE-KEYED (streaming
   *   ids hydrate to durable ids at finalize; the legacy regenerate path
   *   mints a new UUID for `_`-suffixed ids), and following it would yank a
   *   user who paged away mid-stream.
   * - Otherwise the change is background churn (an abandoned preempt sibling
   *   restored at finalize, a refetch merge dropping an optimistic row, id
   *   hydration): keep the message the user was viewing, recomputing its
   *   reversed index from its new position. Only when it no longer exists
   *   does the selection fall back to the newest.
   *
   * Keyed on tree identity via `treeRef` (streaming mints a fresh array per
   * write); a plain `siblingIdx` change (the user paging the switcher) only
   * records the newly viewed identity.
   */
  useEffect(() => {
    const length = messagesTree?.length ?? 0;
    const prevTree = treeRef.current;
    const treeChanged = prevTree !== messagesTree;
    treeRef.current = messagesTree;
    const parentChanged = parentRef.current !== messageId;
    parentRef.current = messageId;
    if (!messagesTree || length === 0) {
      displayedRef.current = {};
      return;
    }
    const newestId = messagesTree[length - 1]?.messageId;
    const currentIdx = siblingIdxRef.current;

    if (parentChanged) {
      /** Recursive instances are deliberately unkeyed and get REUSED across
       *  parents when an ancestor's branch switches: the refs still describe
       *  the PREVIOUS parent's children, so reconciling against them would
       *  wipe this parent's saved selection. Rebind to this parent's own atom
       *  value (clamped) instead of reconciling. */
      const boundIdx = currentIdx >= length ? 0 : currentIdx;
      if (boundIdx !== currentIdx) {
        setSiblingIdx(boundIdx);
      }
      displayedRef.current = {
        newestId,
        viewedId: messagesTree[length - boundIdx - 1]?.messageId,
      };
      return;
    }

    if (!treeChanged) {
      displayedRef.current = {
        newestId,
        viewedId: messagesTree[length - currentIdx - 1]?.messageId,
      };
      return;
    }

    const previous = displayedRef.current;
    const removed =
      previous.viewedId && !messagesTree.some((row) => row.messageId === previous.viewedId)
        ? prevTree?.find((row) => row.messageId === previous.viewedId)
        : undefined;
    const restored = removed
      ? messagesTree.find((row) =>
          row.children?.some((child) => child.messageId === removed.messageId),
        )
      : undefined;
    if (restored?.children && removed) {
      const index = restored.children.findIndex((child) => child.messageId === removed.messageId);
      store.set(siblingIdxFamily(restored.messageId), restored.children.length - 1 - index);
    }
    const promoted = removed
      ? promotedSiblingIndex(
          removed.messageId,
          removed.children?.map((row) => row.messageId),
          store.get(siblingIdxFamily(removed.messageId)),
          messagesTree.map((row) => row.messageId),
          restored?.messageId,
        )
      : null;
    /** An append means the last child is a NEW member (absent from the
     *  previous array) while the prior newest survived. A changed last id
     *  alone can also be a same-membership REORDER (sibling `createdAt` ties
     *  have no sort tie-breaker) or a RE-KEY (a streaming id hydrating to its
     *  durable id at finalize); neither is a new branch to follow. */
    const appendedNewest =
      previous.newestId == null ||
      (newestId !== previous.newestId &&
        prevTree != null &&
        !prevTree.some((message) => message?.messageId === newestId) &&
        messagesTree.some((message) => message?.messageId === previous.newestId));
    let nextSiblingIdx = currentIdx;
    if (promoted != null) {
      nextSiblingIdx = promoted;
    } else if (appendedNewest) {
      nextSiblingIdx = 0;
    } else if (currentIdx > 0 && previous.viewedId != null) {
      const viewedIndex = messagesTree.findIndex(
        (message) => message?.messageId === previous.viewedId,
      );
      nextSiblingIdx = viewedIndex >= 0 ? length - viewedIndex - 1 : 0;
    } else if (currentIdx >= length) {
      nextSiblingIdx = 0;
    }

    if (nextSiblingIdx !== currentIdx) {
      setSiblingIdx(nextSiblingIdx);
    }
    displayedRef.current = {
      newestId,
      viewedId: messagesTree[length - nextSiblingIdx - 1]?.messageId,
    };
  }, [messageId, messagesTree, siblingIdx, setSiblingIdx, store]);

  if (!(messagesTree && messagesTree.length)) {
    return null;
  }

  const currentSiblingIdx = messagesTree.length - siblingIdx - 1;
  const message = messagesTree[currentSiblingIdx] as TMessage | undefined;

  if (!message) {
    return null;
  }

  /**
   * No explicit key: React uses positional reconciliation since MultiMessage
   * always renders exactly one row at this position.
   *
   * Both messageId and parentMessageId change during the SSE lifecycle
   * (client UUID → createdHandler ID → server ID), so neither can serve as a
   * stable key. Using either caused React to unmount/remount the entire subtree
   * on each SSE event, destroying memoized state and causing visible flickering.
   *
   * Without a key, React reuses the component instance and updates props in place.
   * The row wrappers and MessageRender/ContentRender are memoized with field-level
   * comparators, and sibling switches work correctly because the message prop
   * changes entirely.
   */
  const sharedProps = {
    message,
    currentEditId,
    setCurrentEditId,
    siblingIdx: currentSiblingIdx,
    siblingCount: messagesTree.length,
    setSiblingIdx: setSiblingIdxRev,
  };

  const row: ReactNode = rowMounted ? <ThreadMessage {...sharedProps} /> : null;
  const activityIds = activityParentMessageIds(
    message,
    (message.children?.length ?? 0) > 0,
    currentEditId,
  );
  const hasParallelContent = !message.isCreatedByUser && hasParallelLanes(message.content);

  /**
   * The child recursion is a sibling of the row (not rendered inside it), so a
   * row that bails via its memo comparator never severs the walk that delivers
   * streaming updates to descendants: `buildTree` mints fresh `children` arrays
   * on every streaming write, which re-renders exactly this spine while settled
   * rows skip their subtrees.
   */
  return (
    <>
      {row}
      {rowMounted && activityIds.length > 0 ? (
        <div className="w-full border-0 bg-transparent">
          {renderActivity({
            conversationId: message.conversationId ?? '',
            parentMessageIds: activityIds,
            hasParallelContent,
          })}
        </div>
      ) : null}
      <MemoizedMultiMessage
        messageId={message.messageId}
        messagesTree={message.children ?? []}
        currentEditId={currentEditId}
        setCurrentEditId={setCurrentEditId}
      />
    </>
  );
}

const MemoizedMultiMessage: NamedExoticComponent<MultiMessageProps> = memo(MultiMessage);

export default MemoizedMultiMessage;
