import { useCallback, useEffect, useRef } from 'react';
import { v4 } from 'uuid';
import { useStore } from 'jotai';
import type { TMessage, CodeApprovalMode } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import type {
  SteerAttempt,
  PendingSteer,
  ChatSteerResult,
  ChatTransportError,
  SubmitSteerOptions,
  QueuedMessageOrigin,
  QueuedMessageContext,
  GenerationProtocolVersion,
} from '../../core';
import type { QueueEnqueue } from './enqueue';
import type { SteerChips } from './chips';
import type { QueueRows } from './rows';
import {
  steerAttemptChip,
  routeSteerFailure,
  getSteerErrorCode,
  canPromoteLeftover,
  readPluginRefusalError,
  carriedSteerContext,
  createSteerDispatch,
  supportsGenerationProtocolV2,
} from '../../core';
import { suppressedSteerQueuedTurnIdsByConvoId } from '../steer/queue';
import { useSteerRehome } from './useSteerCancel';
import useSteerConvert from './useSteerConvert';
import { useSteerHost } from '../steer/host';

export type SubmitSteer = (
  text: string,
  steerFiles?: TMessage['files'],
  context?: QueuedMessageContext,
  opts?: SubmitSteerOptions,
) => boolean;

/** The steer POST and everything its response can mean for the words it carried. */
export default function useSubmitSteer({
  conversationId,
  hasRealConvoId,
  activeGenerationCreatedAt,
  activeGenerationProtocolVersion,
  visibleConversationRef,
  isSubmittingRef,
  sendNow,
  chips,
  rows,
  enqueue,
  codeApprovalMode,
}: {
  conversationId: string;
  hasRealConvoId: boolean;
  activeGenerationCreatedAt: number | null;
  activeGenerationProtocolVersion: GenerationProtocolVersion;
  visibleConversationRef: MutableRefObject<string>;
  isSubmittingRef: MutableRefObject<boolean>;
  sendNow: (
    text: string,
    files?: TMessage['files'],
    context?: QueuedMessageContext,
  ) => false | void;
  chips: SteerChips;
  rows: Pick<QueueRows, 'restoreQueued' | 'rewakeDrain' | 'registerQueuedOrigin'>;
  enqueue: QueueEnqueue['enqueue'];
  /** The composer's selection, snapshotted onto a steer the server may promote. */
  codeApprovalMode?: CodeApprovalMode;
}): SubmitSteer {
  const host = useSteerHost();
  const jotaiStore = useStore();
  const localize = host.useLocalize();
  const notify = host.useNotify();
  const convertSteersToQueued = useSteerConvert();
  /* The single boundary a steer's words return through, wherever the cancel
     that reclaimed them was decided. */
  const rehomeSteer = useSteerRehome(conversationId);
  /** `mutate` and `mutateAsync` are stable callbacks; the mutation result objects
   * are fresh every render and would defeat the memoized return value of the caller. */
  const steerMessage = host.useSteerMessage();
  const steerMessageAsync = host.useSteerMessageAsync();
  const cancelSteer = host.useCancelSteer();
  const cancelQueuedTurn = host.useCancelQueuedTurn();
  const dispatchRef = useRef(createSteerDispatch());
  const pendingQueuedRef = useRef<Set<{ convoId: string; cancel: () => void }>>(new Set());
  useEffect(() => {
    const pending = pendingQueuedRef.current;
    return () => {
      for (const entry of [...pending]) {
        if (entry.convoId === conversationId) {
          entry.cancel();
        }
      }
    };
  }, [conversationId]);
  const {
    upsertSteerChip,
    replaceSteerChip,
    acknowledgeSteer,
    settleReceiptReplay,
    reclaimRejectedChipQuotes,
    isSteerAcceptedOrSettled,
    hasPendingSteerCancel,
    clearPendingSteerCancel,
  } = chips;
  const { restoreQueued, rewakeDrain, registerQueuedOrigin } = rows;

  /** Restore a server-owned steer as the same queued follow-up and wake a
   * drain whose one-shot completion signal may already have been consumed
   * while the recovery request was in flight. Shared by reclaim and durable
   * receipt replay so neither round-trip can strand accepted words. */
  const queueRecoveredSteer = useCallback(
    (steer: PendingSteer) => {
      convertSteersToQueued(
        conversationId,
        [
          {
            steerId: steer.steerId,
            ...(steer.clientSteerId && { clientSteerId: steer.clientSteerId }),
            text: steer.text,
            createdAt: steer.createdAt,
            ...(steer.files && steer.files.length > 0 && { files: steer.files }),
            ...carriedSteerContext(steer),
            ...(steer.queuedOrigin && { queuedOrigin: steer.queuedOrigin }),
          },
        ],
        {
          /** A durable receipt belongs to the generation that produced it. The
           * visible conversation may already advertise a replacement/legacy
           * generation by the time this late ACK lands, but that must not strip
           * the receipt-bound recovery identity from the queued item. */
          generationProtocolVersion: steer.generationProtocolVersion,
        },
      );
      rewakeDrain(conversationId);
    },
    [conversationId, convertSteersToQueued, rewakeDrain],
  );

  /** POSTs a steer (text + files + quotes; the server merges the quotes into
   *  the model-bound turn at the injection boundary). `context` doubles as the
   *  RESTORE payload: every degradation path threads it back into the
   *  requeue/send fallback so the item's quotes and manual skills survive.
   *  Skill picks never ride the POST; they configure a NEW turn's run, so a
   *  queued-origin steer only carries them for restoration. */
  return useCallback(
    (
      text: string,
      steerFiles?: TMessage['files'],
      context?: QueuedMessageContext,
      opts?: SubmitSteerOptions,
    ): boolean => {
      const trimmed = text.trim();
      if (trimmed.length === 0 || !hasRealConvoId) {
        return false;
      }
      const preempt = opts?.preempt === true;
      const targetGenerationCreatedAt =
        opts?.generationCreatedAt ?? activeGenerationCreatedAt ?? undefined;
      if (targetGenerationCreatedAt == null) {
        return false;
      }
      const files = steerFiles && steerFiles.length > 0 ? steerFiles : undefined;
      const localId = opts?.clientSteerId ?? `local-${v4()}`;
      /** The true submission time, carried through the ACK and failure chips so
       *  a later conversion sorts this steer by when it was SENT, not when its
       *  202 landed; otherwise a draft queued during the round-trip would drain
       *  ahead of a steer submitted before it. */
      const createdAt = opts?.createdAt ?? Date.now();
      /** Rides every chip state so a terminal conversion (late ACK, run-end
       *  leftover report) can restore the queued item's full context. */
      const queuedTurnId = opts?.queuedTurnId;
      const steerOrigin =
        queuedTurnId != null && opts?.queuedOrigin != null
          ? { ...opts.queuedOrigin, item: { ...opts.queuedOrigin.item, server: undefined } }
          : opts?.queuedOrigin;
      const attempt: SteerAttempt = {
        localId,
        text: trimmed,
        createdAt,
        files,
        generationCreatedAt: targetGenerationCreatedAt,
        generationProtocolVersion:
          opts?.generationProtocolVersion ?? activeGenerationProtocolVersion,
        queuedOrigin: steerOrigin,
        carried: carriedSteerContext(context),
        ...(codeApprovalMode != null && { codeApprovalMode }),
      };
      const { carried, generationProtocolVersion } = attempt;
      /** If the steer loses its race with run finalization, its normal-send
       * fallback must still be tied to the generation it targeted. Otherwise
       * a newer run started by another tab can be replaced by this stale
       * fallback. Every fallback also carries a queue origin: an existing row
       * keeps its exact logical slot, while a composer-origin steer gets a
       * stable synthetic row so a predecessor 409 cannot discard its text or
       * files when the newer run wins. */
      const fallbackOrigin: QueuedMessageOrigin = opts?.queuedOrigin ?? {
        item: {
          id: localId,
          text: trimmed,
          createdAt,
          expectedPredecessorCreatedAt: targetGenerationCreatedAt,
          ...(files && { files }),
          ...carried,
          ...(context?.clientRequestId && {
            clientRequestId: context.clientRequestId,
          }),
          ...(context?.recoverySteerId && {
            recoverySteerId: context.recoverySteerId,
          }),
        },
        beforeIds: [],
        afterIds: [],
      };
      const fallbackContext: QueuedMessageContext = {
        ...context,
        expectedPredecessorCreatedAt: targetGenerationCreatedAt,
        queuedMessageOrigin: fallbackOrigin,
      };
      /** A queued-origin attempt must be reversible as the same queue item,
       *  not merely reproducible from its text. This preserves its identity,
       *  timestamp, priority, future fields, and original array position. */
      const restoreRejectedSteer = () => {
        if (opts?.queuedOrigin != null) {
          restoreQueued(opts.queuedOrigin);
        } else {
          enqueue(trimmed, { id: localId, createdAt, files, ...context });
        }
        rewakeDrain(conversationId);
      };
      /** The words go out as a new turn when the visible pane is free, and back
       *  into the queue when it is not or the send is refused. */
      const sendOrRestore = () => {
        if (sendNow(trimmed, files ?? [], fallbackContext) === false) {
          restoreRejectedSteer();
        }
      };
      const unsuppressQueuedTurn = () => {
        if (queuedTurnId == null) return;
        jotaiStore.set(suppressedSteerQueuedTurnIdsByConvoId(conversationId), (prev) =>
          prev.filter((id) => id !== queuedTurnId),
        );
      };
      if (queuedTurnId != null) {
        jotaiStore.set(suppressedSteerQueuedTurnIdsByConvoId(conversationId), (prev) =>
          prev.includes(queuedTurnId) ? prev : [...prev, queuedTurnId],
        );
      }
      if (steerOrigin != null) {
        registerQueuedOrigin(steerOrigin);
      }
      upsertSteerChip(
        conversationId,
        steerAttemptChip(attempt, {
          steerId: localId,
          status: 'sending',
          ...(preempt && { preempt: true }),
        }),
      );
      let cancelled = false;
      let pendingEntry: { convoId: string; cancel: () => void } | undefined;
      if (queuedTurnId != null) {
        pendingEntry = {
          convoId: conversationId,
          cancel: () => {
            if (cancelled) return;
            cancelled = true;
            pendingQueuedRef.current.delete(pendingEntry!);
            unsuppressQueuedTurn();
            replaceSteerChip(conversationId, localId, null);
            restoreRejectedSteer();
          },
        };
        pendingQueuedRef.current.add(pendingEntry);
      }
      dispatchRef.current(conversationId, (settleDispatch) => {
        if (cancelled) {
          settleDispatch();
          return;
        }
        if (pendingEntry != null) {
          pendingQueuedRef.current.delete(pendingEntry);
        }
        const payload = {
          conversationId,
          clientSteerId: localId,
          text: trimmed,
          ...(files && { files }),
          ...(carried.quotes && { quotes: carried.quotes }),
          ...(preempt && { preempt }),
          ...(canPromoteLeftover({ ...carried, queuedOrigin: opts?.queuedOrigin }) && {
            promoteLeftover: true,
            ...(codeApprovalMode != null && { codeApprovalMode }),
          }),
          ...(queuedTurnId != null && { queuedTurnId }),
          ...(opts?.sendUnchecked === true && { sendUnchecked: true }),
          generationCreatedAt: targetGenerationCreatedAt,
        };
        const handleSuccess = (response: ChatSteerResult) => {
          try {
            if (queuedTurnId != null && response.queuedTurnHandled !== true) {
              void cancelQueuedTurn({ conversationId, queuedTurnId })
                .catch(() => cancelQueuedTurn({ conversationId, queuedTurnId }))
                .catch(() => unsuppressQueuedTurn());
            }
            /** The server's own record of this steer, as every later state names it. */
            const accepted = (extra?: Partial<PendingSteer>) =>
              steerAttemptChip(attempt, {
                steerId: response.steerId,
                clientSteerId: localId,
                status: 'pending',
                ...extra,
              });
            const acceptResponse = () => {
              /** A 202 without the echo means a pre-quotes replica queued
               *  the words without their excerpts. The quotes are NOT
               *  re-staged here: the steer has not injected yet, so they
               *  stay carried on the pending chip: a quote-less applied
               *  event re-stages them at the actual loss, and a terminal
               *  leftover conversion carries them onto the recovered row
               *  instead (its normal send delivers quotes on any server).
               *  Only a settled replay (an already-injected steer with no
               *  future event to re-home the chip) reclaims immediately. */
              const quotesRejected = carried.quotes != null && response.quotesAccepted !== true;
              const canUseV2Receipt =
                generationProtocolVersion === 2 && supportsGenerationProtocolV2(response);
              if (canUseV2Receipt && response.settled === true) {
                if (response.leftover === true) {
                  queueRecoveredSteer(accepted());
                } else {
                  if (quotesRejected) {
                    reclaimRejectedChipQuotes(conversationId, [localId, response.steerId]);
                  }
                  settleReceiptReplay(conversationId, localId, response.steerId);
                }
                return;
              }
              /** Unsupported runs retain the words as Steer, but never silently
               * claim to have requested tool cancellation. */
              if (
                preempt &&
                response.preempt !== true &&
                visibleConversationRef.current === conversationId
              ) {
                notify({
                  message: localize('com_ui_steer_preempt_unsupported'),
                  status: 'warning',
                });
              }
              const acknowledged = accepted({
                ...(response.preempt === true && { preempt: true }),
                ...(response.preemptRevision != null && {
                  preemptRevision: response.preemptRevision,
                }),
              });
              if (acknowledgeSteer(conversationId, localId, acknowledged)) {
                /** Terminal conversion re-homes the words as a queued
                 *  follow-up that sends via `ask`; the carried quotes ride
                 *  it there, so nothing is re-staged. */
                queueRecoveredSteer(acknowledged);
              }
            };
            if (hasPendingSteerCancel(conversationId, localId)) {
              void cancelSteer({
                conversationId,
                steerId: response.steerId,
                clientSteerId: localId,
                generationCreatedAt: targetGenerationCreatedAt,
              }).then(
                ({ removed }) => {
                  clearPendingSteerCancel(conversationId, localId);
                  if (removed === true) {
                    /* Cancel won the race against its own POST. The words are
                       off the server now, so they go back to the user through
                       the same boundary as an immediate cancel: whole, and
                       into the queue when the composer will not take them.
                       Clearing the marker without this loses the message. */
                    rehomeSteer(accepted());
                    return;
                  }
                  /* The server kept the steer: it is live and will still
                     reach the agent. The chip the optimistic cancel hid
                     comes back through the ordinary acknowledgement, so it
                     settles like any other accepted steer. */
                  acceptResponse();
                  notify({
                    message: localize('com_ui_steer_already_applied'),
                    status: 'info',
                  });
                },
                () => {
                  clearPendingSteerCancel(conversationId, localId);
                  /* Unknown outcome, but the POST was accepted: treat the
                     steer as live rather than claiming it is gone. */
                  acceptResponse();
                  notify({
                    message: localize('com_ui_steer_cancel_failed'),
                    status: 'warning',
                  });
                },
              );
              return;
            }
            acceptResponse();
          } finally {
            settleDispatch();
          }
        };
        const handleError = (error: ChatTransportError) => {
          try {
            unsuppressQueuedTurn();
            clearPendingSteerCancel(conversationId, localId);
            if (isSteerAcceptedOrSettled(conversationId, localId)) {
              replaceSteerChip(conversationId, localId, null);
              return;
            }
            const originStillVisible = visibleConversationRef.current === conversationId;
            const route = routeSteerFailure(error, generationProtocolVersion);
            const refusal = readPluginRefusalError(error);
            const serverBacked = queuedTurnId != null;
            if (serverBacked) {
              const code = getSteerErrorCode(error);
              if (code === 'QUEUED_TURN_ALREADY_HANDLED' || code === 'QUEUED_TURN_NOT_FOUND') {
                replaceSteerChip(conversationId, localId, null);
                return;
              }
              if (code === 'QUEUED_TURN_BUSY') {
                replaceSteerChip(conversationId, localId, null);
                restoreRejectedSteer();
                if (originStillVisible) {
                  notify({ message: localize('com_ui_steer_failed_inline'), status: 'info' });
                }
                return;
              }
            }
            if (route === 'send-after-run') {
              // The run finished before the steer landed. While the final SSE
              // is still settling, `ask()`'s in-flight guard would drop a
              // direct send: queue it so the run-end drain fires it instead.
              // The explicit empty array stops `ask` from vacuuming composer
              // files staged for a DIFFERENT draft. A refused send (`false`)
              // falls back to the queue too: the chip is already gone, so
              // dropping the text here would lose it silently.
              replaceSteerChip(conversationId, localId, null);
              if (serverBacked || !originStillVisible || isSubmittingRef.current) {
                restoreRejectedSteer();
                return;
              }
              sendOrRestore();
              return;
            }
            if (route === 'send-when-idle') {
              replaceSteerChip(conversationId, localId, null);
              // The rejection can land AFTER the final SSE consumed the
              // run-end signal (common on an unsupported SDK near run end):
              // queueing then has nothing left to drain it, so mirror the
              // NO_ACTIVE_RUN fallback and send once submission settled:
              // queueing the refusal instead of dropping the text.
              if (!serverBacked && originStillVisible && !isSubmittingRef.current) {
                sendOrRestore();
                return;
              }
              restoreRejectedSteer();
              notify({
                message: localize('com_ui_steer_paused_queued'),
                status: 'info',
              });
              return;
            }
            if (route === 'requeue') {
              /** A different live generation now owns this conversation. A
               * normal-send fallback would replace that newer run (especially
               * from a stale tab), so retain the instruction for its run-end
               * drain regardless of this tab's local submission state. */
              replaceSteerChip(conversationId, localId, null);
              restoreRejectedSteer();
              notify({
                message: localize('com_ui_steer_paused_queued'),
                status: 'info',
              });
              return;
            }
            if (serverBacked) {
              replaceSteerChip(conversationId, localId, null);
              const origin = opts?.queuedOrigin;
              if (origin != null) {
                const server = origin.item.server;
                if (route === 'uncertain' && server != null) {
                  restoreQueued({
                    ...origin,
                    item: {
                      ...origin.item,
                      server: { ...server, status: 'uncertain', uncertainSince: Date.now() },
                    },
                  });
                } else if (refusal != null) {
                  restoreQueued({ ...origin, item: { ...origin.item, refusal } });
                } else {
                  restoreQueued(origin);
                }
              }
              if (route === 'failed' && refusal == null && originStillVisible) {
                notify({ message: localize('com_ui_steer_failed_inline'), status: 'error' });
              }
              return;
            }
            // A concrete origin 4xx proves the steer was rejected and keeps
            // the ordinary failed controls (edit/queue/remove/retry); a
            // transport or 5xx ambiguity gets the locked "delivery unknown"
            // surface instead.
            upsertSteerChip(
              conversationId,
              steerAttemptChip(attempt, {
                steerId: localId,
                status: 'failed',
                ...(route === 'uncertain' && { deliveryUncertain: true }),
                ...(refusal != null && { refusal }),
                ...(preempt && { preempt: true }),
              }),
            );
          } finally {
            settleDispatch();
          }
        };
        if (queuedTurnId != null) {
          void steerMessageAsync(payload).then(handleSuccess, (error) =>
            handleError(error as ChatTransportError),
          );
          return;
        }
        steerMessage(payload, { onSuccess: handleSuccess, onError: handleError });
      });
      return true;
    },
    [
      hasRealConvoId,
      conversationId,
      jotaiStore,
      upsertSteerChip,
      replaceSteerChip,
      acknowledgeSteer,
      settleReceiptReplay,
      queueRecoveredSteer,
      rehomeSteer,
      reclaimRejectedChipQuotes,
      steerMessage,
      steerMessageAsync,
      sendNow,
      enqueue,
      restoreQueued,
      rewakeDrain,
      registerQueuedOrigin,
      isSteerAcceptedOrSettled,
      hasPendingSteerCancel,
      clearPendingSteerCancel,
      cancelSteer,
      cancelQueuedTurn,
      notify,
      localize,
      activeGenerationCreatedAt,
      activeGenerationProtocolVersion,
      visibleConversationRef,
      isSubmittingRef,
      codeApprovalMode,
    ],
  );
}
