import type { createStore } from 'jotai';
import type { SideChatBeside } from './state';
import { sideChatBesideAtom, sideChatRequestAtom } from './state';

/** An ask to open a side chat that waits on something first, such as its record or its copy. */
export type SideChatRequest = {
  /** The chat this was asked beside. */
  beside: SideChatBeside;
  /**
   * Whether the reader still wants it: nothing newer has taken its place, and they have not left
   * the chat it was asked beside. Asked after every wait.
   */
  wanted: () => boolean;
  /** Ends it, leaving alone a newer one that took its place. False when one had. */
  settle: () => boolean;
};

/**
 * Makes this the reader's newest ask for a side chat, in place of any before it. Null where the
 * page cannot show one.
 */
export function requestSideChat(
  store: Pick<ReturnType<typeof createStore>, 'get' | 'set'>,
): SideChatRequest | null {
  const beside = store.get(sideChatBesideAtom);
  if (beside == null) {
    return null;
  }
  const token = {};
  store.set(sideChatRequestAtom, token);
  const newest = () => store.get(sideChatRequestAtom) === token;
  return {
    beside,
    wanted: () => newest() && store.get(sideChatBesideAtom) === beside,
    settle: () => {
      if (!newest()) {
        return false;
      }
      store.set(sideChatRequestAtom, null);
      return true;
    },
  };
}
