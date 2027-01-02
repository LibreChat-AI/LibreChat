import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useStore } from 'jotai';
import { Constants, StepEvents } from 'librechat-data-provider';
import type {
  TMessage,
  EventSubmission,
  SubagentUpdateEvent,
  ArtifactVersionEvent,
} from 'librechat-data-provider';
import type { StepEvent, StepEffect, StepContext, StreamState, AnnounceOptions } from '../../core';
import {
  activeSubagentPanel,
  closeParentSubagentProgress,
  listRegisteredSubagentProgressKeys,
  reduceSubagentProgress,
  registerSubagentProgressKey,
  removeSubagentProgressAtoms,
  subagentParentStreamOpenByToolCallId,
  subagentProgressByToolCallId,
  takeRegisteredSubagentProgressKeys,
  subagentSelectionProgressKey,
} from '../subagents/state';
import {
  reduceStep,
  flushSummary,
  flushResponses,
  resetStreamState,
  syncStreamMessage,
  createStreamState,
  MESSAGE_UPDATE_INTERVAL,
} from '../../core';
import { phaseReceipts, visitPhaseStamps } from './receipt';
import { siblingIdxFamily, siblingKey } from '../thread';
import { createToolWriter } from './tools';

type TUseStepHandler = {
  announcePolite: (options: AnnounceOptions) => void;
  setMessages: (messages: TMessage[]) => void;
  getMessages: () => TMessage[] | undefined;
  lastAnnouncementTimeRef: React.MutableRefObject<number>;
  /**
   * Fired when a completed `create_file`/`edit_file` call targeted a
   * `skills/...` path. The caller owns the side effect (skill query cache
   * invalidation) so this hook stays free of query-client coupling.
   */
  onSkillAuthoringComplete?: () => void;
  onSubagentIndexChange?: (conversationId: string) => void;
  onArtifactVersion?: (event: ArtifactVersionEvent) => void;
};

/** The handlers a pane's stream feeds run steps through, and the resets around a run. */
export type StepHandlers = {
  stepHandler: (stepEvent: StepEvent, submission: EventSubmission) => void;
  clearStepMaps: () => void;
  resetSubagentAtoms: (options?: { preserveSelectedTask?: boolean }) => void;
  resetPtcAtoms: () => void;
  prunePtcTraces: () => void;
  syncStepMessage: (message: TMessage) => void;
  cancelPendingDeltaFlush: () => void;
  flushPendingDeltas: () => void;
};

