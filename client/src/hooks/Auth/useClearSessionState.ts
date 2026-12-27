import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useResetRecoilState, useSetRecoilState } from 'recoil';
import { QueryKeys, MutationKeys, request, setTokenHeader } from 'librechat-data-provider';
import type { Query, QueryClient } from '@tanstack/react-query';
import {
  clearTTSCache,
  setTTSCacheOwner,
  clearComposerDraftStorage,
  clearRetainedFileDeletions,
  isLocalStorageOwnedByAnotherUser,
  unstoredDrafts,
} from '~/utils';
import {
  endPullRequestSession,
  setPullRequestSessionOwner,
} from '~/data-provider/PullRequest/queries';
import { clearTitleGenerationState } from '~/data-provider/SSE/queries';
import { clearDraftApprovals } from '~/utils/draftApproval';
import useClearStates from '~/hooks/Config/useClearStates';
import store from '~/store';

const PUBLIC_SHARE_QUERY_KEYS = new Set<unknown>([
  QueryKeys.sharedStartupConfig,
  QueryKeys.sharedMessages,
]);

const isSessionScopedQuery = (query: Query): boolean =>
  !PUBLIC_SHARE_QUERY_KEYS.has(query.queryKey[0]);

/** These change the session themselves and write nothing into the cache. */
const SESSION_MUTATION_KEYS = new Set<unknown>([
  MutationKeys.loginUser,
  MutationKeys.logoutUser,
  MutationKeys.refreshToken,
  MutationKeys.deleteUser,
]);

/** Clients holding a write that was still in flight when its account's session ended. */
const outlived = new WeakSet<QueryClient>();

/**
 * Such a write runs its callbacks whenever it answers, into the one cache the page has, and
 * nothing tells its writes from the next person's. The next sign-in therefore loads a fresh
 * page, which drops the request and its callbacks before anyone else has anything on screen.
 */
export const hasOutlivedWrites = (queryClient: QueryClient): boolean => outlived.has(queryClient);

function markOutlivedWrites(queryClient: QueryClient): void {
  const pending = queryClient
    .getMutationCache()
    .getAll()
    .some(
      ({ state, options }) =>
        state.status === 'loading' && !SESSION_MUTATION_KEYS.has(options.mutationKey?.[0]),
    );
  if (pending) {
    outlived.add(queryClient);
  }
}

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
      const sessionUserId = request.getAuthSessionIdentity?.()?.userId;

      request.advanceAuthGeneration();
      request.clearAuthSessionIdentity({ retainOwner: true });
      setTokenHeader(undefined);
      setQueriesEnabled(keepQueriesEnabled);
      resetDefaultPreset();
      clearRetainedFileDeletions();
      /* Words held in memory are this tab's session's, even when storage is another account's. */
      unstoredDrafts.clear();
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
      clearDraftApprovals(queryClient);
      const queryFilter = keepQueriesEnabled ? { predicate: isSessionScopedQuery } : undefined;
      void queryClient.cancelQueries(queryFilter);
      queryClient.removeQueries(queryFilter);
      if (sessionUserId) {
        markOutlivedWrites(queryClient);
      }
      void clearStates(false, { preserveStorage, preserveAccountSettings });
    },
    [clearStates, queryClient, resetDefaultPreset, setQueriesEnabled],
  );
}
