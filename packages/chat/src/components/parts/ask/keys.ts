import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MutableRefObject, RefObject } from 'react';
import { isReboundSubmitChord, resolveComposerKeyDown } from '../../../core';
import { useOptionalChatSurface } from '../../../react/subagents/surface';
import { forceResize, insertTextAtCursor } from '../../../core/textarea';
import { NO_HOST_BINDINGS } from '../../../core/shortcuts';

/** What a question takes from the message field while it stands on it as one box. */
export interface AskJoin {
  /** What is typed there. */
  text: string;
  /** The choice the keys of the message field are on. */
  selected: number | null;
  listRef: RefObject<HTMLDivElement>;
  optionRefs: MutableRefObject<(HTMLButtonElement | null)[]>;
  /** Back to the chat. */
  onBack: () => void;
  onPick: (index: number) => void;
  /** Shows another one of several questions. */
  goTo?: (index: number) => void;
  /** Takes the answer to one of several as it is: the next question, or all of them are sent. */
  onConfirm?: () => void;
  onKeyDown: (event: KeyboardEvent) => void;
}

/** The answer field of a question. A new one mounts with its text already in it, and a browser
 *  puts the cursor before that. */
export function useAnswerRef(id?: string): RefObject<HTMLTextAreaElement> {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = ref.current;
    if (field != null && field.value !== '') {
      field.setSelectionRange(field.value.length, field.value.length);
    }
  }, [id]);
  return ref;
}

/**
 * The keys of a card's own answer field. They follow the composer's Enter table, so the person's
 * Enter-to-send preference and any rebound submit chord apply here too. The run is paused on this
 * question rather than generating, so it resolves as idle: Ctrl/Cmd+Enter must confirm the answer,
 * not reach the during-run steer and queue actions. A held Enter confirms once, so it never runs
 * on through the next question.
 */
export default function useAnswerKeys(
  onConfirm: () => void,
  /** What Enter does where no chat says it. */
  fallback = false,
): (event: KeyboardEvent<HTMLTextAreaElement>) => void {
  const surface = useOptionalChatSurface();
  const enterToSend = surface?.enterToSend ?? fallback;
  const { shortcutsEnabled, submitOverride, yieldedChords } =
    surface?.composerBindings ?? NO_HOST_BINDINGS;
  return (event) => {
    const { nativeEvent: native, repeat } = event;
    const isComposing = native.isComposing || event.key === 'Process' || event.keyCode === 229;
    const confirm = () => {
      if (!repeat) onConfirm();
    };
    if (!isComposing && isReboundSubmitChord(native, { shortcutsEnabled, submitOverride })) {
      event.preventDefault();
      confirm();
      return;
    }
    const action = resolveComposerKeyDown(native, {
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
    event.preventDefault();
    if (action === 'newline') {
      insertTextAtCursor(event.currentTarget, '\n');
      forceResize(event.currentTarget);
      return;
    }
    if (action === 'submit') {
      confirm();
    }
  };
}
