import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Composer, useLocalize } from '@librechat/client';
import type { ComposerStopProps } from '@librechat/client';
import type { ReactElement } from 'react';
import type { ChatFailureCause } from '../../core/errors/cause';
import type { ChatMentionSource } from '../../react/mentions';
import type { ComposerDraft } from './draft';
import { isSubmittableMessage } from '../../core/turns/draft';
import { resolveComposerKeyDown } from '../../core/shortcuts';
import { causeKeys } from '../../core/errors/cause';
import { useMentionField } from './mentions/field';
import { MentionList } from './mentions/List';
import { createDraft } from './draft';

const yieldedChords: ReadonlySet<string> = new Set();

/** What came of a turn. With a `cause`, the reader is told that in place of a general failure. */
export type ChatSendOutcome = { accepted: boolean; cause?: ChatFailureCause };

export type ChatComposerProps = {
  /** Whether the selected target and conversation can accept a turn. */
  ready: boolean;
  enterToSend?: boolean;
  /** What an `@` typed in the message offers. Without sources it is ordinary text. */
  mentions?: readonly ChatMentionSource[];
  /** Shown while the field is empty. The field keeps its own accessible name. */
  placeholder?: string;
  /** Return true, or `accepted: true`, when the turn is accepted. A rejected turn keeps its draft. */
  onSend: (text: string) => Promise<boolean | ChatSendOutcome>;
  /** Stops the running turn; with nothing typed, the send control becomes Stop. */
  onStop?: () => void;
  /** Holds the unsent text, for one that outlives the field. Absent, it lives with the field. */
  draft?: ComposerDraft;
  /** Takes the focus, then calls `onFocused`. */
  focus?: boolean;
  onFocused?: () => void;
};

/** Owns the draft and submit interaction; the caller owns the turn and stream. */
export function ChatComposer({
  ready,
  enterToSend = true,
  mentions,
  placeholder,
  onSend,
  onStop,
  draft: held,
  focus = false,
  onFocused,
}: ChatComposerProps): ReactElement {
  const localize = useLocalize();
  const [own] = useState(createDraft);
  const draft = held ?? own;
  const text = useSyncExternalStore(draft.subscribe, draft.getText, draft.getText);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<Omit<ChatSendOutcome, 'accepted'>>();
  const active = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number>();
  useLayoutEffect(() => {
    const position = caret.current;
    if (position === undefined) return;
    caret.current = undefined;
    field.current?.setSelectionRange(position, position);
  }, [text]);
  useEffect(() => {
    if (focus) {
      field.current?.focus();
      onFocused?.();
    }
  }, [focus, onFocused]);
  const canSubmit = ready && !pending && isSubmittableMessage(text);
  const mention = useMentionField({
    field,
    sources: mentions,
    text,
    disabled: pending,
    enterToSend,
    submit: () => void send(),
    replace,
  });
  const stopProps: ComposerStopProps = onStop
    ? { onStop, stopLabel: localize('com_nav_stop_generating') }
    : {};

  async function send() {
    if (!canSubmit || active.current) return;
    active.current = true;
    const sent = draft.take();
    /* The field empties as the turn starts, so Stop can take Send's place while it runs; a
       rejected turn puts the draft back. */
    setPending(true);
    setFailed(undefined);
    let outcome: ChatSendOutcome = { accepted: false };
    try {
      const answer = await onSend(sent.text);
      outcome = typeof answer === 'boolean' ? { accepted: answer } : answer;
    } catch {
      /* A host's own handler can throw before it returns its promise too. */
    }
    const { accepted, cause } = outcome;
    sent.settle(accepted);
    setPending(false);
    setFailed(accepted ? undefined : { cause });
    active.current = false;
  }

  function write(next: string) {
    draft.setText(next);
    setFailed(undefined);
  }

  /** Writes over a stretch of the text, as one step to undo where the browser can. */
  function replace(start: number, end: number, insert: string) {
    const element = field.current;
    /* What a pick runs may have put another text here. */
    if (!element || draft.getText() !== text || (start === end && !insert)) return;
    element.focus();
    element.setSelectionRange(start, end);
    const command = insert ? 'insertText' : 'delete';
    if (
      typeof document.execCommand === 'function' &&
      document.execCommand(command, false, insert)
    ) {
      return;
    }
    caret.current = start + insert.length;
    write(text.slice(0, start) + insert + text.slice(end));
  }

  return (
    <>
      <Composer
        ref={field}
        value={text}
        onChange={(next) => {
          mention.onEdit(next);
          write(next);
        }}
        field={mention.attributes}
        popover={mention.list && <MentionList list={mention.list} />}
        onSubmit={() => void send()}
        canSubmit={canSubmit}
        readOnly={pending}
        resolveKeyVerdict={(event, isComposing) => {
          if (mention.onKey(event, isComposing)) return 'block';
          const action = resolveComposerKeyDown(event, {
            isComposing,
            isSubmitting: pending,
            allowSubmitWhileGenerating: false,
            hasDuringRunModifier: false,
            shortcutsEnabled: false,
            enterToSend,
            submitOverride: undefined,
            yieldedChords,
          });
          if (action === 'newline' && (event.ctrlKey || event.metaKey)) {
            const { selectionStart, selectionEnd, value } = event.currentTarget;
            const next = `${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`;
            if (next === value) {
              event.currentTarget.setSelectionRange(selectionStart + 1, selectionStart + 1);
            } else {
              caret.current = selectionStart + 1;
              write(next);
            }
            return 'block';
          }
          if (action === 'submit' || action === 'newline' || action === 'block') return action;
          return 'none';
        }}
        ariaLabel={localize('com_ui_message_input')}
        placeholder={placeholder}
        submitLabel={localize('com_nav_send_message')}
        {...stopProps}
      />
      {failed && (
        <p className="text-status-error px-3 pt-2 text-sm" role="alert">
          {localize(failed.cause ? causeKeys[failed.cause] : 'com_ui_composer_send_failed')}
        </p>
      )}
    </>
  );
}
