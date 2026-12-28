import { atom } from 'jotai';
import type { Book } from './markup/book';
import { draftsAtom } from './edit/store';

/**
 * Outlives the layer, which goes while the page loads again or LibreChat keeps it away. Apart from
 * the layer, which is loaded on demand, while the end of a session has to know it.
 */
export const bookAtom = atom<Book | null>(null);

/**
 * Everything about artifacts that somebody has neither saved nor sent. It ends with the session, so
 * that the next account in this tab does not get it: whatever is added belongs in here.
 */
export const dropUnsentAtom = atom(null, (_get, set) => {
  set(draftsAtom, {});
  set(bookAtom, null);
});
