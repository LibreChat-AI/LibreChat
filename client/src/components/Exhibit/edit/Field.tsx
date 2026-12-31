import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import useLocalize from '~/hooks/useLocalize';
import { hasLostFocus } from '../focus';

/** Puts text where the cursor is, keeping the browser's undo where it can. */
function insert(field: HTMLTextAreaElement, text: string): string {
  /** Deprecated, yet the only way an inserted text stays undoable, and supported everywhere. */
  if (document.execCommand?.('insertText', false, text)) {
    return field.value;
  }
  field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
  return field.value;
}

/** Where to put the cursor, counted from 1. Another object asks for it again. */
export interface Cursor {
  line: number;
  column?: number;
}

/** The place of the cursor in the text. A line or column that the text has not ends where it does. */
function offsetOf(text: string, { line, column = 1 }: Cursor): number {
  let start = 0;
  for (let at = 1; at < line; at++) {
    const end = text.indexOf('\n', start);
    if (end === -1) {
      return text.length;
    }
    start = end + 1;
  }
  const end = text.indexOf('\n', start);
  return Math.min(start + column - 1, end === -1 ? text.length : end);
}

/**
 * A plain text field with a fixed-width font, line numbers and tabs. Nothing is loaded for it, so
 * it works on phones and with screen readers. Tab types a tab; after Escape it moves on, as the
 * hint read with the field says.
 */
export default function Field({
  path,
  text,
  marked,
  cursor,
  readOnly,
  onChange,
  onLand,
}: {
  path: string;
  text: string;
  /**
   * Lines that have an error, in ascending order. The errors themselves are named elsewhere, and
   * lines that the text has not are left out: the numbers come from the build.
   */
  marked?: number[];
  cursor?: Cursor;
  /** The text can be read and copied, and no longer changed. */
  readOnly?: boolean;
  onChange: (text: string) => void;
  /** Gives the field the focus where editing has just begun, and says whether it did. */
  onLand: (field: HTMLTextAreaElement) => boolean;
}) {
  const localize = useLocalize();
  const hintId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const [isLeaving, setLeaving] = useState(false);
  const count = useMemo(() => {
    let found = 1;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) {
      found++;
    }
    return found;
  }, [text]);
  /** One text for all lines between two marked ones, since a file can have thousands. */
  const lines = marked?.filter((line) => line <= count).join(',') ?? '';
  const numbers = useMemo(() => {
    const until = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, index) => `${from + index}\n`).join('');
    let from = 1;
    const parts = (lines ? lines.split(',').map(Number) : []).flatMap((line) => {
      const before = until(from, line);
      from = line + 1;
      return [
        before,
        <mark
          key={line}
          data-line={line}
          className="text-text-destructive bg-transparent font-bold"
        >
          {`${line}\n`}
        </mark>,
      ];
    });
    return [...parts, until(from, count + 1)];
  }, [count, lines]);

  const latest = useRef(text);
  latest.current = text;
  const gutter = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (!cursor || !field.current) {
      return;
    }
    const at = offsetOf(latest.current, cursor);
    field.current.focus({ preventScroll: true });
    field.current.setSelectionRange(at, at);
    gutter.current
      ?.querySelector(`[data-line="${cursor.line}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [cursor]);

  /** The browser would start at the end of the text. */
  useEffect(() => {
    if (field.current && onLand(field.current)) {
      field.current.setSelectionRange(0, 0);
    }
  }, [onLand]);

  /** The control that had the focus may have gone, or been switched off, with the right to save. */
  useEffect(() => {
    if (readOnly && hasLostFocus()) {
      field.current?.focus({ preventScroll: true });
    }
  }, [readOnly]);

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape' && !isLeaving && !readOnly) {
      /** Handled, so the panel does not close at the first Escape. */
      event.preventDefault();
      setLeaving(true);
      return;
    }
    if (
      event.key !== 'Tab' ||
      readOnly ||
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
    /** The ring is drawn over the line numbers, which would otherwise hide a side of it. */
    <div
      dir="ltr"
      className="focus-within:after:ring-focus-control relative flex min-h-0 flex-1 after:pointer-events-none after:absolute after:inset-0 focus-within:after:ring-2 focus-within:after:ring-inset"
    >
      {/** The one place that scrolls: stretched to its height, a long text would scroll by itself. */}
      <div className="bg-surface-code-body flex min-h-0 flex-1 items-start overflow-auto font-mono text-xs">
        <pre
          ref={gutter}
          aria-hidden="true"
          className="text-text-secondary sticky left-0 min-h-full shrink-0 bg-inherit py-4 ps-3 pe-2 text-end leading-5 select-none"
        >
          {numbers}
        </pre>
        <textarea
          ref={field}
          value={text}
          readOnly={readOnly}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          rows={count}
          aria-label={localize('com_ui_exhibit_editor_file', { 0: path })}
          /** What Tab does there holds only for a text that can be changed. */
          aria-describedby={readOnly ? undefined : hintId}
          onBlur={() => setLeaving(false)}
          onKeyDown={onKeyDown}
          onChange={(event) => onChange(event.target.value)}
          className="text-text-primary min-h-full min-w-0 flex-1 resize-none overflow-x-auto overflow-y-hidden bg-transparent py-4 pe-4 leading-5 [tab-size:2] outline-none focus-visible:outline-none"
        />
        <span id={hintId} className="sr-only">
          {localize('com_ui_exhibit_editor_tab_hint')}
        </span>
      </div>
    </div>
  );
}
