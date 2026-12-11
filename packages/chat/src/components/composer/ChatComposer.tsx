import { useLayoutEffect, useRef, useState } from 'react';
import { atom, useAtom } from 'jotai';
import { Composer, useLocalize } from '@librechat/client';
import type { ComposerStopProps } from '@librechat/client';
import type { ReactElement } from 'react';
import { isSubmittableMessage } from '../../core/turns/draft';
import { resolveComposerKeyDown } from '../../core/shortcuts';

const yieldedChords: ReadonlySet<string> = new Set();

export type ChatComposerProps = {
  /** Whether the selected target and conversation can accept a turn. */
  ready: boolean;
  enterToSend?: boolean;
  /** Return true when the turn is accepted. A rejected turn keeps its draft. */
  onSend: (text: string) => Promise<boolean>;
  /** Stops the running turn; with nothing typed, the send control becomes Stop. */
  onStop?: () => void;
};

/** Owns the draft and submit interaction; the caller owns the turn and stream. */
export function ChatComposer({
  ready,
  enterToSend = true,
  onSend,
  onStop,
}: ChatComposerProps): ReactElement {
  const localize = useLocalize();
  const [draft] = useState(() => atom({ text: '', pending: false, failed: false }));
  const [state, set] = useAtom(draft);
  const active = useRef(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number>();
  useLayoutEffect(() => {
    const position = caret.current;
    if (position === undefined) return;
    caret.current = undefined;
    field.current?.setSelectionRange(position, position);
  }, [state.text]);
  const canSubmit = ready && !state.pending && isSubmittableMessage(state.text);
  const stopProps: ComposerStopProps = onStop
    ? { onStop, stopLabel: localize('com_nav_stop_generating') }
    : {};

  async function send() {
    if (!canSubmit || active.current) return;
    active.current = true;
    const { text } = state;
    /* The field empties as the turn starts, so Stop can take Send's place while it runs; a
       rejected turn puts the draft back. */
    set({ text: '', pending: true, failed: false });
    try {
      const accepted = await onSend(text);
      set({ text: accepted ? '' : text, pending: false, failed: !accepted });
    } catch {
      set({ text, pending: false, failed: true });
    } finally {
      active.current = false;
    }
  }

  return (
    <>
      <Composer
        ref={field}
        value={state.text}
        onChange={(text) => set({ ...state, text, failed: false })}
        onSubmit={() => void send()}
        canSubmit={canSubmit}
        readOnly={state.pending}
        resolveKeyVerdict={(event, isComposing) => {
          const action = resolveComposerKeyDown(event, {
            isComposing,
            isSubmitting: state.pending,
            allowSubmitWhileGenerating: false,
            hasDuringRunModifier: false,
            shortcutsEnabled: false,
            enterToSend,
            submitOverride: undefined,
            yieldedChords,
          });
          if (action === 'newline' && (event.ctrlKey || event.metaKey)) {
            const { selectionStart, selectionEnd, value } = event.currentTarget;
            const text = `${value.slice(0, selectionStart)}\n${value.slice(selectionEnd)}`;
            if (text === value) {
              event.currentTarget.setSelectionRange(selectionStart + 1, selectionStart + 1);
            } else {
              caret.current = selectionStart + 1;
              set({ ...state, text, failed: false });
            }
            return 'block';
          }
          if (action === 'submit' || action === 'newline' || action === 'block') return action;
          return 'none';
        }}
        ariaLabel={localize('com_ui_message_input')}
        submitLabel={localize('com_nav_send_message')}
        {...stopProps}
      />
      {state.failed && (
        <p className="text-status-error px-3 pt-2 text-sm" role="alert">
          {localize('com_ui_composer_send_failed')}
        </p>
      )}
    </>
  );
}
