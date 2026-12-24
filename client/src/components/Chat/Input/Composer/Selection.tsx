import { memo, useRef, useCallback } from 'react';
import { useToastContext } from '@librechat/client';
import { SelectionMenu } from '@librechat/chat/components';
import type { Dictation } from '~/hooks/Input/useDictation';
import { useShortcutAriaKey } from '~/hooks/useKeyboardShortcuts';
import useAskBeside from '~/hooks/Chat/useAskBeside';

type SelectionProps = {
  index: number;
  conversationId: string;
  dictation: Pick<Dictation, 'start' | 'unavailable'>;
  /** Whether a take can begin now: speech to text is on, the composer takes it, none is running. */
  canDictate: boolean;
  /** Whether a side chat can be made from this conversation. */
  canAskBeside: boolean;
  isSubmitting: boolean;
  onFocusComposer: () => void;
};

/**
 * The menu for text selected in the chat, given what this composer can do with it. It draws
 * with every render of the composer, and the menu under it does not: during a take only
 * `dictation` changes, which is read when the microphone is pressed.
 */
function Selection({
  index,
  conversationId,
  dictation,
  canDictate,
  canAskBeside,
  isSubmitting,
  onFocusComposer,
}: SelectionProps) {
  const { showToast } = useToastContext();
  const askBeside = useAskBeside({
    index,
    conversationId,
    isSubmitting,
    enabled: canAskBeside,
  });
  const shortcut = useShortcutAriaKey('focusSelection');
  const latest = useRef(dictation);
  latest.current = dictation;

  const dictate = useCallback(() => {
    const { start, unavailable } = latest.current;
    if (unavailable != null) {
      showToast({ message: unavailable, status: 'warning' });
      return;
    }
    start();
  }, [showToast]);

  return (
    <SelectionMenu
      index={index}
      conversationId={conversationId}
      shortcut={shortcut ?? ''}
      onFocusComposer={onFocusComposer}
      onAskBeside={askBeside}
      onDictate={canDictate ? dictate : undefined}
    />
  );
}

export default memo(Selection);
