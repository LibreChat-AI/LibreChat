import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { isReboundSubmitChord, resolveComposerKeyDown } from '@librechat/chat';
import type { KeyboardEvent } from 'react';
import useComposerBindings from './useComposerBindings';
import { insertTextAtCursor } from '~/utils';
import store from '~/store';

/** Submits the surrounding form from a textarea by the composer's Enter table, so Enter-to-send,
 *  a rebound submit chord and IME composition behave there as they do in the chat input. */
export default function useEnterSubmit() {
  const enterToSend = useRecoilValue(store.enterToSend);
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
        e.currentTarget.form?.requestSubmit();
      }
    },
    [enterToSend, shortcutsEnabled, submitOverride, yieldedChords],
  );
}
