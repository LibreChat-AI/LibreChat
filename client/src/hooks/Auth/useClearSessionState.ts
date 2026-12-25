import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useResetRecoilState, useSetRecoilState } from 'recoil';
import { QueryKeys, request, setTokenHeader } from 'librechat-data-provider';
import type { Query } from '@tanstack/react-query';
import {
  clearTTSCache,
  setTTSCacheOwner,
  clearComposerDraftStorage,
  clearRetainedFileDeletions,
  isLocalStorageOwnedByAnotherUser,
} from '~/utils';
import {
  endPullRequestSession,
  setPullRequestSessionOwner,
} from '~/data-provider/PullRequest/queries';
import { clearTitleGenerationState } from '~/data-provider/SSE/queries';
import useClearStates from '~/hooks/Config/useClearStates';
import store from '~/store';

const PUBLIC_SHARE_QUERY_KEYS = new Set<unknown>([
  QueryKeys.sharedStartupConfig,
  QueryKeys.sharedMessages,
]);

const isSessionScopedQuery = (query: Query): boolean =>
  !PUBLIC_SHARE_QUERY_KEYS.has(query.queryKey[0]);

export type ClearSessionOptions = {
  /** Keeps shared browser storage when another account already claimed it in another tab. */
  preserveStorage?: boolean;
  /** Keeps saved account-level choices on signed-out loads or same-account re-auth while still clearing drafts. */
  preserveAccountSettings?: boolean;
  /** Switches owner-keyed caches when completing a direct sign-in for a known account. */
  nextUserId?: string;
  /** Keeps public configuration and share queries enabled when settling anonymously on an optional-auth route. */
  keepQueriesEnabled?: boolean;
};

/**
 * Single client-side session reset used across every sign-out (success or failure), session end,
 * account switch, and pre-sign-in transition so queries, stored state, drafts, queued messages,
 * uploads, and running streams are always cleared together.
 */
export function useClearSessionState() {
  const queryClient = useQueryClient();
  const clearStates = useClearStates();
  const resetDefaultPreset = useResetRecoilState(store.defaultPreset);
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);

  return useCallback(
    (options?: ClearSessionOptions) => {
      const currentTabUserId =
        request.getAuthStorageOwnerUserId?.() ?? request.getAuthSessionIdentity?.()?.userId;
      const preserveStorage =
        options?.preserveStorage ?? isLocalStorageOwnedByAnotherUser(currentTabUserId);
      const preserveAccountSettings = options?.preserveAccountSettings === true;
      const nextUserId = options?.nextUserId;
      const keepQueriesEnabled = options?.keepQueriesEnabled === true;

      request.advanceAuthGeneration();
      request.clearAuthSessionIdentity({ retainOwner: true });
      setTokenHeader(undefined);
      setQueriesEnabled(keepQueriesEnabled);
      resetDefaultPreset();
      clearRetainedFileDeletions();
      if (!preserveStorage) {
        clearComposerDraftStorage();
      }
      if (nextUserId) {
        setTTSCacheOwner(nextUserId);
        setPullRequestSessionOwner(nextUserId);
      } else {
        endPullRequestSession();
        void clearTTSCache();
      }
      clearTitleGenerationState();
      const queryFilter = keepQueriesEnabled ? { predicate: isSessionScopedQuery } : undefined;
      void queryClient.cancelQueries(queryFilter);
      queryClient.removeQueries(queryFilter);
      void clearStates(false, { preserveStorage, preserveAccountSettings });
    },
    [clearStates, queryClient, resetDefaultPreset, setQueriesEnabled],
  );
}
