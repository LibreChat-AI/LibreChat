import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ComposerFieldAttributes } from '@librechat/client';
import type { KeyboardEvent, RefObject } from 'react';
import type { ChatMentionSource, MentionResults, MentionRow } from '../../../react/mentions';
import { createMentionSearch } from '../../../react/mentions';

/** The stretch of the message being searched for: an `@` and what was typed behind it. */
type Mention = {
  /** The message it is in. One that was replaced from outside holds no mention. */
  text: string;
  /** Where the `@` is. */
  start: number;
  /** Where the typed text ends. */
  end: number;
  /** The source a pick opened, in place of the ones the list starts with. */
  source?: ChatMentionSource;
  /** What was selected when Enter was pressed with nothing to pick yet. The message is sent if
   *  that stays so. */
  entered?: { start: number; end: number };
};

/** How long a remembered Enter waits for the sources. */
const PATIENCE = 1000;

/** What may stand before the `@` of an email address, where no list should open. */
const ADDRESS = /[\w.%+@-]/;

const opensAt = (text: string, caret: number): boolean =>
  text[caret - 1] === '@' && (caret === 1 || !ADDRESS.test(text[caret - 2]));

/** Carries a mention through an edit of the text, or drops it when the edit was not inside it. */
function follow(mention: Mention, to: string, caret: number): Mention | undefined {
  const { start, text: from } = mention;
  const end = to.length - (from.length - mention.end);
  const typed = to.slice(start + 1, end);
  const kept =
    caret > start &&
    caret <= end &&
    to.slice(0, start + 1) === from.slice(0, start + 1) &&
    to.slice(end) === from.slice(mention.end);
  return kept && !/^\s|\n/.test(typed)
    ? { ...mention, text: to, end, entered: undefined }
    : undefined;
}

const nowhere: readonly ChatMentionSource[] = [];

export type MentionField = {
  /** What to draw while the list is open. */
  list?: MentionResults & { id: string; pick: (row: MentionRow) => void };
  /** Attributes of the text field; none without sources. */
  attributes?: ComposerFieldAttributes;
  /** Follows an edit the reader made. Call it with the text as it is now. */
  onEdit: (to: string) => void;
  /** Whether the list took the key. */
  onKey: (event: KeyboardEvent<HTMLTextAreaElement>, isComposing: boolean) => boolean;
};

const typedIn = ({ text, start, end }: Mention): string => text.slice(start + 1, end);

export const rowId = (list: string, index: number): string => `${list}-${index}`;

/** Offers what the sources find for an `@` typed anywhere in the message. The reader keeps typing
 *  in the message itself, so closing the list loses nothing. */
