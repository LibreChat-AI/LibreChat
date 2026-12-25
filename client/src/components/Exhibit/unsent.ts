import { atom } from 'jotai';
import type { Book } from './markup/book';

/**
 * Outlives the layer, which goes while the page loads again or LibreChat keeps it away. Apart from
 * the layer, which is loaded on demand: the end of a session empties it.
 */
export const bookAtom = atom<Book | null>(null);
