import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { Constants } from 'librechat-data-provider';
import type { TMessage } from 'librechat-data-provider';
import type { PrimitiveAtom, createStore } from 'jotai';
import type { QuoteReply } from '../core/turns/replies';
import type { Family } from './steer/family';

/** Unsaved split panes share the sentinel conversation id, so include the pane
 * index until a durable id exists. Saved conversations keep their stable id. */
export const getReasoningStateKey = (
  conversationId: string | null | undefined,
  index: string | number,
): string =>
  conversationId == null || conversationId === '' || conversationId === Constants.NEW_CONVO
    ? `${Constants.NEW_CONVO}:${index}`
    : conversationId;

/** One-shot reasoning selection owned by the composer for its next full turn. */
export const pendingReasoningOverrideFamily: Family<
  TMessage['reasoningOverride'],
  PrimitiveAtom<TMessage['reasoningOverride']>
> = atomFamily((_conversationId: string) => atom<TMessage['reasoningOverride']>(undefined));

/**
 * Per-conversation queue of skill names the user invoked manually via the
 * `$` popover for the next submission. Structured channel that the submit
 * pipeline (`useChatFunctions.ask`) drains and pins onto the user message's
 * `manualSkills` field (also echoed at the top of the payload for the
 * runtime resolver), then resets to `[]`. Compose-time chips above the
 * textarea read this atom directly so users see (and can dismiss) their
 * current selection before hitting send.
 */
export const pendingManualSkillsByConvoId: Family<string[]> = atomFamily(
  (_conversationId: string) => atom<string[]>([]),
);

/**
 * Per-conversation queue of verbatim excerpts the user quoted via the
 * "Add to chat" selection popup for the next submission. The submit pipeline
 * (`useChatFunctions.ask`) drains this onto the user message's `quotes` field
 * (which the backend merges into the model-facing text and persists for the
 * `MessageQuotes` UI), then resets to `[]`. Compose-time chips above the
 * textarea read this atom directly so users can see and dismiss each quote
 * before sending.
 */
export const pendingQuotesByConvoId: Family<string[]> = atomFamily((_conversationId: string) =>
  atom<string[]>([]),
);

/** Quoted passages the person wrote a reply to. They become part of the next message's text, so
 * each reply stays with its passage; passages without one stay in `pendingQuotesByConvoId`. */
export const pendingRepliesByConvoId: Family<QuoteReply[]> = atomFamily((_conversationId: string) =>
  atom<QuoteReply[]>([]),
);

/** Replies that were closed before they were added, by the passage they are to. */
export const replyDraftsByConvoId: Family<ReadonlyMap<string, string>> = atomFamily(
  (_conversationId: string) => atom<ReadonlyMap<string, string>>(new Map()),
);

/**
 * Unsent text handed off to a conversation's composer when leaving another surface
 * (such as continuing a side chat or branching a failed turn without files).
 * `useTextarea` drains it once when that conversation's composer mounts.
 *
 * Deliberately kept in memory rather than in the composer draft store so nothing
 * unsent is written to browser storage when Save Drafts is off.
 */
export const pendingComposerTextByConvoId: Family<
  string | undefined,
  PrimitiveAtom<string | undefined>
> = atomFamily((_conversationId: string) => atom<string | undefined>(undefined));

/** Release every staged reasoning selection except the `keep` keys. A selection
 * survives navigation by design, so members of conversations no longer on
 * screen still hold one; clearing only the mounted panes would carry them
 * across a sign-out. */
export const clearPendingReasoningOverrides = (
  jotaiStore: ReturnType<typeof createStore>,
  keep: ReadonlySet<string> = new Set(),
): void => {
  for (const key of Array.from(pendingReasoningOverrideFamily.getParams())) {
    if (keep.has(key)) {
      continue;
    }
    jotaiStore.set(pendingReasoningOverrideFamily(key), undefined);
    pendingReasoningOverrideFamily.remove(key);
  }
};

/** Release every staged quote, manual skill pick, reply draft, and composer text
 * handoff except under the `keep` keys. Like a reasoning selection, they survive
 * navigation, so conversations no longer on screen still hold some; clearing only
 * the mounted panes would carry them across a sign-out. */
export const clearPendingComposerContext = (
  jotaiStore: ReturnType<typeof createStore>,
  keep: ReadonlySet<string> = new Set(),
): void => {
  for (const family of [pendingQuotesByConvoId, pendingManualSkillsByConvoId]) {
    for (const key of Array.from(family.getParams())) {
      if (keep.has(key)) {
        continue;
      }
      jotaiStore.set(family(key), []);
      family.remove(key);
    }
  }
  for (const key of Array.from(pendingRepliesByConvoId.getParams())) {
    if (!keep.has(key)) {
      jotaiStore.set(pendingRepliesByConvoId(key), []);
      pendingRepliesByConvoId.remove(key);
    }
  }
  for (const key of Array.from(replyDraftsByConvoId.getParams())) {
    if (!keep.has(key)) {
      jotaiStore.set(replyDraftsByConvoId(key), new Map());
      replyDraftsByConvoId.remove(key);
    }
  }
  for (const key of Array.from(pendingComposerTextByConvoId.getParams())) {
    if (!keep.has(key)) {
      jotaiStore.set(pendingComposerTextByConvoId(key), undefined);
      pendingComposerTextByConvoId.remove(key);
    }
  }
};
