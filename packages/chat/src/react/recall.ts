import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import type { TFile, TMessage } from 'librechat-data-provider';
import type { ThreadIndex } from '../core/thread';
import { siblingIdxFamily, siblingKey, useSiblingIndexes } from './thread';
import { ROOT_KEY, buildThreadIndex } from '../core/thread';
import { hasConcreteConversationId } from '../core';

/** The child on display per parent id, for the parents that do not show their newest child.
 *  First messages have no parent and are kept under an empty id. */
export type ViewedBranches = Record<string, string>;

/** Where the host keeps a conversation's viewed branches between visits. */
export type BranchMemory = {
  read: (conversationId: string) => ViewedBranches;
  /** An empty record means every parent shows its newest child, so nothing is worth keeping. */
  write: (conversationId: string, branches: ViewedBranches) => void;
};

const NO_KEYS: string[] = [];

const selectionAtom = (id: string, parent: string) =>
  siblingIdxFamily(parent === ROOT_KEY ? siblingKey(id) : parent);

/** Where each remembered child now stands, or `null` for one that no longer exists. */
function viewedPositions(id: string, index: ThreadIndex, memory: BranchMemory) {
  return Object.entries(memory.read(id)).map(([parent, child]) => {
    const siblings = index.children.get(parent) ?? [];
    const at = siblings.indexOf(child);
    return { atom: selectionAtom(id, parent), position: at < 0 ? null : siblings.length - at - 1 };
  });
}

/**
 * Opens a conversation on the branches it was last left on, and keeps `memory` up to date with
 * the ones on display. Branches are remembered by message id: the selection itself is a position
 * counted from the newest child, which another reply or a deletion would point elsewhere.
 *
 * Only a parent showing an older child is remembered, so a conversation left on its newest
 * replies still opens on whatever is newest by then.
 *
 * A chat opened from the cache is drawn first and refreshed after. A reply that refresh brings is
 * not one the reader asked for, so it does not take them off the branch they came back to.
 */
export function useBranchRecall({
  conversationId,
  messages,
  fileMap,
  isFetching,
  isSubmitting,
  memory,
}: {
  conversationId?: string;
  messages: TMessage[] | null;
  /** The map the rows are drawn with, so both share one index of the messages. */
  fileMap?: Record<string, TFile>;
  isFetching: boolean;
  isSubmitting: boolean;
  memory: BranchMemory;
}): void {
  const store = useStore();
  const id = conversationId && hasConcreteConversationId(conversationId) ? conversationId : null;
  const index = useMemo(
    () => (id != null && messages?.length ? buildThreadIndex(messages, fileMap) : null),
    [id, messages, fileMap],
  );
  const keys = useMemo(
    () =>
      index?.branchParentKeys.map((key) => (key === ROOT_KEY ? siblingKey(id) : key)) ?? NO_KEYS,
    [index, id],
  );
  const selections = useSiblingIndexes(keys);
  const latest = useRef(index);
  latest.current = index;
  const recalled = useRef<string | null>(null);
  /** From opening the chat until its first refresh has landed or the reader sends something. */
  const opening = useRef(false);
  const previous = useRef({ index, isFetching });

  /** Before paint, on the first commit that has the messages: the newest branch never shows. */
  useLayoutEffect(() => {
    if (id == null) {
      /** A new chat keeps this mounted: coming back from it opens the conversation again. */
      recalled.current = null;
      return;
    }
    if (index == null || recalled.current === id) {
      return;
    }
    recalled.current = id;
    opening.current = true;
    previous.current = { index, isFetching: false };
    for (const { atom, position } of viewedPositions(id, index, memory)) {
      /** A child deleted since then resets the level: the position left over from an earlier visit
       *  would show whichever message moved into it. */
      store.set(atom, position ?? 0);
    }
  }, [id, index, memory, store]);

  /** The renderer below has already moved to the added reply by now, so this puts the reader back.
   *  A remembered child that is gone is left to the renderer, which knows what took its place. */
  useEffect(() => {
    const before = previous.current;
    previous.current = { index, isFetching };
    if (!opening.current || id == null || index == null) {
      return;
    }
    if (isSubmitting) {
      opening.current = false;
      return;
    }
    if (!before.isFetching) {
      return;
    }
    opening.current = isFetching;
    if (before.index === index) {
      return;
    }
    for (const { atom, position } of viewedPositions(id, index, memory)) {
      if (position != null) {
        store.set(atom, position);
      }
    }
  }, [id, index, isFetching, isSubmitting, memory, store]);

  /** The renderer below settles a changed selection in its own effect, which runs first, so the
   *  store is read here instead of `selections`. */
  useEffect(() => {
    const current = latest.current;
    if (id == null || current == null || recalled.current !== id) {
      return;
    }
    const branches: ViewedBranches = {};
    /** Until the refresh lands, a child missing here may only be missing from the cache. */
    for (const [parent, child] of opening.current ? Object.entries(memory.read(id)) : []) {
      if (!current.children.get(parent)?.includes(child)) {
        branches[parent] = child;
      }
    }
    for (const parent of current.branchParentKeys) {
      const siblings = current.children.get(parent) ?? [];
      const reversed = store.get(selectionAtom(id, parent));
      const child = siblings[siblings.length - reversed - 1];
      if (reversed > 0 && child) {
        branches[parent] = child;
      }
    }
    memory.write(id, branches);
  }, [id, selections, memory, store]);
}
