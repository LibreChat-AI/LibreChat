import { useEffect } from 'react';
import { useStore } from 'jotai';
import { QueryKeys } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { anySubmittingAtom } from '@librechat/chat/react';

const INPUTS = ['pointermove', 'pointerdown', 'keydown'] as const;
const LISTEN = { capture: true, passive: true } as const;

/**
 * Asks for the running jobs when the person moves the pointer or types and the last answer is
 * older than `intervalMs`, so that a run started elsewhere shows while they use the page. It has
 * no timer: a page nobody touches asks for nothing. While a tab writes an answer or knows of a
 * run, the jobs are read more often than this anyway.
 */
export default function useNoticeRuns(intervalMs: number): void {
  const queryClient = useQueryClient();
  const store = useStore();
  useEffect(() => {
    /** Pointer moves come by the hundred each second, so all but one per interval end here. */
    let nextAt = 0;
    const look = () => {
      const now = Date.now();
      if (now < nextAt || document.visibilityState === 'hidden' || store.get(anySubmittingAtom)) {
        return;
      }
      const state = queryClient.getQueryState([QueryKeys.activeJobs]);
      /** Not read yet: the page's first request is on its way. */
      if (state == null) {
        return;
      }
      const lastAt = Math.max(state.dataUpdatedAt, state.errorUpdatedAt);
      if (now < lastAt + intervalMs) {
        nextAt = lastAt + intervalMs;
        return;
      }
      nextAt = now + intervalMs;
      void queryClient.refetchQueries([QueryKeys.activeJobs], undefined, { cancelRefetch: false });
    };
    INPUTS.forEach((input) => window.addEventListener(input, look, LISTEN));
    return () => INPUTS.forEach((input) => window.removeEventListener(input, look, LISTEN));
  }, [intervalMs, queryClient, store]);
}
