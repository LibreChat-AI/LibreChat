import { useEffect, useRef, useState } from 'react';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { mergeReturnedDraftText } from '@librechat/chat';
import {
  returnedDraftFamily,
  getReasoningStateKey,
  pendingQuotesByConvoId,
  pendingManualSkillsByConvoId,
  pendingReasoningOverrideFamily,
} from '@librechat/chat/react';
import type { ComposerRestore } from './useComposerRestore';
import type { useChatFormContext } from '~/Providers';
import {
  forceResize,
  watchDraftDiscard,
  getConversationDraftId,
  getComposerContextDraft,
  setComposerContextDraft,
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
  settleText,
}: {
  index: number;
  isSubmitting: boolean;
  conversationId: string;
  methods: ReturnType<typeof useChatFormContext>;
  textAreaRef: React.RefObject<HTMLTextAreaElement>;
  editToComposer: ComposerRestore['editToComposer'];
  settleText?: (text: string, targetConversationId?: string | null) => void;
}): void {
  const store = useStore();
  const { saveDrafts, isTemporary } = useChatSettings();
  const temporary = index === 0 && isTemporary;
  const stateKey = getReasoningStateKey(conversationId, index);
  const draftId = getConversationDraftId(index, conversationId);
  const [draft, setDraft] = useAtom(returnedDraftFamily(stateKey));
  const quotes = useAtomValue(pendingQuotesByConvoId(conversationId));
  const manualSkills = useAtomValue(pendingManualSkillsByConvoId(conversationId));
  const reasoningOverride = useAtomValue(pendingReasoningOverrideFamily(stateKey));
  const hydratedRef = useRef<string | null>(null);
  const prevSubmittingRef = useRef(isSubmitting);

  const [landed, setLanded] = useState<string | null>(null);

  useEffect(
    () =>
      watchDraftDiscard((id) => {
        if (id === index || id === draftId) setComposerContextDraft(draftId, {});
      }),
    [index, draftId],
  );

  useEffect(() => {
    if (isSubmitting || !saveDrafts || temporary || hydratedRef.current === draftId) {
      return;
    }
    const stored = getComposerContextDraft(draftId);
    hydratedRef.current = draftId;
    if (stored == null) {
      return;
    }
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
    if (draft == null || isSubmitting) {
      return;
    }
    const { text, files, ...context } = draft;
    const typed = methods.getValues('text') ?? '';
    const merged = mergeReturnedDraftText(text, typed);
    if (!editToComposer(merged, files, context)) {
      return;
    }
    setDraft(null);
    setLanded(merged);
  }, [draft, isSubmitting, methods, editToComposer, setDraft]);

  useEffect(() => {
    const startedRun = !prevSubmittingRef.current && isSubmitting;
    prevSubmittingRef.current = isSubmitting;
    if (!saveDrafts || temporary || hydratedRef.current !== draftId) {
      return;
    }
    if ((isSubmitting && !startedRun) || (draft != null && !startedRun)) {
      return;
    }
    if (!startedRun && getComposerContextDraft(draftId) == null) {
      return;
    }
    setComposerContextDraft(draftId, {
      quotes: store.get(pendingQuotesByConvoId(conversationId)),
      manualSkills: store.get(pendingManualSkillsByConvoId(conversationId)),
      reasoningOverride: store.get(pendingReasoningOverrideFamily(stateKey)),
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
