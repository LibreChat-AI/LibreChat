import { useContext, useEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import type { TFile, TMessage } from 'librechat-data-provider';
import type { ThreadIndex, ThreadRow } from '../../core/thread';
import {
  ROOT_KEY,
  buildThreadIndex,
  changedParentKeys,
  reconcileSiblingIdx,
  promotedSiblingIndex,
  resolveThreadRows,
} from '../../core/thread';
import { siblingIdxFamily, siblingKey, useSiblingIndexes } from '../thread';
import { PlaygroundEditingContext } from './host';

const EMPTY_KEYS: string[] = [];

/**
 * The visible thread as a flat list of rows, derived from the messages cache
 * plus the sibling selection of the branch points only. A streaming delta
 * changes one message object, so every other row is reused by reference and
 * the memoized row components bail without a field diff.
 *
 * Selection reconciliation (follow an appended sibling, keep the viewed one
 * through churn) runs once per index change over the parents whose children
 * list actually changed, instead of once per rendered level.
 */
export default function useThreadRows(
  messages: TMessage[] | null | undefined,
  rootKey: string | null | undefined,
  fileMap?: Record<string, TFile>,
): ThreadRow[] | null {
  const jotaiStore = useStore();
  /** An open playground draft keeps the branch it sits on while siblings are appended. */
  const holding = useRef(false);
  holding.current = useContext(PlaygroundEditingContext);
  const rootSiblingKey = siblingKey(rootKey);
  const index = useMemo(
    () => (messages ? buildThreadIndex(messages, fileMap) : null),
    [messages, fileMap],
  );
  const branchKeys = useMemo(
    () =>
      index
        ? index.branchParentKeys.map((key) => (key === ROOT_KEY ? rootSiblingKey : key))
        : EMPTY_KEYS,
    [index, rootSiblingKey],
  );
  const siblingIndexes = useSiblingIndexes(branchKeys);

  const previousRowsRef = useRef<{ rootKey: string; rows: ThreadRow[] } | null>(null);
  const rows = useMemo(() => {
    if (!index) {
      previousRowsRef.current = null;
      return null;
    }
    const previous = previousRowsRef.current;
    const next = resolveThreadRows(
      index,
      rootSiblingKey,
      (key) => siblingIndexes[key] ?? 0,
      previous?.rootKey === rootSiblingKey ? previous.rows : null,
    );
    previousRowsRef.current = { rootKey: rootSiblingKey, rows: next };
    return next;
  }, [index, rootSiblingKey, siblingIndexes]);

  const previousIndexRef = useRef<{ rootKey: string; index: ThreadIndex } | null>(null);
  useEffect(() => {
    if (!index) {
      previousIndexRef.current = null;
      return;
    }
    const previous = previousIndexRef.current;
    previousIndexRef.current = { rootKey: rootSiblingKey, index };
    const previousIndex = previous && previous.rootKey === rootSiblingKey ? previous.index : null;
    for (const key of changedParentKeys(previousIndex, index)) {
      const atom = siblingIdxFamily(key === ROOT_KEY ? rootSiblingKey : key);
      const prior = previousIndex?.children.get(key);
      const viewed = prior?.[prior.length - jotaiStore.get(atom) - 1];
      const restoredParent = viewed && index.messages.get(viewed)?.parentMessageId;
      if (viewed && restoredParent && index.children.get(key)?.includes(restoredParent)) {
        const siblings = index.children.get(restoredParent);
        const childIndex = siblings?.indexOf(viewed) ?? -1;
        if (siblings && childIndex >= 0) {
          jotaiStore.set(siblingIdxFamily(restoredParent), siblings.length - childIndex - 1);
        }
      }
      const promoted = viewed
        ? promotedSiblingIndex(
            viewed,
            previousIndex?.children.get(viewed),
            jotaiStore.get(siblingIdxFamily(viewed)),
            index.children.get(key) ?? [],
            restoredParent,
          )
        : null;
      const next = index.children.get(key) ?? [];
      const held =
        holding.current && viewed && next.includes(viewed)
          ? next.length - next.indexOf(viewed) - 1
          : null;
      const nextIdx =
        held ??
        promoted ??
        reconcileSiblingIdx(previousIndex?.children.get(key), next, jotaiStore.get(atom));
      if (nextIdx != null && nextIdx !== jotaiStore.get(atom)) {
        jotaiStore.set(atom, nextIdx);
      }
    }
  }, [index, rootSiblingKey, jotaiStore]);

  return rows;
}
