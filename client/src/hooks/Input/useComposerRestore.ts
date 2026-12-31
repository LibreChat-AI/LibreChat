import { useRef, useEffect, useCallback } from 'react';
import { useStore } from 'jotai';
import {
  filesFamily,
  getReasoningStateKey,
  pendingQuotesByConvoId,
  pendingRepliesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { QueuedMessageContext } from '@librechat/chat';
import type { TMessage } from 'librechat-data-provider';
import type { ExtendedFile, FileSetter } from '~/common';
import type { useChatFormContext } from '~/Providers';
import { forceResize, getConversationDraftId, setComposerContextDraft } from '~/utils';

export interface CanRestoreMatch {
  text?: string;
  files?: TMessage['files'];
}

/** Whether a conversation currently holds any live staged compose-time context (quotes, replies,
 *  manual skill picks, or a one-shot reasoning override). */
export function hasStagedComposerContext(
  store: Pick<ReturnType<typeof useStore>, 'get'>,
  conversationId: string,
  index = 0,
): boolean {
  return (
    store.get(pendingQuotesByConvoId(conversationId)).length > 0 ||
    store.get(pendingRepliesByConvoId(conversationId)).length > 0 ||
    store.get(pendingManualSkillsByConvoId(conversationId)).length > 0 ||
    store.get(pendingReasoningOverrideFamily(getReasoningStateKey(conversationId, index))) != null
  );
}

export interface ComposerRestore {
  /** Chip "Edit message": replaces the draft outright, since the caller has
   *  already decided that is wanted. Returns whether the composer took the
   *  words: only a paused question, which owns the box, refuses. */
  editToComposer: (
    text: string,
    files?: TMessage['files'],
    context?: QueuedMessageContext,
  ) => boolean;
  /** The same restore for a steer whose reclaim was a round-trip, guarded
   *  against everything that can change while it is in flight. Returns whether
   *  the words were taken, so a refusal can be re-homed rather than dropped. */
  restoreReclaimedSteer: (
    text: string,
    files: TMessage['files'],
    context: QueuedMessageContext,
    originConversationId: string,
  ) => boolean;
  /** Whether `restoreReclaimedSteer` would take words for this conversation
   *  right now, without writing anything. A caller about to give up a durable
   *  copy checks this first, so a refusal cannot strand the words locally.
   *  Pass `matching` to ignore text/files already restored from the same draft. */
  canRestoreToComposer: (originConversationId: string, matching?: CanRestoreMatch) => boolean;
}

interface UseComposerRestoreParams {
  index?: number;
  conversationId: string;
  methods: ReturnType<typeof useChatFormContext>;
  files: Map<string, ExtendedFile>;
  setFiles: FileSetter;
  textAreaRef: React.RefObject<HTMLTextAreaElement>;
  /** A paused `ask_user_question` owns the composer; see `restoreReclaimedSteer`. */
  answerModeActive: boolean;
  settleText?: (text: string, targetConversationId?: string | null) => void;
  persistRestoredContext?: boolean;
}

/**
 * Putting a message back into the composer: the queue rail's "Edit message",
 * and the guarded restore a reclaimed steer resolves into.
 *
 * Extracted from `ChatForm` because the guarded path is the only one in the
 * composer that can destroy text outright, and every one of its conditions is
 * about time passing between a click and its answer, which is exactly what a
 * component holding half a dozen other concerns makes impossible to test.
 */
export default function useComposerRestore({
  index = 0,
  conversationId,
  methods,
  files,
  setFiles,
  textAreaRef,
  answerModeActive,
  settleText,
  persistRestoredContext = false,
}: UseComposerRestoreParams): ComposerRestore {
  const reasoningStore = useStore();
  const reasoningStateKey = getReasoningStateKey(conversationId, index);
  /** Chip "Edit message" restore: quote chips, skill picks, and the reasoning
   *  override merge back into their compose-time atoms. */
  const restoreComposerContext = useCallback(
    (context?: QueuedMessageContext) => {
      const { quotes, manualSkills, reasoningOverride } = context ?? {};
      if (quotes != null && quotes.length > 0) {
        reasoningStore.set(pendingQuotesByConvoId(conversationId), (prev) => [
          ...new Set([...prev, ...quotes]),
        ]);
      }
      if (manualSkills != null && manualSkills.length > 0) {
        reasoningStore.set(pendingManualSkillsByConvoId(conversationId), (prev) => [
          ...new Set([...prev, ...manualSkills]),
        ]);
      }
      if (reasoningOverride != null) {
        reasoningStore.set(
          pendingReasoningOverrideFamily(reasoningStateKey),
          (current) => current ?? reasoningOverride,
        );
      }
    },
    [conversationId, reasoningStateKey, reasoningStore],
  );

  /** Read at call time rather than captured, so both the synchronous edit below
   *  and the round-trip restore further down see the pause that started while
   *  they were in flight. */
  const liveAnswerModeRef = useRef(answerModeActive);
  liveAnswerModeRef.current = answerModeActive;

  /** The text replaces the composer draft and the chip's attachments merge back
   *  into the composer file map (already uploaded, so they restore as completed
   *  entries, same shape as draft recovery).
   *
   *  A paused `ask_user_question` is the one thing that refuses: `onSubmit`
   *  hands the composer's text to `answerMode.submitText` before any send
   *  routing, so a queued message dropped in here would leave the box on
   *  screen looking like a draft and answer the tool on the next Enter. */
  const editToComposer = useCallback(
    (text: string, chipFiles?: TMessage['files'], context?: QueuedMessageContext): boolean => {
      if (liveAnswerModeRef.current) {
        return false;
      }
      methods.setValue('text', text, { shouldDirty: true });
      if (chipFiles != null && chipFiles.length > 0) {
        setFiles((prev) => {
          const next = new Map(prev);
          for (const file of chipFiles) {
            if (!file.file_id) {
              continue;
            }
            next.set(file.file_id, {
              file_id: file.file_id,
              filename: file.filename,
              filepath: file.filepath,
              type: file.type ?? '',
              height: file.height,
              width: file.width,
              size: file.bytes ?? 0,
              progress: 1,
              attached: true,
              llmDeliveryPath: file.llmDeliveryPath,
              pdfGaps: file.pdfGaps,
              metadata: file.metadata,
              ...(file.source != null && { source: file.source }),
              ...(file.textPreview != null && { textPreview: file.textPreview }),
            });
          }
          return next;
        });
      }
      restoreComposerContext(context);
      textAreaRef.current?.focus();
      return true;
    },
    [methods, setFiles, restoreComposerContext, textAreaRef],
  );

  /** Read at call time, not captured: a reclaim resolves into the callback from
   *  the render it was clicked in, so the closure's `conversationId` is the OLD
   *  chat: comparing it against itself would pass while `methods` (one form,
   *  reused across conversations) writes into the chat now on screen. */
  const liveConversationIdRef = useRef(conversationId);
  liveConversationIdRef.current = conversationId;
  /** Same reason: attachments staged after the click must be seen. */
  const liveFilesRef = useRef(files);
  liveFilesRef.current = files;
  const storeFilesAtRenderRef = useRef(reasoningStore.get(filesFamily(index)));
  storeFilesAtRenderRef.current = reasoningStore.get(filesFamily(index));
  /** A reclaim can resolve after the composer unmounts (left the route, closed
   *  the pane). Its refs still hold the origin chat, so the restore would pass
   *  its checks and write into a dead form, reporting success and making the
   *  caller drop the steer, losing the text. Track mount so the restore refuses
   *  and the caller queues it instead. */
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

  /**
   * `editToComposer` for a steer whose reclaim was a round-trip: by the time it
   * resolves the composer may have moved on. Refuses (returning false, so the
   * caller re-homes the words instead of dropping them) rather than overwrite a
   * draft the user has since staged, or drop a steer into whatever chat they
   * navigated to.
   */
  const canRestoreToComposer = useCallback(
    (originConversationId: string, matching?: CanRestoreMatch): boolean => {
      if (!mountedRef.current || liveAnswerModeRef.current) {
        return false;
      }
      const liveConversationId = liveConversationIdRef.current;
      if (originConversationId !== liveConversationId) {
        return false;
      }
      const typed = methods.getValues('text') ?? '';
      if (typed.trim().length > 0 && (matching == null || typed !== matching.text)) {
        return false;
      }
      const storeFiles = reasoningStore.get(filesFamily(index));
      const currentFiles =
        storeFiles !== storeFilesAtRenderRef.current ||
        liveFilesRef.current === storeFilesAtRenderRef.current
          ? storeFiles
          : liveFilesRef.current;
      const matchesDraftFile = (key: string, file: ExtendedFile) =>
        matching != null &&
        (matching.files?.some(
          (entry) =>
            entry.file_id === key ||
            (file.file_id != null && entry.file_id === file.file_id) ||
            (file.temp_file_id != null && entry.file_id === file.temp_file_id),
        ) ??
          false);
      if (
        Array.from(currentFiles?.entries() ?? []).some(
          ([key, file]) => !matchesDraftFile(key, file),
        )
      ) {
        return false;
      }
      return !hasStagedComposerContext(reasoningStore, liveConversationId, index);
    },
    [index, methods, reasoningStore],
  );

  const restoreReclaimedSteer = useCallback(
    (
      text: string,
      steerFiles: TMessage['files'],
      context: QueuedMessageContext,
      originConversationId: string,
    ): boolean => {
      if (!canRestoreToComposer(originConversationId)) {
        return false;
      }
      /** `editToComposer` repeats the answer-mode refusal: a question can pause
       *  the run mid-reclaim, and restoring into the answer box would turn the
       *  steer into the tool's answer on the next Enter. */
      if (!editToComposer(text, steerFiles, context)) {
        return false;
      }
      settleText?.(text, originConversationId);
      if (textAreaRef.current?.style) {
        forceResize(textAreaRef.current);
      }
      if (
        persistRestoredContext &&
        ((context.quotes?.length ?? 0) > 0 ||
          (context.manualSkills?.length ?? 0) > 0 ||
          context.reasoningOverride != null)
      ) {
        const draftId = getConversationDraftId(index, originConversationId);
        setComposerContextDraft(draftId, {
          quotes: reasoningStore.get(pendingQuotesByConvoId(originConversationId)),
          manualSkills: reasoningStore.get(pendingManualSkillsByConvoId(originConversationId)),
          reasoningOverride: reasoningStore.get(
            pendingReasoningOverrideFamily(getReasoningStateKey(originConversationId, index)),
          ),
        });
      }
      return true;
    },
    [
      index,
      settleText,
      textAreaRef,
      reasoningStore,
      editToComposer,
      canRestoreToComposer,
      persistRestoredContext,
    ],
  );

  return { editToComposer, restoreReclaimedSteer, canRestoreToComposer };
}
