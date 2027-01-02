import { createPayload, removeNullishValues } from 'librechat-data-provider';
import type { TPayload, TSubmission } from 'librechat-data-provider';
import type { StartGenerationResult } from './start';
import type { ResumableHost } from './host';
import type { ResumableRun } from './run';
import {
  getRecoverySteerId,
  getRetryAfterDelay,
  waitForRetryDelay,
  isRunNotTakenError,
  isServerNotReadyError,
  isResumedStartResponse,
  isSettledStartResponse,
  toStartGenerationError,
  isRetryableNetworkError,
  isReplacedStartResponse,
  getStartGenerationStreamId,
  getStartGenerationCreatedAt,
  isUnnegotiatedV2StartControl,
  START_GENERATION_NETWORK_RETRIES,
  getStartGenerationConversationId,
  getPredecessorMismatchStartResponse,
  START_GENERATION_READINESS_TIMEOUT_MS,
} from './start';
import { GENERATION_PROTOCOL_VERSION, getGenerationProtocolVersion } from '../protocol';
import { restoreRefusedStart, restoreReleasedSource } from './steers';
import { isInitialNewConversation } from './messages';

/**
 * Starts a generation (the POST that returns the stream to attach to) through the host
 * transport, which owns auth refresh. Retries transient network failures and startup
 * readiness responses; readiness retries honor Retry-After until `signal` aborts or the
 * readiness window expires. Resolves to null when the start failed (its error card written)
 * or was abandoned.
 */
export async function startGeneration(
  run: ResumableRun,
  host: ResumableHost,
  currentSubmission: TSubmission,
  signal?: AbortSignal,
  transportSignal: AbortSignal | undefined = signal,
): Promise<StartGenerationResult | null> {
  const draft = isDraftSubmission(currentSubmission)
    ? host.trackDraft?.(currentSubmission)
    : undefined;
  const trackQueued =
    currentSubmission.queuedMessageOrigin != null && getRecoverySteerId(currentSubmission) == null;
  const queued = { active: trackQueued, restored: false };
  // Reloading or leaving the page while a queued start POST is in flight aborts the fetch
  // without proving whether the server took it: park the row for manual send before unload.
  const unsubscribePageHide = trackQueued
    ? host.visibility.onPageHide?.(() => {
        if (!queued.active) return;
        queued.active = false;
        queued.restored = true;
        host.steers.restoreQueued(currentSubmission, undefined, undefined, {
          needsExplicitSend: true,
        });
        if (!signal?.aborted) {
          host.events.showStartFailure(
            currentSubmission,
            undefined,
            undefined,
            Object.assign(new Error('Page hidden'), { code: 'ERR_NETWORK' }),
          );
          host.pane.setShowStopButton(false);
          host.pane.setIsSubmitting(false);
          host.pane.setSubmission(null);
        }
      })
    : undefined;
  try {
    return await requestGeneration(
      run,
      host,
      currentSubmission,
      signal,
      transportSignal,
      draft?.current,
      queued,
    );
  } finally {
    queued.active = false;
    unsubscribePageHide?.();
    draft?.release();
    /** A pane that left took its queued rows along. A reply that named no chat hands them back. */
    if (signal?.aborted) {
      host.queue.settleFirstQueue?.(currentSubmission, null);
    }
  }
}

/** Only a direct composer send consumed the draft. */
export function isDraftSubmission(submission: TSubmission): boolean {
  return (
    submission.compact !== true &&
    submission.isRegenerate !== true &&
    submission.isContinued !== true &&
    submission.editOf == null &&
    submission.userMessage.imageEdit == null &&
    submission.queuedMessageOrigin == null
  );
}

