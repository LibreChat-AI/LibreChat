import { createContext, useCallback, useContext, useMemo } from 'react';
import { atom } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import { QueryKeys } from 'librechat-data-provider';
import { sideChatRequestAtom } from '@librechat/chat/react';
import type { TMessage } from 'librechat-data-provider';
import type { Work } from './work';
import { branchReplies, readWork } from './work';

export const REVIEW_ID = 'changes-panel';
type Shown = { id: string; path?: string; opener?: HTMLButtonElement };
const shownReviewAtom = atom<Shown | null>(null);

/** Opening it is the reader's newest choice, so a side chat still being fetched is withdrawn. */
export const reviewAtom = atom(
  (get) => get(shownReviewAtom),
  (_get, set, next: Shown | null) => {
    if (next) set(sideChatRequestAtom, null);
    set(shownReviewAtom, next);
  },
);
/** Whether it lies over what the side panel held before. */
export const reviewOpenAtom = atom((get) => get(shownReviewAtom) !== null);
type Branch = { id: string; work: Work };
export const BranchContext = createContext<Branch | null>(null);

export function useWork(id: string) {
  const branch = useContext(BranchContext);
  return branch?.id === id ? branch.work : null;
}

/** One observer for the header, rail and review. Reading a branch never requests history. */
export function useBranch(id: string, tail: string | undefined) {
  const select = useCallback(
    (messages: TMessage[]) => {
      if (!tail || !id) return null;
      const replies = branchReplies(messages, tail).filter(
        (message) => message.conversationId === id,
      );
      const work = readWork(replies);
      return work.files.length || work.commands.length || work.asked || work.helpers || work.current
        ? work
        : null;
    },
    [id, tail],
  );
  const { data } = useQuery<TMessage[], unknown, Work | null>({
    queryKey: [QueryKeys.messages, id],
    enabled: false,
    select,
  });
  return useMemo(() => (data ? { id, work: data } : null), [id, data]);
}