export function useMentionField({
  field,
  sources = nowhere,
  text,
  disabled,
  enterToSend,
  submit,
  replace,
}: {
  field: RefObject<HTMLTextAreaElement>;
  sources?: readonly ChatMentionSource[];
  text: string;
  disabled: boolean;
  /** Whether Enter sends. Otherwise it breaks the line, also while a search runs. */
  enterToSend: boolean;
  /** Sends the message as it is, if it can be sent. */
  submit: () => void;
  /** Writes over a stretch of the message and leaves the caret behind what was written. */
  replace: (start: number, end: number, insert: string) => void;
}): MentionField {
  const id = useId();
  const [search] = useState(createMentionSearch);
  const results = useSyncExternalStore(search.subscribe, search.getResults, search.getResults);
  const [mention, setMention] = useState<Mention>();
  /** A pick is being written, which a browser reports as an edit too. */
  const writing = useRef(false);

  const open = mention?.text === text && !disabled && sources.length > 0;
  const query = open ? typedIn(mention) : undefined;

  /** Asked as the message is edited, so the options are drawn with the edit. */
  const ask = (next: Mention) => search.ask(next.source ? [next.source] : sources, typedIn(next));

  /* Sources can change without an edit, and an edit is asked for once. */
  useLayoutEffect(() => {
    if (open) ask(mention);
    else search.close();
  });
  useEffect(() => search.close, [search]);

  const { rows, active, pending } = results;
  /** The reader went on writing: nothing is called that. */
  const passed = open && rows.length === 0 && !pending && /\s/.test(query ?? '');
  useEffect(() => {
    if (passed || (mention && !open)) setMention(undefined);
  }, [passed, mention, open]);

  const latest = useRef(submit);
  useLayoutEffect(() => {
    latest.current = submit;
  });
  /** An edit, Escape, the caret moving and another chat each end the wait. */
  const waiting = open && mention.entered !== undefined;
  const found = rows.length > 0;
  useEffect(() => {
    if (!waiting) return;
    if (found) {
      /* What came late is shown. The Enter was not meant for it. */
      setMention((known) => known && { ...known, entered: undefined });
      return;
    }
    const send = () => {
      setMention(undefined);
      latest.current();
    };
    if (!pending) {
      send();
      return;
    }
    const timer = setTimeout(send, PATIENCE);
    return () => clearTimeout(timer);
  }, [waiting, found, pending]);

  function write(start: number, end: number, insert: string) {
    writing.current = true;
    replace(start, end, insert);
    writing.current = false;
  }

  function pick({ source, option }: MentionRow) {
    if (!mention) return;
    const { start, end } = mention;
    const picked = source.pick(option);
    if (picked && 'open' in picked) {
      write(start + 1, end, '');
      setMention({
        text: text.slice(0, start + 1) + text.slice(end),
        start,
        end: start + 1,
        source: picked.open,
      });
      return;
    }
    const insert = picked ? picked.insert : '';
    write(start, end, insert && !/^\s/.test(text.slice(end)) ? `${insert} ` : insert);
    setMention(undefined);
  }

  const shown = open && !passed;
  const list = `${id}list`;
  return {
    list: shown ? { ...results, id: list, pick } : undefined,
    attributes:
      sources.length > 0
        ? {
            'aria-autocomplete': 'list',
            'aria-controls': shown ? list : undefined,
            'aria-activedescendant': shown && rows.length > 0 ? rowId(list, active) : undefined,
            onBlur: () => {
              setMention(undefined);
              if (waiting) submit();
            },
            onSelect: ({ currentTarget: { selectionStart, selectionEnd } }) => {
              if (!mention) return;
              const { entered } = mention;
              if (selectionStart <= mention.start || selectionEnd > mention.end) {
                setMention(undefined);
              } else if (
                entered &&
                (selectionStart !== entered.start || selectionEnd !== entered.end)
              ) {
                setMention({ ...mention, entered: undefined });
              }
            },
          }
        : undefined,
    onEdit(to) {
      if (writing.current || sources.length === 0) return;
      const caret = field.current?.selectionStart ?? to.length;
      const followed = open ? follow(mention, to, caret) : undefined;
      const next =
        followed ?? (opensAt(to, caret) ? { text: to, start: caret - 1, end: caret } : undefined);
      setMention(next);
      if (next) ask(next);
    },
    onKey(event, isComposing) {
      if (!shown || isComposing || event.ctrlKey || event.metaKey || event.altKey) return false;
      if (event.key === 'Escape') {
        /* Escape closes the list alone, not a dialog the chat may be in. */
        event.stopPropagation();
        setMention(undefined);
        return true;
      }
      if (event.shiftKey) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (rows.length === 0) return false;
        search.move(event.key === 'ArrowDown' ? 1 : -1);
        return true;
      }
      if (event.key !== 'Enter' && event.key !== 'Tab') return false;
      if (!found) {
        if (!pending || event.key === 'Tab' || !enterToSend) return false;
        if (!waiting) {
          const { selectionStart: start, selectionEnd: end } = event.currentTarget;
          setMention({ ...mention, entered: { start, end } });
        }
        return true;
      }
      pick(rows[active]);
      return true;
    },
  };
}
