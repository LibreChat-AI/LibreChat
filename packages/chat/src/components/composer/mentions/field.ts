import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ComposerFieldAttributes } from '@librechat/client';
import type { KeyboardEvent, RefObject } from 'react';
import type { ChatMentionSource, MentionResults, MentionRow } from '../../../react/mentions';
import { createMentionSearch } from '../../../react/mentions';
import { sameItems } from '../../../core/same';

/** The stretch of the message being searched for: an `@` and what was typed behind it. */
type Mention = {
  /** Where the `@` is. */
  start: number;
  /** Where the typed text ends. */
  end: number;
  /** The source a pick opened, in place of the ones the list starts with. */
  source?: ChatMentionSource;
};

/** What may stand before the `@` of an email address, where no list should open. */
const ADDRESS = /[\w.%+@-]/;

const opensAt = (text: string, caret: number): boolean =>
  text[caret - 1] === '@' && (caret === 1 || !ADDRESS.test(text[caret - 2]));

/** Carries a mention through an edit of the text, or drops it when the edit was not inside it. */
function follow(mention: Mention, from: string, to: string, caret: number): Mention | undefined {
  const { start } = mention;
  const end = to.length - (from.length - mention.end);
  const typed = to.slice(start + 1, end);
  const kept =
    caret > start &&
    caret <= end &&
    to.slice(0, start + 1) === from.slice(0, start + 1) &&
    to.slice(end) === from.slice(mention.end);
  return kept && !/^\s|\n/.test(typed) ? { ...mention, end } : undefined;
}

const nowhere: readonly ChatMentionSource[] = [];

export type MentionField = {
  /** What to draw while the list is open. */
  list?: MentionResults & { id: string; pick: (row: MentionRow) => void };
  /** Attributes of the text field; none without sources. */
  attributes?: ComposerFieldAttributes;
  /** Follows an edit of the text. Call it with the text as it was and as it is. */
  onEdit: (from: string, to: string) => void;
  /** Whether the list took the key. */
  onKey: (event: KeyboardEvent<HTMLTextAreaElement>, isComposing: boolean) => boolean;
};

export const rowId = (list: string, index: number): string => `${list}-${index}`;

/** Offers what the sources find for an `@` typed anywhere in the message. The reader keeps typing
 *  in the message itself, so closing the list loses nothing. */
export function useMentionField({
  field,
  sources = nowhere,
  text,
  disabled,
  replace,
}: {
  field: RefObject<HTMLTextAreaElement>;
  sources?: readonly ChatMentionSource[];
  text: string;
  disabled: boolean;
  /** Writes over a stretch of the message and leaves the caret behind what was written. */
  replace: (start: number, end: number, insert: string) => void;
}): MentionField {
  const id = useId();
  const [search] = useState(createMentionSearch);
  const results = useSyncExternalStore(search.subscribe, search.getResults, search.getResults);
  const [mention, setMention] = useState<Mention>();

  /** The same sources in a new array are no reason to search again. */
  const offered = mention?.source ? [mention.source] : sources;
  const asked = useRef(offered);
  if (!sameItems(asked.current, offered)) asked.current = offered;
  const current = asked.current;

  /* The text can also be replaced from outside, as when another chat opens. */
  const open =
    mention != null &&
    !disabled &&
    sources.length > 0 &&
    text[mention.start] === '@' &&
    mention.end <= text.length;
  const query = open ? text.slice(mention.start + 1, mention.end) : undefined;

  useLayoutEffect(() => {
    if (query === undefined) search.close();
    else search.ask(current, query);
  }, [search, current, query]);
  useEffect(() => search.close, [search]);

  const { rows, active, pending } = results;
  /** The reader went on writing: nothing is called that. */
  const passed = open && rows.length === 0 && !pending && /\s/.test(query ?? '');
  useEffect(() => {
    if (passed || (mention && !open)) setMention(undefined);
  }, [passed, mention, open]);

  function pick({ source, option }: MentionRow) {
    if (!mention) return;
    const { start, end } = mention;
    const picked = source.pick(option);
    /* The browser may write the text as an edit of its own, which `onEdit` follows. What is set
       after it stands. */
    if (picked && 'open' in picked) {
      replace(start + 1, end, '');
      setMention({ start, end: start + 1, source: picked.open });
      return;
    }
    const insert = picked ? picked.insert : '';
    replace(start, end, insert && !/^\s/.test(text.slice(end)) ? `${insert} ` : insert);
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
            onBlur: () => setMention(undefined),
            onSelect: ({ currentTarget: { selectionStart, selectionEnd } }) => {
              if (!mention) return;
              if (selectionStart <= mention.start || selectionEnd > mention.end) {
                setMention(undefined);
              }
            },
          }
        : undefined,
    onEdit(from, to) {
      const caret = field.current?.selectionStart ?? to.length;
      const followed = mention && follow(mention, from, to, caret);
      if (followed || !opensAt(to, caret)) setMention(followed);
      else setMention({ start: caret - 1, end: caret });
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
      if (rows.length === 0) return pending && event.key === 'Enter';
      pick(rows[active]);
      return true;
    },
  };
}
