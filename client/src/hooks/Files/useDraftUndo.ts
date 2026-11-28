import { useLayoutEffect, useRef } from 'react';
import { useStore } from 'jotai';
import { useMatch } from 'react-router-dom';
import { filesFamily, isSubmittingFamily, submissionStartFamily } from '@librechat/chat/react';
import type { TFile } from 'librechat-data-provider';
import { getComposerDraftId, watchDraftDiscard } from '~/utils/drafts';
import useSetFilesToDelete from './useSetFilesToDelete';

export type RestoreAttachments = (restored: string[]) => void;
export type CaptureAttachments = (
  files: Pick<TFile, 'file_id' | 'temp_file_id'>[],
) => RestoreAttachments;

/** Capture only the chips present in this pane before the request. The toast
 * may restore them after the server acknowledges Undo on the same draft. */
export default function useDraftUndo(): CaptureAttachments {
  const store = useStore();
  const match = useMatch('/c/:conversationId?');
  const conversationId = match?.params.conversationId;
  const lifetime = useRef(0);
  const persist = useSetFilesToDelete();
  useLayoutEffect(() => {
    const invalidate = () => {
      lifetime.current++;
    };
    const draftId = () => getComposerDraftId(0, conversationId, store.get(isSubmittingFamily(0)));
    const unwatch = [
      store.sub(submissionStartFamily(0), invalidate),
      store.sub(isSubmittingFamily(0), invalidate),
      watchDraftDiscard((id) => {
        if (id === draftId()) invalidate();
      }),
    ];
    return () => {
      invalidate();
      unwatch.forEach((unsubscribe) => unsubscribe());
    };
  }, [conversationId, store]);
  return (files) => {
    const generation = lifetime.current;
    const pane = filesFamily(0);
    const staged = store.get(pane);
    const snapshot = files.flatMap(({ file_id, temp_file_id }) =>
      [...new Set([file_id, temp_file_id])].flatMap((key) => {
        const entry = key && staged.get(key);
        return key && entry ? [{ id: file_id, key, entry }] : [];
      }),
    );
    return (restored) => {
      if (!match || generation !== lifetime.current || !snapshot.length) return;
      const ids = new Set(restored);
      const current = store.get(pane);
      const next = new Map(current);
      for (const { id, key, entry } of snapshot) {
        if (ids.has(id) && !next.has(id) && !next.has(key)) next.set(key, entry);
      }
      if (next.size === current.size) return;
      store.set(pane, next);
      persist(Object.fromEntries(next));
    };
  };
}
