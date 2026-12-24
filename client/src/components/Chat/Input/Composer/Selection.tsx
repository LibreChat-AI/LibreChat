import { memo } from 'react';
import { SelectionMenu } from '@librechat/chat/components';
import { useShortcutAriaKey } from '~/hooks/useKeyboardShortcuts';
import useReplyDictation from '~/hooks/Input/useReplyDictation';
import useAskBeside from '~/hooks/Chat/useAskBeside';

type SelectionProps = {
  index: number;
  conversationId: string;
  /** Whether replies can be dictated: speech to text is on, and the composer can be written in. */
  canSpeak: boolean;
  /** Whether a take can begin now: the composer has none of its own running. */
  canDictate: boolean;
  /** Whether a side chat can be made from this conversation. */
  canAskBeside: boolean;
  isSubmitting: boolean;
  onFocusComposer: () => void;
};

/**
 * The menu for text selected in the chat, given what this composer can do with it. It draws
 * with every render of the composer, and the menu under it does not. A reply is dictated with
 * the composer's own dictation, run by the field it is written in.
 */
function Selection({
  index,
  conversationId,
  canSpeak,
  canDictate,
  canAskBeside,
  isSubmitting,
  onFocusComposer,
}: SelectionProps) {
  const askBeside = useAskBeside({
    index,
    conversationId,
    isSubmitting,
    enabled: canAskBeside,
  });
  const shortcut = useShortcutAriaKey('focusSelection');

  return (
    <SelectionMenu
      index={index}
      conversationId={conversationId}
      shortcut={shortcut ?? ''}
      onFocusComposer={onFocusComposer}
      onAskBeside={askBeside}
      canDictate={canSpeak && canDictate}
      useDictation={canSpeak ? useReplyDictation : undefined}
    />
  );
}

export default memo(Selection);
