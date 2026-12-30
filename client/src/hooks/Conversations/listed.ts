import { useCallback, useRef, useSyncExternalStore } from 'react';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import type { TConversation } from 'librechat-data-provider';
import { findConvoInAllQueries } from '~/utils';

const LISTS = new Set<unknown>([QueryKeys.allConversations, QueryKeys.pinnedConversations]);

const none: TConversation[] = [];

/**
 * The rows that the lists loaded so far hold for these chats, pinned ones and those of projects
 * included. It makes no request: a chat that no list holds is left out until one does.
 */
export default function useListedConversations(ids: readonly string[]): TConversation[] {
  const queryClient = useQueryClient();
  const last = useRef(none);

  const subscribe = useCallback(
    (notify: () => void) =>
      queryClient.getQueryCache().subscribe(({ type, query }) => {
        if ((type === 'updated' || type === 'removed') && LISTS.has(query.queryKey[0])) {
          notify();
        }
      }),
    [queryClient],
  );
  const read = useCallback(() => {
    const rows = ids.flatMap((id) => findConvoInAllQueries(queryClient, id) ?? []);
    const { current } = last;
    if (rows.length !== current.length || rows.some((row, index) => row !== current[index])) {
      last.current = rows;
    }
    return last.current;
  }, [ids, queryClient]);

  return useSyncExternalStore(subscribe, read);
}
