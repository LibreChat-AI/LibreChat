import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useResetRecoilState, useSetRecoilState } from 'recoil';
import { request, setTokenHeader } from 'librechat-data-provider';
import {
  clearTTSCache,
  setTTSCacheOwner,
  clearComposerDraftStorage,
  clearRetainedFileDeletions,
} from '~/utils';
import {
  endPullRequestSession,
  setPullRequestSessionOwner,
} from '~/data-provider/PullRequest/queries';
import { clearTitleGenerationState } from '~/data-provider/SSE/queries';
import useClearStates from '~/hooks/Config/useClearStates';
import store from '~/store';

export type ClearSessionOptions = {
  /** Keeps shared browser storage when another account already claimed it in another tab. */
  preserveStorage?: boolean;
  /** Switches owner-keyed caches when completing a direct sign-in for a known account. */
  nextUserId?: string;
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
      const preserveStorage = options?.preserveStorage === true;
      const nextUserId = options?.nextUserId;

      request.advanceAuthGeneration();
      request.clearAuthSessionIdentity();
      setTokenHeader(undefined);
      setQueriesEnabled(false);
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
      void queryClient.cancelQueries();
      queryClient.removeQueries();
      void clearStates(false, { preserveStorage });
    },
    [clearStates, queryClient, resetDefaultPreset, setQueriesEnabled],
  );
}
