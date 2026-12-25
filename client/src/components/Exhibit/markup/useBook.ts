import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAtom } from 'jotai';
import type { Mark, Point, Scroll, Shape, Size } from './model';
import type { Answer, MarkedPage, Place } from './page';
import type { MarkLink } from '../bridge';
import type { Book } from './book';
import { MAX_MARKS, aimOf, driftOf, shift } from './model';
import { change, emptyBook, learn } from './book';
import { lookAt, openPage } from './page';
import { bookAtom } from '../unsent';

const TOP: Scroll = { page: 0, part: 0 };
const ALL: Shape = {
  type: 'box',
  points: [
    [0, 0],
    [1, 1],
  ],
};

/** A drawing on one version, kept in step with the page below it. */
export default function useBook(link: MarkLink, key: string, room: Size, isLocked: boolean) {
  const [stored, setBook] = useAtom(bookAtom);
  const own = stored?.key === key ? stored : null;
  /** Without a mark there is nothing that depends on the size yet. */
  const isBegun = own !== null && own.marks.length + own.past.length + own.next.length > 0;
  const book = isBegun ? own : emptyBook(key, room);
  const [isBack] = useState(own !== null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [isPlain, setPlain] = useState(false);
  /** Null while the page moves: the marks would lag behind. */
  const [scroll, setScroll] = useState<Scroll | null>(TOP);
  const last = useRef(TOP);
  const page = useRef<MarkedPage | null>(null);
  /** Read when a mark is changed: the page may answer long after it was asked. */
  const locked = useRef(isLocked);
  useLayoutEffect(() => {
    locked.current = isLocked;
  }, [isLocked]);
  /** Before the page has said how far it is scrolled, a mark would not stay in its place. */
  const [isReady, setReady] = useState(false);

  /** Also without a mark, so that a layer that comes back knows it. */
  useEffect(() => {
    setBook((current) => (current?.key === key ? current : emptyBook(key, room)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `room` changes with every resize
  }, [key, setBook]);

  useEffect(() => {
    const note = (next: Scroll | null) => {
      last.current = next ?? last.current;
      setScroll(next);
    };
    const opened = openPage(link, note);
    page.current = opened;
    let isCurrent = true;
    void opened.ask({ ask: 'start' }).then((answer) => {
      if (!isCurrent) {
        return;
      }
      setPlain(answer?.isPlain === true);
      if (answer?.scroll) {
        note(answer.scroll);
      }
      setReady(true);
    });
    return () => {
      isCurrent = false;
      opened.close();
      page.current = null;
    };
  }, [link]);

  const edit = (update: (book: Book) => Book) => {
    if (!locked.current) {
      setBook((current) => update(current?.key === key && isBegun ? current : book));
    }
  };

  /** The page is asked while the mark is in view, which it may not be any more on sending. */
  const look = async (mark: Pick<Mark, 'type' | 'points'>) => {
    const answer = await page.current?.ask(lookAt(aimOf(mark)));
    if (answer && !answer.isPlain) {
      const { element, inside, isInPart, isFixed } = answer;
      setBook(
        (current) => current && learn(current, mark.points, { element, inside, isInPart, isFixed }),
      );
    }
  };

  const isFull = book.marks.length >= MAX_MARKS;
  const add = ({ type, points }: Shape, known?: Answer) => {
    if (isFull || locked.current) {
      return;
    }
    const mark: Mark = {
      id: crypto.randomUUID(),
      type,
      points,
      scroll: known?.scroll ?? last.current,
      ...(known && {
        look: { element: known.element, isInPart: known.isInPart, isFixed: known.isFixed },
      }),
    };
    edit((current) => change(current, [...current.marks, mark]));
    setChosen(mark.id);
    if (!known) {
      void look(mark);
    }
  };

  const place = (id: string, points: readonly Point[]) => {
    const mark = book.marks.find((entry) => entry.id === id);
    if (!mark || locked.current) {
      return;
    }
    const moved: Mark = { ...mark, points, scroll: last.current };
    edit((current) =>
      change(
        current,
        current.marks.map((entry) => (entry.id === id ? moved : entry)),
      ),
    );
    void look(moved);
  };

  const drift = (mark: Mark): number => driftOf(mark, scroll ?? last.current);
  return {
    book,
    isBegun,
    edit,
    chosen,
    choose: setChosen,
    isFull,
    isPlain,
    isReady,
    /** The page went away while this was open, and is there again. */
    isBack,
    isStill: scroll !== null,
    drift,
    add,
    addAll: () => add(ALL),
    place,
    /** By a part of what is visible. A mark that is scrolled out of view comes back into it. */
    nudge: (mark: Mark, dx: number, dy: number) => {
      const away = drift(mark) / book.size.height;
      const seen = mark.points.map(([x, y]): Point => [x, y + away]);
      place(mark.id, shift(seen, dx, dy));
    },
    remove: (id: string) =>
      edit((current) =>
        change(
          current,
          current.marks.filter((mark) => mark.id !== id),
        ),
      ),
    findPlaces: async (): Promise<Place[]> =>
      (await page.current?.ask({ ask: 'places' }))?.places ?? [],
    addAt: async (index: number) => {
      const answer = await page.current?.ask({ ask: 'show', index });
      if (answer?.at) {
        last.current = answer.scroll ?? last.current;
        /** The page also tells of its scrolling, but maybe later than the next key. */
        setScroll(last.current);
        add({ type: 'pin', points: [answer.at] }, answer);
      }
    },
    scrollBy: (x: number, y: number, by: number) => page.current?.scroll(x, y, by),
    drop: () => setBook(null),
  };
}
