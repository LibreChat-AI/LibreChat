import { atom } from 'jotai';
import type { Look, Mark, Point, Size } from './model';

/** A drawing that is not sent yet, with what was undone. */
export interface Book {
  /** The version that it is on. */
  key: string;
  /** What was visible when it began. The page keeps this size, so that the marks stay in place. */
  size: Size;
  marks: Mark[];
  past: Mark[][];
  next: Mark[][];
  /** By the id of the mark, and not undone with it. */
  notes: Readonly<Record<string, string>>;
}

const MAX_STEPS = 100;

/** Outlives the layer, which goes while the page loads again or LibreChat keeps it away. */
export const bookAtom = atom<Book | null>(null);

export const emptyBook = (key: string, size: Size): Book => ({
  key,
  size,
  marks: [],
  past: [],
  next: [],
  notes: {},
});

export const change = (book: Book, marks: Mark[]): Book => ({
  ...book,
  marks,
  past: [...book.past, book.marks].slice(-MAX_STEPS),
  next: [],
});

export function undo(book: Book): Book {
  const marks = book.past[book.past.length - 1];
  return marks
    ? { ...book, marks, past: book.past.slice(0, -1), next: [book.marks, ...book.next] }
    : book;
}

export function redo(book: Book): Book {
  const [marks, ...next] = book.next;
  return marks ? { ...book, marks, next, past: [...book.past, book.marks] } : book;
}

/**
 * Adds what the page said about a mark, wherever the mark still is as it was then. Points are
 * never changed in place, so they tell one position of a mark from the next.
 */
export function learn(book: Book, points: readonly Point[], look: Look): Book {
  const tell = (marks: Mark[]) =>
    marks.map((mark) => (mark.points === points ? { ...mark, look } : mark));
  return {
    ...book,
    marks: tell(book.marks),
    past: book.past.map(tell),
    next: book.next.map(tell),
  };
}
