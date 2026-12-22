import { useCallback } from 'react';
import { isReboundSubmitChord, resolveComposerKeyDown } from '@librechat/chat';
import type { KeyboardEvent } from 'react';
import useComposerBindings from './useComposerBindings';
import { insertTextAtCursor } from '~/utils';

/** The form closes on submit and focus returns to the composer while the key may still be down,
 *  so its auto-repeat is swallowed until the next fresh key press. */
function swallowRepeats(key: string) {
  const swallow = (event: globalThis.KeyboardEvent) => {
    if (event.key === key && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    window.removeEventListener('keydown', swallow, true);
  };
  window.addEventListener('keydown', swallow, true);
}

/** Submits the surrounding form from a textarea by the composer's Enter table, so Enter-to-send,
 *  a rebound submit chord and IME composition behave there as they do in the chat input. */
export default function useEnterSubmit(enterToSend: boolean) {
  const { shortcutsEnabled, submitOverride, yieldedChords } = useComposerBindings();

  return useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const isComposing = e.nativeEvent.isComposing || e.key === 'Process' || e.keyCode === 229;
      const action =
        !isComposing && isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })
          ? 'submit'
          : resolveComposerKeyDown(e.nativeEvent, {
              isComposing,
              isSubmitting: false,
              allowSubmitWhileGenerating: false,
              hasDuringRunModifier: false,
              shortcutsEnabled,
              enterToSend,
              submitOverride,
              yieldedChords,
            });
      if (action === 'none') {
        return;
      }
      e.preventDefault();
      if (action === 'newline') {
        insertTextAtCursor(e.currentTarget, '\n');
        return;
      }
      /* A held key that opened the form must not submit it too. */
      if (action === 'submit' && !e.repeat) {
        swallowRepeats(e.key);
        e.currentTarget.form?.requestSubmit();
      }
    },
    [enterToSend, shortcutsEnabled, submitOverride, yieldedChords],
  );
}
