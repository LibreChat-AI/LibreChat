import { useEffect, useState } from 'react';
import { useAtom } from 'jotai';
import { getReasoningStateKey, returnedDraftFamily } from '@librechat/chat/react';
import type { ComposerRestore } from './useComposerRestore';
import type { useChatFormContext } from '~/Providers';
import { forceResize } from '~/utils';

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
}: {
  index: number;
  isSubmitting: boolean;
  conversationId: string;
  methods: ReturnType<typeof useChatFormContext>;
  textAreaRef: React.RefObject<HTMLTextAreaElement>;
  editToComposer: ComposerRestore['editToComposer'];
}): void {
  const [draft, setDraft] = useAtom(
    returnedDraftFamily(getReasoningStateKey(conversationId, index)),
  );

  const [landed, setLanded] = useState(false);

  useEffect(() => {
    if (draft == null || isSubmitting) {
      return;
    }
    const { text, files, ...context } = draft;
    const typed = methods.getValues('text') ?? '';
    const known = typed.trim() === '' || typed === text;
    if (!editToComposer(known ? text : `${text}\n\n${typed}`, files, context)) {
      return;
    }
    setDraft(null);
    setLanded(true);
  }, [draft, isSubmitting, methods, editToComposer, setDraft]);

  /** A value set from code raises no event, and the saved draft follows events. One render later:
   *  as a send ends, the box still saves under the send's key, not yet under the chat's. */
  useEffect(() => {
    if (!landed) {
      return;
    }
    setLanded(false);
    const textArea = textAreaRef.current;
    if (textArea) {
      textArea.dispatchEvent(new Event('input', { bubbles: true }));
      forceResize(textArea);
    }
  }, [landed, textAreaRef]);
}
