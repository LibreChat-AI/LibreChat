import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { PrimitiveAtom, createStore } from 'jotai';
import type { HeldReason, HeldSend, ReturnedDraft } from '../core/turns/refused';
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
    store.set(returnedDraftFamily(key), interrupted ? { ...draft, interrupted } : draft);
  }
  return messages;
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
