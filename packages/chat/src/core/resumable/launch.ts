import { createPayload, removeNullishValues } from 'librechat-data-provider';
import type { TPayload, TSubmission } from 'librechat-data-provider';
import type { StartGenerationResult } from './start';
import type { ResumableHost } from './host';
import type { ResumableRun } from './run';
import {
  getRecoverySteerId,
  getRetryAfterDelay,
  waitForRetryDelay,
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
  try {
    return await requestGeneration(run, host, currentSubmission, signal, transportSignal);
  } finally {
    /** A pane that left took its queued rows along. A reply that named no chat hands them back. */
    if (signal?.aborted) {
      host.queue.settleFirstQueue?.(currentSubmission, null);
    }
  }
}

async function requestGeneration(
  run: ResumableRun,
  host: ResumableHost,
  currentSubmission: TSubmission,
  signal: AbortSignal | undefined,
  transportSignal: AbortSignal | undefined,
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
    const online = typeof navigator === 'undefined' || navigator.onLine !== false;
    try {
      const data = await host.start({ server: url, payload }, { signal: transportSignal });
      if (signal?.aborted) {
        const owner = getStartGenerationConversationId(data) ?? getStartGenerationStreamId(data);
        if (owner && !transportSignal?.aborted && !isUnnegotiatedV2StartControl(data)) {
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
        }
        return null;
      }
      if (isSettledStartResponse(data)) {
        const conversationId = getStartGenerationConversationId(data);
        if (conversationId) {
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
          resumed,
          generationProtocolVersion,
          ...(generationCreatedAt != null && { generationCreatedAt }),
        };
      }

      lastError = { response: { data } };
      break;
    } catch (error) {
      if (signal?.aborted) {
        return null;
      }

      const predecessorMismatch = getPredecessorMismatchStartResponse(error);
      if (predecessorMismatch != null) {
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
      if (online && isNetworkError) {
        mayHaveReachedServer = true;
      }
      const isServerNotReady = isServerNotReadyError(error);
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
        const shouldContinue = await waitForRetryDelay(retryDelay, signal);
        if (!shouldContinue) {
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
  // The server rejected admission before exposing a generation. Restore
  // the exact queue row/position; ambiguous transport/5xx outcomes must
  // first reconcile durable state instead of risking a duplicate start.
  if (!restoreRefusedStart(host.steers, currentSubmission, startError)) {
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
