import { useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import useLocalize from '~/hooks/useLocalize';

/** Puts text where the cursor is, keeping the browser's undo where it can. */
function insert(field: HTMLTextAreaElement, text: string): string {
  /** Deprecated, yet the only way an inserted text stays undoable, and supported everywhere. */
  if (document.execCommand?.('insertText', false, text)) {
    return field.value;
  }
  field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
  return field.value;
}

/**
 * A plain text field with a fixed-width font, line numbers and tabs. Nothing is loaded for it, so
 * it works on phones and with screen readers. Tab types a tab; after Escape it moves on, as the
 * hint read with the field says.
 */
export default function Field({
  path,
  text,
  onChange,
}: {
  path: string;
  text: string;
  onChange: (text: string) => void;
}) {
  const localize = useLocalize();
  const hintId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [isLeaving, setLeaving] = useState(false);
  const [count, numbers] = useMemo((): [number, string] => {
    let found = 1;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
      found++;
    }
    return [found, Array.from({ length: found }, (_, index) => index + 1).join('\n')];
  }, [text]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && !isLeaving) {
      /** Handled, so the panel does not close at the first Escape. */
      event.preventDefault();
      setLeaving(true);
      return;
    }
    if (
      event.key !== 'Tab' ||
      isLeaving ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey
    ) {
      setLeaving(false);
      return;
    }
    event.preventDefault();
    if (field.current) {
      onChange(insert(field.current, '\t'));
    }
  };

  return (
    <div
      dir="ltr"
      className="bg-surface-code-body focus-within:ring-focus-control flex min-h-0 flex-1 overflow-auto font-mono text-xs focus-within:ring-2 focus-within:ring-inset"
    >
      <pre
        aria-hidden="true"
        className="text-text-secondary sticky left-0 shrink-0 bg-inherit py-4 ps-3 pe-2 text-end leading-5 select-none"
      >
        {numbers}
      </pre>
      <textarea
        ref={field}
        value={text}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={count}
        aria-label={localize('com_ui_exhibit_editor_file', { 0: path })}
        aria-describedby={hintId}
        onBlur={() => setLeaving(false)}
        onKeyDown={onKeyDown}
        onChange={(event) => onChange(event.target.value)}
        className="text-text-primary min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden bg-transparent py-4 pe-4 leading-5 [tab-size:2] outline-none focus-visible:outline-none"
      />
      <span id={hintId} className="sr-only">
        {localize('com_ui_exhibit_editor_tab_hint')}
      </span>
    </div>
  );
}
