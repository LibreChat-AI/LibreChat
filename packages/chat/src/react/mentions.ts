import type { ReactNode } from 'react';
import { reportListenerError } from '../core/listeners';
import { sameItems } from '../core/same';

/** One thing a source offers. A source may keep more on it and read that back in `pick`. */
export type ChatMentionOption = {
  /** Unique within its source. */
  id: string;
  label: string;
  description?: string;
};

/** What picking an option does: writes `insert` in place of what was typed, or lists the options of
 *  another source. With nothing returned the source has acted itself, and what was typed goes. */
export type ChatMentionPick = { insert: string } | { open: ChatMentionSource } | void;

/** Where the options behind `@` come from. Keep the object itself from render to render: an open
 *  list searches again when it changes. */
export type ChatMentionSource<T extends ChatMentionOption = ChatMentionOption> = {
  id: string;
  /** Heading above its options. Without one they have none. */
  label?: string;
  /** The options for what the reader typed after `@`, best first, which is empty at first. An array
   *  is shown at once. A promise is waited for, and `signal` aborts when its answer is no longer
   *  wanted. */
  search(query: string, signal: AbortSignal): readonly T[] | Promise<readonly T[]>;
  pick(option: T): ChatMentionPick;
  /** Drawn before an option, and called only for those on screen. */
  icon?(option: T): ReactNode;
  /** How many options to take from one answer. 8 unless set. */
  limit?: number;
};

const LIMIT = 8;

/** How long typing has to rest before a source that answers later is asked again. */
const REST = 150;

type Answer = {
  source: ChatMentionSource;
  /** What these options answer. */
  query: string;
  options: readonly ChatMentionOption[];
  phase: 'pending' | 'ready' | 'failed';
};

export type MentionRow = { source: ChatMentionSource; option: ChatMentionOption };

export type MentionResults = {
  rows: readonly MentionRow[];
  /** The row Enter picks; 0 without rows. */
  active: number;
  /** A source has not answered the current query. */
  pending: boolean;
  /** Sources that could not answer it. */
  failed: readonly ChatMentionSource[];
};

export type MentionSearch = {
  getResults(): MentionResults;
  subscribe(listener: () => void): () => void;
  /** Searches every source and drops what was searched before. Asking the same again does nothing. */
  ask(sources: readonly ChatMentionSource[], query: string): void;
  /** Moves the active row, from the last to the first and back. */
  move(step: 1 | -1): void;
  /** Aborts what is running and empties the results. */
  close(): void;
};

const empty: MentionResults = { rows: [], active: 0, pending: false, failed: [] };

const isRow = (row: MentionRow, other: MentionRow): boolean =>
  row.source.id === other.source.id && row.option.id === other.option.id;

/** Puts one query to several sources. Each answers for itself, so a slow or failing one holds up no
 *  other, and an answer to an earlier query is never shown. */
export function createMentionSearch(): MentionSearch {
  const listeners = new Set<() => void>();
  /** Sources that answered with a promise since the list opened. */
  const slow = new Set<string>();
  let answers: readonly Answer[] = [];
  let results = empty;
  /** The row that stays active while other sources answer above it. */
  let held: MentionRow | undefined;
  let running: AbortController | undefined;
  let asked: { sources: readonly ChatMentionSource[]; query: string } | undefined;

  function publish() {
    const rows = answers.flatMap(({ source, options }) =>
      options.map((option) => ({ source, option })),
    );
    const kept = held;
    const found = kept ? rows.findIndex((row) => isRow(row, kept)) : -1;
    const active = Math.max(found, 0);
    const [first] = answers.filter(({ options }) => options.length > 0);
    held = found >= 0 || first?.phase === 'ready' ? rows[active] : undefined;
    results = {
      rows,
      active,
      pending: answers.some(({ phase }) => phase === 'pending'),
      failed: answers.filter(({ phase }) => phase === 'failed').map(({ source }) => source),
    };
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    getResults: () => results,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    ask(sources, query) {
      if (asked?.query === query && sameItems(asked.sources, sources)) return;
      asked = { sources, query };
      running?.abort();
      const run = new AbortController();
      const { signal } = run;
      running = run;
      held = undefined;
      const needle = query.trim().toLowerCase();

      const answer = (source: ChatMentionSource, next: Partial<Answer>) => {
        answers = answers.map((known) => (known.source === source ? { ...known, ...next } : known));
      };
      const settle = (source: ChatMentionSource, next: Partial<Answer>) => {
        if (signal.aborted) return;
        answer(source, next);
        publish();
      };
      const fail = (source: ChatMentionSource, error: unknown): Partial<Answer> => {
        if (!signal.aborted) reportListenerError(error);
        return { options: [], phase: 'failed' };
      };
      const take = (
        source: ChatMentionSource,
        options: readonly ChatMentionOption[],
      ): Partial<Answer> => ({ options: options.slice(0, source.limit ?? LIMIT), phase: 'ready' });
      /** An array answers here; a promise settles later. */
      const search = (source: ChatMentionSource): Partial<Answer> => {
        try {
          const found = source.search(query, signal);
          if (!('then' in found)) return take(source, found);
          slow.add(source.id);
          found.then(
            (options) => settle(source, take(source, options)),
            (error) => settle(source, fail(source, error)),
          );
          return {};
        } catch (error) {
          return fail(source, error);
        }
      };

      const before = answers;
      answers = sources.map((source) => ({
        source,
        query,
        phase: 'pending',
        /* What was found for an earlier query stays while it still fits this one. A source that was
           replaced may mean other records by the same name. */
        options:
          before
            .find((known) => known.source === source)
            ?.options.filter(({ label }) => label.toLowerCase().includes(needle)) ?? [],
      }));
      const later = before.length > 0 ? sources.filter(({ id }) => slow.has(id)) : [];
      for (const source of sources) {
        if (!later.includes(source)) answer(source, search(source));
      }
      if (later.length > 0) {
        const timer = setTimeout(() => {
          for (const source of later) settle(source, search(source));
        }, REST);
        signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
      }
      publish();
    },
    move(step) {
      const { rows, active } = results;
      if (rows.length === 0) return;
      held = rows[(active + step + rows.length) % rows.length];
      publish();
    },
    close() {
      running?.abort();
      running = undefined;
      asked = undefined;
      held = undefined;
      slow.clear();
      if (answers.length === 0) return;
      answers = [];
      publish();
    },
  };
}