export function useStepHandler({
  setMessages,
  getMessages,
  announcePolite,
  lastAnnouncementTimeRef,
  onSkillAuthoringComplete,
  onSubagentIndexChange,
  onArtifactVersion,
}: TUseStepHandler): StepHandlers {
  const subagentStore = useStore();
  const stream = useRef<StreamState>(createStreamState());
  const receiptKeys = useRef(new Set<string>());
  const clearPhaseReceipts = useCallback(() => {
    if (receiptKeys.current.size === 0) return;
    subagentStore.set(phaseReceipts, (current) => {
      const next = new Map(current);
      for (const key of receiptKeys.current) next.delete(key);
      return next;
    });
    receiptKeys.current.clear();
  }, [subagentStore]);
  useEffect(() => clearPhaseReceipts, [clearPhaseReceipts]);
  /** Coalesces rapid-fire summarize delta renders into a single rAF frame */
  const summarizeDeltaRaf = useRef<number | null>(null);
  /** Coalesces per-token message/reasoning delta cache writes into one rAF frame.
   * `deltaFlushScheduled` (not the handle) gates scheduling: the handle is
   * assigned after `requestAnimationFrame` returns, which would race a
   * synchronously-invoked callback. */
  const messageDeltaRaf = useRef<number | null>(null);
  const deltaFlushScheduled = useRef(false);
  const pendingDeltaFlushIds = useRef(new Set<string>());
  const pendingDeltaFlushRef = useRef<(() => void) | null>(null);

  /** Both content parts and ticker lines are aggregated incrementally
   *  into the atom as each `ON_SUBAGENT_UPDATE` arrives; we never
   *  retain the raw event array, so no rolling window is needed. A
   *  talkative subagent can emit thousands of deltas without growing
   *  memory past what the structural output requires. */
  const applySubagentProgress = useCallback(
    (invocationKey: string, events: SubagentUpdateEvent[]): void => {
      registerSubagentProgressKey(invocationKey);
      subagentStore.set(subagentParentStreamOpenByToolCallId(invocationKey), true);
      subagentStore.set(subagentProgressByToolCallId(invocationKey), (prev) =>
        reduceSubagentProgress(prev, events, 'parent', true),
      );
    },
    [subagentStore],
  );

  /** Navigation retains the selected durable task; host teardown drains every invocation. */
  const resetSubagentAtoms = useCallback(
    ({ preserveSelectedTask = false }: { preserveSelectedTask?: boolean } = {}): void => {
      const selected = preserveSelectedTask ? subagentStore.get(activeSubagentPanel) : null;
      const retainedKey =
        selected?.host === 'conversation' && selected.durable != null
          ? subagentSelectionProgressKey(selected)
          : null;
      for (const invocationKey of takeRegisteredSubagentProgressKeys()) {
        subagentStore.set(subagentParentStreamOpenByToolCallId(invocationKey), false);
        if (invocationKey === retainedKey) {
          registerSubagentProgressKey(invocationKey);
          subagentStore.set(
            subagentProgressByToolCallId(invocationKey),
            closeParentSubagentProgress,
          );
          continue;
        }
        subagentStore.set(subagentProgressByToolCallId(invocationKey), null);
        removeSubagentProgressAtoms(invocationKey);
      }
    },
    [subagentStore],
  );

  const closeParentSubagentStreams = useCallback((): void => {
    for (const invocationKey of listRegisteredSubagentProgressKeys()) {
      subagentStore.set(subagentParentStreamOpenByToolCallId(invocationKey), false);
      subagentStore.set(subagentProgressByToolCallId(invocationKey), closeParentSubagentProgress);
    }
  }, [subagentStore]);

  const toolStore = useStore();
  const tools = useMemo(() => createToolWriter(toolStore), [toolStore]);

  /**
   * Per-token deltas fold into the stream state immediately (authoritative), but
   * the cache write, and the buildTree + message-tree walk it triggers,
   * flushes at most once per frame. Non-delta events keep writing
   * synchronously from the stream state, so a trailing flush after them merges
   * the same authoritative state; `clearStepMaps` cancels the flush at run
   * boundaries (same lifecycle as the summarize coalescing).
   */
  const scheduleCoalescedMessagesFlush = useCallback(
    (responseMessageId: string, messages: TMessage[], ctx: StepContext) => {
      pendingDeltaFlushIds.current.add(responseMessageId);
      const flush = () => {
        deltaFlushScheduled.current = false;
        messageDeltaRaf.current = null;
        pendingDeltaFlushRef.current = null;
        const ids = pendingDeltaFlushIds.current;
        pendingDeltaFlushIds.current = new Set();
        flushResponses(stream.current, ctx, ids, messages);
      };
      /** Exposed so terminal/read boundaries (abort, error, pending-action)
       * can apply the queued tokens synchronously via `flushPendingDeltas`. */
      pendingDeltaFlushRef.current = flush;
      if (deltaFlushScheduled.current) {
        return;
      }
      deltaFlushScheduled.current = true;
      messageDeltaRaf.current = requestAnimationFrame(flush);
    },
    [],
  );

  const applyEffects = useCallback(
    (effects: StepEffect[], ctx: StepContext): void => {
      for (const effect of effects) {
        switch (effect.type) {
          case 'flush':
            scheduleCoalescedMessagesFlush(effect.messageId, effect.messages, ctx);
            break;
          case 'summary':
            if (summarizeDeltaRaf.current == null) {
              summarizeDeltaRaf.current = requestAnimationFrame(() => {
                summarizeDeltaRaf.current = null;
                flushSummary(stream.current, ctx, effect.messageId, effect.messages);
              });
            }
            break;
          case 'announce':
            announcePolite({ message: effect.message, isStatus: true });
            break;
          case 'sandbox-starting':
          case 'sandbox-settled':
          case 'ptc':
          case 'tool-progress':
            tools.apply(effect);
            break;
          case 'skill-authored':
            onSkillAuthoringComplete?.();
            break;
          case 'artifact-version':
            onArtifactVersion?.(effect.event);
            break;
          case 'subagent':
            applySubagentProgress(effect.invocationKey, effect.events);
            break;
          case 'subagent-index':
            onSubagentIndexChange?.(effect.conversationId);
            break;
        }
      }
    },
    [
      announcePolite,
      onSkillAuthoringComplete,
      tools,
      applySubagentProgress,
      onSubagentIndexChange,
      onArtifactVersion,
      scheduleCoalescedMessagesFlush,
    ],
  );

  const stepHandler = useCallback(
    (stepEvent: StepEvent, submission: EventSubmission) => {
      const currentTime = Date.now();
      visitPhaseStamps(stepEvent, stream.current, (stepId, stamp) => {
        receiptKeys.current.add(stepId);
        const current = subagentStore.get(phaseReceipts);
        const stamps = current.get(stepId);
        if (stamps?.has(stamp)) return;
        subagentStore.set(
          phaseReceipts,
          new Map(current).set(stepId, new Map(stamps).set(stamp, currentTime)),
        );
      });
      if (currentTime - lastAnnouncementTimeRef.current > MESSAGE_UPDATE_INTERVAL) {
        announcePolite({ message: 'composing', isStatus: true });
        lastAnnouncementTimeRef.current = currentTime;
      }
      const ctx: StepContext = { submission, getMessages, setMessages };
      const isContinueStep =
        stepEvent.event === StepEvents.ON_RUN_STEP &&
        submission.isContinued === true &&
        submission.editedContent == null;
      let continuedRunId: string | undefined;
      if (isContinueStep) {
        continuedRunId =
          stepEvent.data.runId === Constants.USE_PRELIM_RESPONSE_MESSAGE_ID
            ? submission.initialResponse?.messageId
            : stepEvent.data.runId;
      }
      const hadContinued = Boolean(continuedRunId && stream.current.messages.has(continuedRunId));
      applyEffects(reduceStep(stream.current, stepEvent, ctx), ctx);
      if (continuedRunId && !hadContinued && stream.current.messages.has(continuedRunId)) {
        const parentId = submission.initialResponse?.parentMessageId;
        if (parentId != null) subagentStore.set(siblingIdxFamily(siblingKey(parentId)), 0);
      }
    },
    [
      getMessages,
      setMessages,
      announcePolite,
      applyEffects,
      lastAnnouncementTimeRef,
      subagentStore,
    ],
  );

  /** Cancels a queued delta flush so it can't overwrite a terminal write:
   * once a final handler has written the server's authoritative message, a
   * trailing frame reading the older streaming copy from the stream state must
   * never land on top of it. */
  const cancelPendingDeltaFlush = useCallback(() => {
    if (messageDeltaRaf.current != null) {
      cancelAnimationFrame(messageDeltaRaf.current);
      messageDeltaRaf.current = null;
    }
    deltaFlushScheduled.current = false;
    pendingDeltaFlushRef.current = null;
    pendingDeltaFlushIds.current.clear();
  }, []);

  /** Applies a queued delta flush synchronously (then cancels the frame).
   * For boundaries that READ the cache or synthesize from it (abort's
   * partial-response capture, error cards, pending-action application), the
   * queued tokens must land first or the stopped/errored message loses them. */
  const flushPendingDeltas = useCallback(() => {
    if (messageDeltaRaf.current != null) {
      cancelAnimationFrame(messageDeltaRaf.current);
      messageDeltaRaf.current = null;
    }
    const flush = pendingDeltaFlushRef.current;
    pendingDeltaFlushRef.current = null;
    deltaFlushScheduled.current = false;
    if (flush) {
      flush();
    }
  }, []);

  const clearStepMaps = useCallback(() => {
    if (summarizeDeltaRaf.current != null) {
      cancelAnimationFrame(summarizeDeltaRaf.current);
      summarizeDeltaRaf.current = null;
    }
    cancelPendingDeltaFlush();
    clearPhaseReceipts();
    resetStreamState(stream.current);
    closeParentSubagentStreams();
    tools.reset();
    /** Intentionally NOT calling `resetSubagentAtoms()` here: users need
     *  to be able to reopen the SubagentCall dialog after completion to
     *  audit what the child did. `resetSubagentAtoms` is returned below
     *  so callers can wipe atoms on conversation-switch (see
     *  `useEventHandlers`); that's the correct cleanup boundary:
     *  persisted `subagent_content` takes over for historical messages
     *  once the conversation is saved, and we prevent unbounded
     *  atomFamily growth across multi-conversation sessions. */
  }, [cancelPendingDeltaFlush, clearPhaseReceipts, closeParentSubagentStreams, tools]);

  /**
   * Sync a message into the step handler's streaming copy.
   * Call this after receiving sync event to ensure subsequent deltas
   * build on the synced content, not stale content.
   */
  const syncStepMessage = useCallback(
    (message: TMessage) => {
      for (const effect of syncStreamMessage(stream.current, message)) {
        if (effect.type === 'subagent') {
          applySubagentProgress(effect.invocationKey, effect.events);
        }
      }
    },
    [applySubagentProgress],
  );

  return {
    stepHandler,
    clearStepMaps,
    resetSubagentAtoms,
    resetPtcAtoms: tools.release,
    prunePtcTraces: tools.prune,
    syncStepMessage,
    cancelPendingDeltaFlush,
    flushPendingDeltas,
  };
}
