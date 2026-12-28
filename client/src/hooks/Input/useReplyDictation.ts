import { useMemo, useCallback } from 'react';
import type { ReplyField } from '@librechat/chat/components';
import type { Dictation, DictationField } from './useDictation';
import type { TAskFunction } from '~/common';
import useDictation from './useDictation';

/**
 * The composer's dictation, for the field a reply to a quoted passage is written in. The words
 * stay in that field until the person adds them, also with Auto Send Text on, and the shortcut
 * is left to the composer, since the field answers it itself while it has the focus.
 */
export default function useReplyDictation({ read, write, submit }: ReplyField): Dictation {
  const methods = useMemo<DictationField>(
    () => ({
      getValues: read,
      setValue: (_name, text) => write(text),
      reset: ({ text }) => write(text),
    }),
    [read, write],
  );
  const ask = useCallback<TAskFunction>(({ text }) => (submit(text) ? undefined : false), [submit]);
  return useDictation({
    ask,
    methods,
    shortcut: false,
    autoSendText: -1,
    speechToText: true,
    isSubmitting: false,
  });
}
