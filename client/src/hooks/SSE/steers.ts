import { useMemo, useCallback } from 'react';
import { useStore, useSetAtom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import { blockRecovery, refuseQueued, canRestoreRecovery } from '@librechat/chat';
import {
  liveAppliedSteerIdsAtom,
  recoveryDispositionsFamily,
  queuedMessagesByConvoId,
} from '@librechat/chat/react';
import type { PluginRefusal, ResumableSteers, QueuedMessageOrigin } from '@librechat/chat';
import type { TSubmission } from 'librechat-data-provider';
import type { SteerState } from './steer';
import {
  persistParkedDraft,
  insertQueuedOrigin,
  appendAppliedSteerIds,
  collectAppliedSteerIds,
  getConversationDraftId,
  isTemporaryConversation,
} from '~/utils';
import { useChatSettings } from '~/Providers/ChatSettingsContext';

/**
 * The pane's steer chips as a resumable run drives them: the chip state itself comes from
 * `useSteerState`, and this adds the recovery and queue bookkeeping the run reaches through.
 */
export default function useResumableSteers(
  steerState: SteerState,
  options?: { runIndex?: number; isAddedRequest?: boolean },
): ResumableSteers {
  const jotaiStore = useStore();
  const setLiveAppliedSteerIds = useSetAtom(liveAppliedSteerIdsAtom);
  const { saveDrafts, isTemporary } = useChatSettings();
  const runIndex = options?.runIndex ?? 0;
  const isAddedRequest = options?.isAddedRequest === true;
  const {
    resolveSteerChip,
    updateSteerChips,
    seedSteerChips,
    settleAppliedSteerParts,
    convertSteersToQueued,
    adoptPromotedSteers,
    convertLocalSteersToQueued,
  } = steerState;

  const restoreQueuedSubmission = useCallback(
    (
      failedSubmission: TSubmission,
      expectedPredecessorCreatedAt?: number,
      refusal?: PluginRefusal,
      restoreOptions?: { needsExplicitSend?: boolean },
    ) => {
      const origin = failedSubmission.queuedMessageOrigin as QueuedMessageOrigin | undefined;
      if (origin == null) {
        return;
      }
      const conversationId =
        failedSubmission.conversation?.conversationId || String(Constants.NEW_CONVO);
      let item = origin.item;
      if (refusal != null) {
        item = refuseQueued(origin.item, refusal);
      } else if (restoreOptions?.needsExplicitSend === true) {
        const {
          expectedPredecessorCreatedAt: _stalePredecessor,
          heldByUser: _heldByUser,
          ...base
        } = origin.item;
        const sentId = failedSubmission.userMessage?.messageId;
        const sentMessageIds =
          sentId != null && sentId.length > 0
            ? [...new Set([...(origin.item.sentMessageIds ?? []), sentId])]
            : origin.item.sentMessageIds;
        const clientRequestId = failedSubmission.clientRequestId ?? origin.item.clientRequestId;
        item = {
          ...base,
          needsExplicitSend: true,
          deliveryUncertain: true,
          ...(clientRequestId != null && { clientRequestId }),
          ...(sentMessageIds != null && sentMessageIds.length > 0 && { sentMessageIds }),
        };
      }
      const restored = item === origin.item ? origin : { ...origin, item };
      jotaiStore.set(queuedMessagesByConvoId(conversationId), (prev) =>
        canRestoreRecovery(jotaiStore.get(recoveryDispositionsFamily(conversationId)), origin.item)
          ? insertQueuedOrigin(prev, restored, expectedPredecessorCreatedAt)
          : prev,
      );
      const temporary =
        failedSubmission.isTemporary === true ||
        isTemporaryConversation(failedSubmission.conversation) ||
        (runIndex === 0 && isTemporary);
      if (item.deliveryUncertain === true && !isAddedRequest && saveDrafts && !temporary) {
        persistParkedDraft(getConversationDraftId(runIndex, conversationId), item);
      }
    },
    [jotaiStore, runIndex, isAddedRequest, saveDrafts, isTemporary],
  );

  return useMemo<ResumableSteers>(
    () => ({
      resolve: resolveSteerChip,
      isRecoveryHeld: (conversationId, recoverySteerId) =>
        jotaiStore.get(recoveryDispositionsFamily(conversationId))[recoverySteerId] != null,
      blockRecovery: (conversationId, recoverySteerId) =>
        jotaiStore.set(recoveryDispositionsFamily(conversationId), (previous) =>
          blockRecovery(previous, recoverySteerId),
        ),
      restoreQueued: restoreQueuedSubmission,
      update: updateSteerChips,
      markLiveApplied: (steerId) =>
        setLiveAppliedSteerIds((prev) => appendAppliedSteerIds(prev, [steerId])),
      seed: seedSteerChips,
      appliedIds: collectAppliedSteerIds,
      settleApplied: settleAppliedSteerParts,
      convertToQueued: convertSteersToQueued,
      adoptPromoted: adoptPromotedSteers,
      convertLocalToQueued: convertLocalSteersToQueued,
    }),
    [
      jotaiStore,
      resolveSteerChip,
      restoreQueuedSubmission,
      updateSteerChips,
      setLiveAppliedSteerIds,
      seedSteerChips,
      settleAppliedSteerParts,
      convertSteersToQueued,
      adoptPromotedSteers,
      convertLocalSteersToQueued,
    ],
  );
}