async function requestGeneration(
  run: ResumableRun,
  host: ResumableHost,
  currentSubmission: TSubmission,
  signal: AbortSignal | undefined,
  transportSignal: AbortSignal | undefined,
  recover: (() => boolean) | undefined,
  queued: { active: boolean; restored: boolean },
): Promise<StartGenerationResult | null> {
  const payloadData = createPayload(currentSubmission);
  let { payload } = payloadData;
  payload = removeNullishValues(payload) as TPayload;

  host.events.clearStepMaps();

  const url = payloadData.server;

  let lastError: unknown = null;
  let requestAttempts = 0;
  let networkAttempts = 0;
  let mayHaveReachedServer = false;
  const restoreInterruptedQueued = (error: unknown) => {
    if (!queued.active) return;
    queued.active = false;
    queued.restored = true;
    const predecessorMismatch = getPredecessorMismatchStartResponse(error);
    const startError = toStartGenerationError(error);
    if (predecessorMismatch != null) {
      host.steers.restoreQueued(currentSubmission, predecessorMismatch.generationCreatedAt);
    } else {
      restoreRefusedStart(host.steers, currentSubmission, startError, {
        uncertain: mayHaveReachedServer,
      });
    }
    host.events.showStartFailure(
      currentSubmission,
      startError?.response?.data,
      undefined,
      startError,
      {
        interrupted: true,
        hadNetworkRetry: mayHaveReachedServer,
      },
    );
  };
  const interrupted = (error: unknown) => {
    if (!recover?.()) return;
    const startError = toStartGenerationError(error);
    host.events.showStartFailure(
      currentSubmission,
      startError?.response?.data,
      undefined,
      startError,
      {
        interrupted: true,
        hadNetworkRetry: mayHaveReachedServer,
      },
    );
  };
  // Both probing the local server and waiting for a retry can outlive the page.
  // Only return a draft while no POST could have reached the server.
  const offline = async (wait: (signal: AbortSignal) => Promise<boolean>) => {
    const controller = new AbortController();
    const leave = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      if (!mayHaveReachedServer) {
        interrupted(Object.assign(new Error('Offline'), { code: 'ERR_INTERNET_DISCONNECTED' }));
      }
    };
    const unsubscribe = host.visibility.onPageHide?.(() => {
      leave();
      // The browser may freeze this page instead of destroying it.
      if (!signal?.aborted && recover?.()) {
        host.pane.setShowStopButton(false);
        host.pane.setIsSubmitting(false);
        host.pane.setSubmission(null);
      }
    });
    signal?.addEventListener('abort', leave, { once: true });
    try {
      const result = await wait(controller.signal);
      return controller.signal.aborted ? undefined : result;
    } finally {
      unsubscribe?.();
      signal?.removeEventListener('abort', leave);
    }
  };
  let readinessAttempts = 0;
  const readinessDeadline = run.scheduler.now() + START_GENERATION_READINESS_TIMEOUT_MS;

  while (!signal?.aborted) {
    const recoverySteerId = getRecoverySteerId(currentSubmission);
    const conversationId = currentSubmission.conversation?.conversationId;
    if (
      recoverySteerId != null &&
      conversationId &&
      host.steers.isRecoveryHeld(conversationId, recoverySteerId)
    ) {
      host.steers.restoreQueued(currentSubmission);
      host.events.showStartFailure(currentSubmission, undefined, 'recovery_held');
      host.pane.setShowStopButton(false);
      host.pane.setIsSubmitting(false);
      host.pane.setSubmission(null);
      return null;
    }
    requestAttempts += 1;
    let online = typeof navigator === 'undefined' || navigator.onLine !== false;
    try {
      // A LAN deployment may still be reachable without Internet access.
      if (recover && !online) {
        const reachable = await offline(() => host.reachable?.() ?? Promise.resolve(false));
        if (reachable == null || signal?.aborted) return null;
        online = reachable;
        if (!online) {
          throw Object.assign(new Error('Offline'), { code: 'ERR_INTERNET_DISCONNECTED' });
        }
      }
      const data = await host.start({ server: url, payload }, { signal: transportSignal });
      if (signal?.aborted) {
        const owner = getStartGenerationConversationId(data) ?? getStartGenerationStreamId(data);
        if (owner && !transportSignal?.aborted && !isUnnegotiatedV2StartControl(data)) {
          queued.active = false;
          const original = !isReplacedStartResponse(data);
          const responseMessageId =
            original &&
            data &&
            typeof data === 'object' &&
            'responseMessageId' in data &&
            typeof data.responseMessageId === 'string'
              ? data.responseMessageId
              : undefined;
          host.queue.settleFirstQueue?.(
            currentSubmission,
            owner,
            original ? (getStartGenerationCreatedAt(data) ?? undefined) : undefined,
            responseMessageId,
          );
          if (queued.restored && original) {
            const streamId = getStartGenerationStreamId(data);
            if (streamId && !isSettledStartResponse(data)) host.cache.addActiveJob(streamId);
            host.cache.invalidateStreamStatus(owner);
            void host.cache.invalidateMessages(owner, 'all');
          }
        }
        if (!owner && !transportSignal?.aborted) {
          if (recover) interrupted({ response: { status: 200, data } });
          if (queued.active) restoreInterruptedQueued({ response: { status: 200, data } });
        }
        return null;
      }
      if (isSettledStartResponse(data)) {
        const conversationId = getStartGenerationConversationId(data);
        if (conversationId) {
          queued.active = false;
          host.logger.log('ResumableSSE', 'Generation already settled:', { conversationId });
          return {
            status: 'settled',
            conversationId,
            generationProtocolVersion: GENERATION_PROTOCOL_VERSION,
          };
        }
        lastError = { response: { data } };
        break;
      }
      if (isReplacedStartResponse(data)) {
        const streamId = getStartGenerationStreamId(data);
        const conversationId = getStartGenerationConversationId(data);
        const generationCreatedAt = getStartGenerationCreatedAt(data);
        if (streamId && conversationId && generationCreatedAt != null) {
          queued.active = false;
          return {
            status: 'replaced',
            streamId,
            conversationId,
            generationCreatedAt,
            generationProtocolVersion: GENERATION_PROTOCOL_VERSION,
          };
        }
        lastError = { response: { data } };
        break;
      }
      if (isUnnegotiatedV2StartControl(data)) {
        /** Never reinterpret a v2-only control word as a legacy stream
         * response merely because it also carries a stream id. */
        lastError = { response: { data } };
        break;
      }
      const streamId = getStartGenerationStreamId(data);
      if (streamId) {
        queued.active = false;
        const resumed = isResumedStartResponse(data);
        const generationCreatedAt = getStartGenerationCreatedAt(data);
        const generationProtocolVersion = getGenerationProtocolVersion(data);
        host.logger.log('ResumableSSE', 'Generation started:', {
          streamId,
          resumed,
          generationCreatedAt,
          generationProtocolVersion,
        });
        return {
          status: 'stream',
          streamId,
          ...(data != null &&
            typeof data === 'object' &&
            'parentMessageId' in data &&
            typeof data.parentMessageId === 'string' && { parentMessageId: data.parentMessageId }),
          ...(data != null &&
            typeof data === 'object' &&
            'responseMessageId' in data &&
            typeof data.responseMessageId === 'string' && {
              responseMessageId: data.responseMessageId,
            }),
          ...(data != null &&
            typeof data === 'object' &&
            'titlePending' in data &&
            typeof data.titlePending === 'boolean' && { titlePending: data.titlePending }),
          resumed,
          generationProtocolVersion,
          ...(generationCreatedAt != null && { generationCreatedAt }),
        };
      }

      lastError = { response: { data } };
      break;
    } catch (error) {
      if (signal?.aborted) {
        if ((recover || queued.active) && !transportSignal?.aborted) {
          mayHaveReachedServer ||=
            online && (isRetryableNetworkError(error) || error instanceof TypeError);
          if (recover) interrupted(error);
          if (queued.active) restoreInterruptedQueued(error);
        }
        return null;
      }

      const predecessorMismatch = getPredecessorMismatchStartResponse(error);
      if (predecessorMismatch != null) {
        queued.active = false;
        /** Admission was atomically rejected before this queued turn
         * created anything. Put the exact row back immediately and let
         * the caller reconcile or hand off to the generation that won. */
        host.steers.restoreQueued(currentSubmission);
        host.logger.log('ResumableSSE', 'Queued generation lost predecessor fence', {
          expectedPredecessorCreatedAt: currentSubmission.expectedPredecessorCreatedAt,
          ...predecessorMismatch,
        });
        return {
          status: 'predecessor_mismatch',
          ...predecessorMismatch,
          generationProtocolVersion: GENERATION_PROTOCOL_VERSION,
        };
      }

      lastError = error;
      const isNetworkError = isRetryableNetworkError(error);
      if (online && (isNetworkError || error instanceof TypeError)) {
        mayHaveReachedServer = true;
      }
      const isServerNotReady = isServerNotReadyError(error);
      // A run host can return SERVER_NOT_READY even when it took the turn. Only its
      // explicit not-taken header rules out acceptance of that attempt.
      mayHaveReachedServer ||= isServerNotReady && !isRunNotTakenError(error);
      const remainingReadinessMs = readinessDeadline - run.scheduler.now();
      const shouldRetryNetwork =
        isNetworkError && networkAttempts < START_GENERATION_NETWORK_RETRIES - 1;
      const shouldRetryServerNotReady = isServerNotReady && remainingReadinessMs > 0;

      if (shouldRetryNetwork || shouldRetryServerNotReady) {
        networkAttempts += isNetworkError ? 1 : 0;
        readinessAttempts += isServerNotReady ? 1 : 0;
        const fallbackDelay = Math.min(1000 * Math.pow(2, requestAttempts - 1), 8000);
        const retryDelay = isServerNotReady
          ? Math.min(getRetryAfterDelay(error, fallbackDelay), remainingReadinessMs)
          : fallbackDelay;
        const reason = isServerNotReady ? 'Server not ready' : 'Network error';
        const attempt = isServerNotReady ? readinessAttempts : networkAttempts;
        const limit = isServerNotReady
          ? `${Math.ceil(START_GENERATION_READINESS_TIMEOUT_MS / 1000)}s readiness window`
          : `${START_GENERATION_NETWORK_RETRIES}`;
        host.logger.log(
          'ResumableSSE',
          `${reason} starting generation, retrying in ${retryDelay}ms (attempt ${attempt}/${limit})`,
        );
        if (recover && !online && !mayHaveReachedServer) {
          if (!(await offline((abort) => waitForRetryDelay(retryDelay, abort)))) return null;
          continue;
        }
        const shouldContinue = await waitForRetryDelay(retryDelay, signal);
        if (!shouldContinue) {
          if (mayHaveReachedServer) interrupted(error);
          if (queued.active) restoreInterruptedQueued(error);
          return null;
        }
        continue;
      }

      // Don't retry: either not a network error or max retries reached
      break;
    }
  }

  if (signal?.aborted) {
    return null;
  }

  host.logger.error('ResumableSSE', 'Error starting generation:', lastError);

  /** Whatever the start answered, the pane cannot learn a chat from it. Clearing the submission
   * below detaches the rows, so hand them back first. An ambiguous reply may still have started
   * the run, which is why they return for a manual send. */
  if (
    isInitialNewConversation(currentSubmission) &&
    host.queue.detachFirstQueue?.(currentSubmission)
  ) {
    host.queue.settleFirstQueue?.(currentSubmission, null);
  }
  const startError = toStartGenerationError(lastError);
  const errorData = startError?.response?.data;
  // Restore the exact queue row/position; for an ambiguous failure or a refusal
  // after an uncertain retry, a plain row waits for manual send while recovery
  // steers reconcile durable state.
  if (
    !queued.restored &&
    !restoreRefusedStart(host.steers, currentSubmission, startError, {
      uncertain: mayHaveReachedServer,
    })
  ) {
    const recoverySteerId = getRecoverySteerId(currentSubmission);
    const recoveryConvoId = currentSubmission.conversation?.conversationId;
    if (recoverySteerId != null && recoveryConvoId) {
      try {
        const status = await host.fetchStatus(recoveryConvoId);
        if (signal?.aborted) {
          return null;
        }
        restoreReleasedSource(
          host.steers,
          recoveryConvoId,
          recoverySteerId,
          status,
          GENERATION_PROTOCOL_VERSION,
        );
      } catch (error) {
        if (signal?.aborted) {
          return null;
        }
        host.logger.warn('ResumableSSE', 'Could not recover source after start failure', {
          conversationId: recoveryConvoId,
          error,
        });
      }
    }
  }
  if (signal?.aborted) {
    return null;
  }
  if (mayHaveReachedServer) {
    host.events.showStartFailure(currentSubmission, errorData, undefined, startError, {
      hadNetworkRetry: true,
    });
  } else {
    host.events.showStartFailure(currentSubmission, errorData, undefined, startError);
  }
  host.pane.setShowStopButton(false);
  host.pane.setIsSubmitting(false);
  host.pane.setSubmission(null);
  return null;
}
