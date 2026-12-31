import type { KeyboardEvent } from 'react';
import {
  bindingHash,
  bindingsMatch,
  bindingFromEvent,
  NO_HOST_BINDINGS,
  isReboundSubmitChord,
  resolveComposerKeyDown,
} from '../../core/shortcuts';
import { useOptionalChatSurface } from '../../react/subagents/surface';
import { forceResize, insertTextAtCursor } from '../../core/textarea';

type FieldKeyHandler = (event: KeyboardEvent<HTMLTextAreaElement>) => void;

const isComposingKey = (event: KeyboardEvent<HTMLTextAreaElement>): boolean =>
  event.nativeEvent.isComposing || event.key === 'Process' || event.keyCode === 229;

/** The keys of the fields a decision can ask for. `onSubmit` is told whether the key is held. */
export default function useFieldKeys(onSubmit: (repeat: boolean) => void): {
  /** Of a reason or a response. */
  onTextKeyDown: FieldKeyHandler;
  /** Of the arguments of a call. */
  onEditKeyDown: FieldKeyHandler;
} {
  const chatSurface = useOptionalChatSurface();
  const enterToSend = chatSurface?.enterToSend ?? false;
  const { shortcutsEnabled, submitOverride, yieldedChords } =
    chatSurface?.composerBindings ?? NO_HOST_BINDINGS;

  /** The reason and response fields are prose, so they follow the composer's
   *  Enter table, Enter-to-send included. */
  const onTextKeyDown: FieldKeyHandler = (e) => {
    const isComposing = isComposingKey(e);
    if (!isComposing && isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      onSubmit(e.repeat);
      return;
    }
    const action = resolveComposerKeyDown(e.nativeEvent, {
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
      forceResize(e.currentTarget);
      return;
    }
    if (action === 'submit') {
      onSubmit(e.repeat);
    }
  };

  /** The edit field holds JSON or a command, where plain Enter is always a newline. The
   *  submit chord is the composer's: Ctrl/Cmd+Enter by default, the rebound
   *  chord when one is set, and none while shortcuts are off or unbound. */
  const onEditKeyDown: FieldKeyHandler = (e) => {
    if (isComposingKey(e)) {
      return;
    }
    if (isReboundSubmitChord(e.nativeEvent, { shortcutsEnabled, submitOverride })) {
      e.preventDefault();
      onSubmit(e.repeat);
      return;
    }
    const binding = bindingFromEvent(e.nativeEvent);
    if (binding == null || binding.key !== 'Enter' || yieldedChords.has(bindingHash(binding))) {
      return;
    }
    const isPlainEnter = !binding.ctrl && !binding.meta && !binding.alt && !binding.shift;
    const isSubmitChord =
      submitOverride === undefined
        ? (binding.ctrl || binding.meta) && !binding.shift && !binding.alt
        : !isPlainEnter && bindingsMatch(binding, submitOverride);
    if (!isSubmitChord) {
      return;
    }
    e.preventDefault();
    onSubmit(e.repeat);
  };

  return { onTextKeyDown, onEditKeyDown };
}
