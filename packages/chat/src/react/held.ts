import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import { Constants } from 'librechat-data-provider';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { PrimitiveAtom, createStore } from 'jotai';
import type { HeldReason, HeldSend, ReturnedDraft } from '../core/turns/refused';
import type { PluginRefusal } from '../core/errors/plugin';
import type { QueuedMessage } from '../core/steer/types';
import { queuedMessagesByConvoId } from './steer/queue';
import { undoRefusedTurn } from '../core/turns/refused';

type Family<T> = {
  (key: string): PrimitiveAtom<T>;
  remove: (key: string) => void;
  getParams: () => Iterable<string>;
};

/**
 * The turn a plugin kept back in a chat, until the next message goes out. Keyed with
 * `getReasoningStateKey`, so that a chat with no id yet is told apart per pane.
 */
export const heldSendFamily: Family<HeldSend | null> = atomFamily((_key: string) =>
  atom<HeldSend | null>(null),
);

/** What the chat's box has to take back. The box empties this once it holds the text. */
export const returnedDraftFamily: Family<ReturnedDraft | null> = atomFamily((_key: string) =>
  atom<ReturnedDraft | null>(null),
);

/** Keeps what a refused turn said and gives its text back. Returns the chat without the turn. */
export function holdRefusedTurn(
  store: Pick<ReturnType<typeof createStore>, 'set'>,
  key: string,
  {
    submission,
    persist,
    interrupted,
    ...reason
  }: HeldReason & {
    submission: TSubmission;
    interrupted?: boolean;
    persist?: (draft: ReturnedDraft) => void;
  },
): TMessage[] {
  const { messages, retry, draft } = undoRefusedTurn(submission);
  if (retry != null) {
    if (reason.refusal != null) {
      store.set(heldSendFamily(key), { refusal: reason.refusal, retry });
    } else if (retry.kind === 'send') {
      store.set(heldSendFamily(key), { ...reason, retry, failedTurn: submission.userMessage });
    }
  }
  if (draft != null) {
    persist?.(draft);
    store.set(
      returnedDraftFamily(key),
      interrupted ? { ...draft, interrupted, messageId: submission.userMessage.messageId } : draft,
    );
  }
  return messages;
}

/**
 * Parks a refused interrupted draft in the conversation's manual follow-up queue when the composer
 * already holds a newer setup, so the current composer wins without losing the refused message.
 */
export function parkInterruptedDraft(
  store: Pick<ReturnType<typeof createStore>, 'set'>,
  conversationId: string,
  draft: ReturnedDraft,
  options?: { id?: string; refusal?: PluginRefusal; requestId?: string },
): QueuedMessage | null {
  if (
    draft.text.trim().length === 0 &&
    (draft.files?.length ?? 0) === 0 &&
    (draft.quotes?.length ?? 0) === 0 &&
    (draft.manualSkills?.length ?? 0) === 0 &&
    draft.reasoningOverride == null
  ) {
    return null;
  }
  const key = conversationId || Constants.NEW_CONVO;
  const id = options?.id ? `returned-${options.id}` : `returned-${Date.now()}`;
  const row: QueuedMessage = {
    id,
    text: draft.text,
    createdAt: Date.now(),
    needsExplicitSend: true,
    ...(key === Constants.NEW_CONVO && {
      heldFirstTurn: { request: options?.requestId ?? id, replyId: '' },
    }),
    ...(options?.refusal != null && { refusal: options.refusal }),
    ...(draft.files?.length && { files: draft.files }),
    ...(draft.quotes?.length && { quotes: draft.quotes }),
    ...(draft.manualSkills?.length && { manualSkills: draft.manualSkills }),
    ...(draft.reasoningOverride != null && { reasoningOverride: draft.reasoningOverride }),
  };
  store.set(queuedMessagesByConvoId(key), (prev) =>
    prev.some((item) => item.id === id) ? prev : [...prev, row],
  );
  return row;
}

/** Releases held refusals and pending returned drafts except under `keep` (for logout/reset). */
export function clearHeldSends(
  store: Pick<ReturnType<typeof createStore>, 'set'>,
  keep: ReadonlySet<string> = new Set(),
): void {
  const clear = <T>(family: Family<T | null>): void => {
    for (const key of Array.from(family.getParams())) {
      if (keep.has(key)) continue;
      store.set(family(key), null);
      family.remove(key);
    }
  };
  clear(heldSendFamily);
  clear(returnedDraftFamily);
}
