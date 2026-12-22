import { useCallback } from 'react';
import { useSetRecoilState } from 'recoil';
import { composerTextareaId } from '~/common';
import store from '~/store';

/**
 * Puts text into the composer at the caret, on a line of its own if something is written there, and
 * gives it the focus. It never sends it, whatever the person has chosen for prompts.
 */
export default function useStageText(index: number): (text: string) => void {
  const stage = useSetRecoilState(store.activePromptByIndex(index));
  return useCallback(
    (text) => {
      const composer = document.getElementById(composerTextareaId(index));
      const written = composer instanceof HTMLTextAreaElement ? composer.value.trim() : '';
      stage(written ? `\n${text}` : text);
    },
    [stage, index],
  );
}
