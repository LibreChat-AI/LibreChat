import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { PrimitiveAtom, createStore } from 'jotai';
import type { Family } from './steer/family';
import { pendingQuotesByConvoId, pendingRepliesByConvoId, replyDraftsByConvoId } from './composer';
import { MAX_QUOTE_COUNT } from '../core/steer/steer';

type Store = Pick<ReturnType<typeof createStore>, 'get' | 'set'>;

/** Viewport-relative bounds. */
export type Anchor = { top: number; bottom: number; left: number; right: number };

/** The passage a reply is being written to, and where the field for it goes. */
export type ReplyTarget = {
  quote: string;
  /** Start recording at once. */
  dictate: boolean;
  /** Opened with a finger. */
  touch: boolean;
  /** Where the passage, or its chip, is now. Null while it is out of view. */
  measure: () => Anchor | null;
  /** The runs of the passage in its message, to keep it marked while the field has the focus. */
  ranges?: () => Range[];
  /** The element whose changes can move the passage. */
  source?: Element;
  /** Gets the focus back when the field is closed. */
  origin: HTMLElement | null;
};

/** The reply being written in a conversation, if any. */
export const replyTargetByConvoId: Family<
  ReplyTarget | null,
  PrimitiveAtom<ReplyTarget | null>
> = atomFamily((_conversationId: string) => atom<ReplyTarget | null>(null));

/** How many passages the next message goes out with, with a reply or without. */
export const countPassages = (store: Store, conversationId: string): number =>
  store.get(pendingQuotesByConvoId(conversationId)).length +
  store.get(pendingRepliesByConvoId(conversationId)).length;

/** Whether the passage is on the next message, or there is room for it. */
export const canStagePassage = (store: Store, conversationId: string, quote: string): boolean =>
  countPassages(store, conversationId) < MAX_QUOTE_COUNT ||
  store.get(pendingQuotesByConvoId(conversationId)).includes(quote) ||
  store.get(pendingRepliesByConvoId(conversationId)).some((entry) => entry.quote === quote);

export type StageOutcome = 'added' | 'changed' | 'repeated' | 'limit';

/**
 * Puts a passage on the next message. Without a reply it is one of its `quotes`; with one it
 * becomes part of the text. Left out, `reply` leaves the one a passage already has.
 */
export function stagePassage(
  store: Store,
  conversationId: string,
  quote: string,
  reply?: string,
): StageOutcome {
  const quotesAtom = pendingQuotesByConvoId(conversationId);
  const repliesAtom = pendingRepliesByConvoId(conversationId);
  const quotes = store.get(quotesAtom);
  const replies = store.get(repliesAtom);
  const known = replies.find((entry) => entry.quote === quote);
  const staged = known != null || quotes.includes(quote);

  if (staged && (reply === undefined || reply === (known?.reply ?? ''))) {
    return 'repeated';
  }
  if (!canStagePassage(store, conversationId, quote)) {
    return 'limit';
  }
  if (!reply) {
    store.set(
      repliesAtom,
      replies.filter((entry) => entry !== known),
    );
    store.set(quotesAtom, [...quotes, quote]);
  } else if (known) {
    store.set(
      repliesAtom,
      replies.map((entry) => (entry === known ? { quote, reply } : entry)),
    );
  } else {
    store.set(
      quotesAtom,
      quotes.filter((text) => text !== quote),
    );
    store.set(repliesAtom, [...replies, { quote, reply }]);
  }
  return staged ? 'changed' : 'added';
}

const stagedReply = (store: Store, conversationId: string, quote: string): string =>
  store.get(pendingRepliesByConvoId(conversationId)).find((entry) => entry.quote === quote)
    ?.reply ?? '';

/** What the field for a passage opens with: a reply left unfinished, or the one it has. */
export const readReply = (store: Store, conversationId: string, quote: string): string =>
  store.get(replyDraftsByConvoId(conversationId)).get(quote) ??
  stagedReply(store, conversationId, quote);

/** Keeps an unfinished reply for when its passage is quoted again. True when there was one. */
export function keepReply(
  store: Store,
  conversationId: string,
  quote: string,
  text: string,
): boolean {
  const drafts = replyDraftsByConvoId(conversationId);
  const next = new Map(store.get(drafts));
  const kept = text.trim() !== '' && text !== stagedReply(store, conversationId, quote);
  if (kept) {
    next.set(quote, text);
  } else {
    next.delete(quote);
  }
  store.set(drafts, next);
  return kept;
}
