import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import type { TMessage, TSubmission } from 'librechat-data-provider';
import type { PrimitiveAtom, createStore } from 'jotai';
import type { HeldSend, ReturnedDraft } from '../core/turns/refused';
import type { PluginRefusal } from '../core/errors/plugin';
import { undoRefusedTurn } from '../core/turns/refused';

type Family<T> = {
  (key: string): PrimitiveAtom<T>;
  remove: (key: string) => void;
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
  { refusal, submission }: { refusal: PluginRefusal; submission: TSubmission },
): TMessage[] {
  const { messages, retry, draft } = undoRefusedTurn(submission);
  if (retry != null) {
    store.set(heldSendFamily(key), { refusal, retry });
  }
  if (draft != null) {
    store.set(returnedDraftFamily(key), draft);
  }
  return messages;
}
