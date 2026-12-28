import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { getDefaultStore, useAtomValue } from 'jotai';
import { useQueryClient } from '@tanstack/react-query';
import { getGenerationProtocolVersion } from '@librechat/chat';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { queuedMessagesByConvoId, useSteerConvert } from '@librechat/chat/react';
import type { StreamStatusResponse } from '@librechat/chat';
import { fetchStreamStatus, streamStatusQueryKey } from '~/data-provider/SSE/queries';
import { fetchConversationMessages } from '~/data-provider/Messages/queries';
import { navigationGenerationAtom } from '~/store/navigation';
import { isNotFoundError } from '~/utils';

const VERIFY_DELAY_MS = 1_000;

function hasRecoverableRun(status: StreamStatusResponse): boolean {
  return (
    status.active !== false ||
    status.status === 'running' ||
    status.status === 'requires_action' ||
    status.pendingAction != null ||
    status.resumeState?.pendingAction != null ||
    (status.unrecoveredSteers?.length ?? 0) > 0 ||
    (status.resumeState?.pendingSteers?.length ?? 0) > 0
  );
}

/** Observe the existing history request without becoming an observer that changes its
 * prefetch or retry policy. Check a settled 404 before treating a selected route as missing. */
export default function useMissingHistory(conversationId: string, enabled: boolean) {
  const client = useQueryClient();
  const messagesKey = useMemo(() => [QueryKeys.messages, conversationId], [conversationId]);
  const statusKey = useMemo(() => streamStatusQueryKey(conversationId), [conversationId]);
  const readError = useCallback(() => {
    if (!enabled) return null;
    const state = client.getQueryState(messagesKey);
    return state?.status === 'error' && state.fetchStatus === 'idle' && state.data == null
      ? state.error
      : null;
  }, [client, enabled, messagesKey]);
  const subscribe = useCallback(
    (listener: () => void) =>
      client.getQueryCache().subscribe(({ query }) => {
        if (query.queryKey[0] === QueryKeys.messages && query.queryKey[1] === conversationId) {
          listener();
        }
      }),
    [client, conversationId],
  );
  const error = useSyncExternalStore(subscribe, readError, readError);
  const [verified, setVerified] = useState<{ id: string; error: unknown }>();
  const [retryingId, setRetryingId] = useState<string>();
  /** The navigation that opened this chat. A newer one means the reader has picked another chat,
   *  whose record may still be loading while the route names this one. */
  const arrival = useRef(0);
  useEffect(() => {
    arrival.current = getDefaultStore().get(navigationGenerationAtom);
  }, [conversationId]);
  const queueSteers = useSteerConvert();
  /** Words waiting to be sent here: the pane shows them, and must not move off without them. */
  const holdsQueue =
    useAtomValue(queuedMessagesByConvoId(conversationId)).length > 0 && isNotFoundError(error);

  useEffect(() => {
    if (!isNotFoundError(error)) return;
    const controller = new AbortController();
    const isCurrent = () => !controller.signal.aborted && readError() === error;

    /** The server hands the leftover steers of an older run out once, so this read queues them
     *  itself, even when the reader has left before it answers. */
    async function readStatus() {
      const status = await fetchStreamStatus(conversationId);
      queueSteers(conversationId, status.unrecoveredSteers ?? [], {
        generationProtocolVersion: getGenerationProtocolVersion(status),
      });
      return status;
    }

    async function verify() {
      try {
        const messages = await fetchConversationMessages(conversationId);
        if (isCurrent()) client.setQueryData(messagesKey, messages);
        return;
      } catch (failure) {
        if (!isCurrent() || !isNotFoundError(failure)) return;
      }

      try {
        const [record, status] = await Promise.all([
          dataService.getConversationIfFound(conversationId, controller.signal),
          readStatus(),
        ]);
        if (!isCurrent()) return;
        const latest = client.setQueryData<StreamStatusResponse>(statusKey, (current) =>
          (current?.askedAt ?? 0) > (status.askedAt ?? 0) ? current : status,
        );
        if (record === null && !hasRecoverableRun(status) && latest && !hasRecoverableRun(latest)) {
          setVerified({ id: conversationId, error });
        }
      } catch {
        // A failed check leaves the route and cache intact, with manual retry available.
      }
    }

    const timer = setTimeout(() => void verify(), VERIFY_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [client, conversationId, error, messagesKey, queueSteers, readError, statusKey]);

  const isConfirmedMissing = () => {
    const latest = client.getQueryData<StreamStatusResponse>(statusKey);
    return (
      error != null &&
      !holdsQueue &&
      getDefaultStore().get(navigationGenerationAtom) === arrival.current &&
      readError() === error &&
      verified?.id === conversationId &&
      verified.error === error &&
      (!latest || !hasRecoverableRun(latest))
    );
  };

  const retry = () => {
    arrival.current = getDefaultStore().get(navigationGenerationAtom);
    setRetryingId(conversationId);
    setVerified(undefined);
    void client.refetchQueries({ queryKey: messagesKey, exact: true }).finally(() => {
      setRetryingId((current) => (current === conversationId ? undefined : current));
    });
  };

  return {
    confirmedMissing: isConfirmedMissing(),
    isConfirmedMissing,
    failed: error != null && !holdsQueue,
    retrying: retryingId === conversationId,
    retry,
  };
}
