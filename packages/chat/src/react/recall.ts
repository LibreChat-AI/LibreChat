import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import type { TFile, TMessage } from 'librechat-data-provider';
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

/**
 * Opens a conversation on the branches it was last left on, and keeps `memory` up to date with
 * the ones on display. Branches are remembered by message id: the selection itself is a position
 * counted from the newest child, which another reply or a deletion would point elsewhere.
 *
 * Only a parent showing an older child is remembered, so a conversation left on its newest
 * replies still opens on whatever is newest by then.
 */
export function useBranchRecall({
  conversationId,
  messages,
  fileMap,
  memory,
}: {
  conversationId?: string;
  messages: TMessage[] | null;
  /** The map the rows are drawn with, so both share one index of the messages. */
  fileMap?: Record<string, TFile>;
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

  /** Before paint, on the first commit that has the messages: the newest branch never shows. */
  useLayoutEffect(() => {
    if (id == null || index == null || recalled.current === id) {
      return;
    }
    recalled.current = id;
    for (const [parent, child] of Object.entries(memory.read(id))) {
      const siblings = index.children.get(parent) ?? [];
      const at = siblings.indexOf(child);
      /** A child deleted since then resets the level: the position left over from an earlier visit
       *  would show whichever message moved into it. */
      store.set(
        siblingIdxFamily(parent === ROOT_KEY ? siblingKey(id) : parent),
        at < 0 ? 0 : siblings.length - at - 1,
      );
    }
  }, [id, index, memory, store]);

  /** The renderer below settles a changed selection in its own effect, which runs first, so the
   *  store is read here instead of `selections`. */
  useEffect(() => {
    const current = latest.current;
    if (id == null || current == null || recalled.current !== id) {
      return;
    }
    const branches: ViewedBranches = {};
    for (const parent of current.branchParentKeys) {
      const siblings = current.children.get(parent) ?? [];
      const reversed = store.get(siblingIdxFamily(parent === ROOT_KEY ? siblingKey(id) : parent));
      const child = siblings[siblings.length - reversed - 1];
      if (reversed > 0 && child) {
        branches[parent] = child;
      }
    }
    memory.write(id, branches);
  }, [id, selections, memory, store]);
}
