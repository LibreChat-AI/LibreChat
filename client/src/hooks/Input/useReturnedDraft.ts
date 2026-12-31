import { useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { mergeQueuedMessages, mergeReturnedDraftText } from '@librechat/chat';
import {
  filesFamily,
  SIDE_CHAT_PANE,
  heldSendFamily,
  returnedDraftFamily,
  parkInterruptedDraft,
  getReasoningStateKey,
  queuedMessagesByConvoId,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { ComposerRestore } from './useComposerRestore';
import type { useChatFormContext } from '~/Providers';
import {
  getDraft,
  forceResize,
  getFilesDraft,
  setFilesDraft,
  getParkedDrafts,
  setParkedDrafts,
  isParkedDraftRow,
  watchDraftDiscard,
  persistParkedDraft,
  setDraft as saveDraft,
  mayClearComposerDrafts,
  getConversationDraftId,
  getComposerContextDraft,
  setComposerContextDraft,
  isFilesDraftOwnedByThisTab,
} from '~/utils';
import { useChatSettings } from '~/Providers/ChatSettingsContext';

/**
 * Puts a message a plugin kept back into the box it was written in, with its files, quotes and
 * skills. What was typed meanwhile stays, after it. Waits while the send is still ending, and in
 * another chat until this one is open again.
 *
 * Call it after `useAutoSave`, which restores the chat's own draft as the send ends.
 */
export default function useReturnedDraft({
  index,
  methods,
  textAreaRef,
  isSubmitting,
  conversationId,
  editToComposer,
  canRestoreToComposer,
  answerModeActive = false,
  conversationTemporary = false,
  settleText,
}: {
  index: number;
  isSubmitting: boolean;
  conversationId: string;
  methods: ReturnType<typeof useChatFormContext>;
  textAreaRef: React.RefObject<HTMLTextAreaElement>;
  editToComposer: ComposerRestore['editToComposer'];
  canRestoreToComposer: ComposerRestore['canRestoreToComposer'];
  answerModeActive?: boolean;
  conversationTemporary?: boolean;
  settleText?: (text: string, targetConversationId?: string | null) => void;
}): void {
  const store = useStore();
  const { saveDrafts, isTemporary } = useChatSettings();
  const tracksParked = index === 0 || index === SIDE_CHAT_PANE;
  const temporary = (index === 0 && isTemporary) || conversationTemporary;
  const stateKey = getReasoningStateKey(conversationId, index);
  const draftId = getConversationDraftId(index, conversationId);
  const [draft, setDraft] = useAtom(returnedDraftFamily(stateKey));
  const queued = useAtomValue(queuedMessagesByConvoId(conversationId));
  const quotes = useAtomValue(pendingQuotesByConvoId(conversationId));
  const manualSkills = useAtomValue(pendingManualSkillsByConvoId(conversationId));
  const reasoningOverride = useAtomValue(pendingReasoningOverrideFamily(stateKey));
  const hydratedRef = useRef<string | null>(null);
  const parkedHydratedRef = useRef<string | null>(null);
  const seenParkedRef = useRef<{ draftId: string; ids: Set<string> }>({
    draftId: '',
    ids: new Set(),
  });
  const trackingRef = useRef<string | null>(null);
  const prevSubmittingRef = useRef(isSubmitting);

  const [landed, setLanded] = useState<string | null>(null);

  useEffect(
    () =>
      watchDraftDiscard((id) => {
        if (id === index || id === draftId) {
          if (trackingRef.current === draftId) trackingRef.current = null;
          setComposerContextDraft(draftId, {});
        }
      }),
    [index, draftId],
  );

  /** Runs before session-storage hydration so live staged context seen here was set by the user,
   *  never self-hydrated from this same interrupted draft. */
  useEffect(() => {
    if (draft == null || isSubmitting || answerModeActive) {
      return;
    }
    const { text, files, interrupted, messageId, ...context } = draft;
    const typed = methods.getValues('text') ?? '';
    if (interrupted && !canRestoreToComposer(conversationId, { text, files })) {
      const held = store.get(heldSendFamily(stateKey));
      const matchesHeld =
        held != null &&
        held.retry.kind === 'send' &&
        (messageId == null || held.refusal != null || held.failedTurn?.messageId === messageId);
      if (matchesHeld) {
        store.set(heldSendFamily(stateKey), null);
      }
      const parked = parkInterruptedDraft(store, conversationId, draft, {
        id: messageId,
        refusal: matchesHeld ? held?.refusal : undefined,
      });
      if (parked != null && tracksParked && saveDrafts && !temporary) {
        persistParkedDraft(draftId, parked);
      }
      if (saveDrafts && !temporary) {
        const storedContext = getComposerContextDraft(draftId);
        if (storedContext != null) {
          const parkedQuotes = new Set(context.quotes ?? []);
          const parkedSkills = new Set(context.manualSkills ?? []);
          const sameReasoning =
            context.reasoningOverride != null &&
            storedContext.reasoningOverride != null &&
            (storedContext.reasoningOverride === context.reasoningOverride ||
              (typeof storedContext.reasoningOverride === 'object' &&
                typeof context.reasoningOverride === 'object' &&
                storedContext.reasoningOverride.key === context.reasoningOverride.key &&
                storedContext.reasoningOverride.value === context.reasoningOverride.value));
          setComposerContextDraft(draftId, {
            quotes: storedContext.quotes?.filter((quote) => !parkedQuotes.has(quote)),
            manualSkills: storedContext.manualSkills?.filter((skill) => !parkedSkills.has(skill)),
            reasoningOverride: sameReasoning ? undefined : storedContext.reasoningOverride,
          });
        }
        if (mayClearComposerDrafts(draftId)) {
          if (text !== '' && getDraft(draftId) === text && typed !== text) {
            saveDraft({ id: draftId, value: typed });
          }
          const returnedIds = new Set(
            (files ?? []).map((file) => file.file_id).filter(Boolean) as string[],
          );
          if (returnedIds.size > 0) {
            const storedFiles = getFilesDraft(draftId);
            const liveIds = new Set<string>();
            store.get(filesFamily(index)).forEach((file, key) => {
              liveIds.add(key);
              if (file.file_id) liveIds.add(file.file_id);
              if (file.temp_file_id) liveIds.add(file.temp_file_id);
            });
            const nextFileIds = storedFiles.fileIds.filter(
              (id) => !returnedIds.has(id) || liveIds.has(id),
            );
            if (
              isFilesDraftOwnedByThisTab(storedFiles) &&
              nextFileIds.length !== storedFiles.fileIds.length
            ) {
              const nextSet = new Set(nextFileIds);
              setFilesDraft(draftId, {
                ...storedFiles,
                fileIds: nextFileIds,
                pastedTextIds: storedFiles.pastedTextIds?.filter((id) => nextSet.has(id)),
              });
            }
          }
        }
      }
      setDraft(null);
      return;
    }
    const merged = mergeReturnedDraftText(text, typed);
    if (!editToComposer(merged, files, context)) {
      return;
    }
    trackingRef.current = draftId;
    setDraft(null);
    setLanded(merged);
  }, [
    draft,
    draftId,
    stateKey,
    conversationId,
    isSubmitting,
    answerModeActive,
    saveDrafts,
    temporary,
    methods,
    editToComposer,
    canRestoreToComposer,
    setDraft,
    store,
    index,
    tracksParked,
  ]);

  useEffect(() => {
    if (!tracksParked || !saveDrafts || temporary || parkedHydratedRef.current === draftId) {
      return;
    }
    const parked = getParkedDrafts(draftId);
    parkedHydratedRef.current = draftId;
    if (parked.length > 0) {
      store.set(queuedMessagesByConvoId(conversationId), (prev) => {
        const existingIds = new Set(prev.map((row) => row.id));
        const additions = parked.filter((row) => !existingIds.has(row.id));
        return additions.length > 0 ? mergeQueuedMessages(prev, additions) : prev;
      });
    }
  }, [tracksParked, draftId, conversationId, saveDrafts, temporary, store]);

  useEffect(() => {
    if (isSubmitting || !saveDrafts || temporary || hydratedRef.current === draftId) {
      return;
    }
    const stored = getComposerContextDraft(draftId);
    hydratedRef.current = draftId;
    if (stored == null) {
      return;
    }
    trackingRef.current = draftId;
    if (stored.quotes?.length) {
      store.set(pendingQuotesByConvoId(conversationId), (prev) => [
        ...new Set([...stored.quotes!, ...prev]),
      ]);
    }
    if (stored.manualSkills?.length) {
      store.set(pendingManualSkillsByConvoId(conversationId), (prev) => [
        ...new Set([...stored.manualSkills!, ...prev]),
      ]);
    }
    if (stored.reasoningOverride != null) {
      store.set(
        pendingReasoningOverrideFamily(stateKey),
        (current) => current ?? stored.reasoningOverride,
      );
    }
  }, [draftId, conversationId, stateKey, isSubmitting, saveDrafts, temporary, store]);

  useEffect(() => {
    if (!tracksParked) {
      return;
    }
    const liveQueued = store.get(queuedMessagesByConvoId(conversationId));
    const liveIds = new Set(liveQueued.filter(isParkedDraftRow).map((row) => row.id));
    if (seenParkedRef.current.draftId !== draftId) {
      seenParkedRef.current = { draftId, ids: new Set(liveIds) };
    }
    const removedIds = Array.from(seenParkedRef.current.ids).filter((id) => !liveIds.has(id));
    seenParkedRef.current = { draftId, ids: liveIds };

    if (saveDrafts && !temporary) {
      if (parkedHydratedRef.current !== draftId) {
        return;
      }
      if (liveIds.size > 0 || getParkedDrafts(draftId).length > 0) {
        setParkedDrafts(draftId, liveQueued);
      }
      return;
    }
    if (removedIds.length > 0) {
      const stored = getParkedDrafts(draftId);
      if (stored.length > 0) {
        const removed = new Set(removedIds);
        setParkedDrafts(
          draftId,
          stored.filter((row) => !removed.has(row.id)),
        );
      }
    }
  }, [tracksParked, store, draftId, conversationId, saveDrafts, temporary, queued]);

  useEffect(() => {
    const startedRun = !prevSubmittingRef.current && isSubmitting;
    prevSubmittingRef.current = isSubmitting;
    if (!saveDrafts || temporary || hydratedRef.current !== draftId) {
      return;
    }
    if ((isSubmitting && !startedRun) || (draft != null && !startedRun)) {
      return;
    }
    if (trackingRef.current !== draftId && getComposerContextDraft(draftId) == null) {
      return;
    }
    const nextQuotes = store.get(pendingQuotesByConvoId(conversationId));
    const nextSkills = store.get(pendingManualSkillsByConvoId(conversationId));
    const nextReasoning = store.get(pendingReasoningOverrideFamily(stateKey));
    if (startedRun && nextQuotes.length === 0 && nextSkills.length === 0 && nextReasoning == null) {
      trackingRef.current = null;
    }
    setComposerContextDraft(draftId, {
      quotes: nextQuotes,
      manualSkills: nextSkills,
      reasoningOverride: nextReasoning,
    });
  }, [
    store,
    draft,
    draftId,
    conversationId,
    stateKey,
    isSubmitting,
    saveDrafts,
    temporary,
    quotes,
    manualSkills,
    reasoningOverride,
  ]);

  /** A value set from code raises no event, and the saved draft follows events. One render later:
   *  as a send ends, the box still saves under the send's key, not yet under the chat's. */
  useEffect(() => {
    if (landed == null) return;
    setLanded(null);
    if (settleText) settleText(landed);
    const textArea = textAreaRef.current;
    if (textArea) {
      if (!settleText) textArea.dispatchEvent(new Event('input', { bubbles: true }));
      forceResize(textArea);
    }
  }, [landed, settleText, textAreaRef]);
}
