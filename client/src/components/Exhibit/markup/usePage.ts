import { useEffect, useRef, useState } from 'react';
import type { MarkLink } from '../bridge';
import type { MarkedPage } from './page';
import type { Scroll } from './model';
import { openPage } from './page';

const TOP: Scroll = { page: 0, part: 0 };

/** The page below the marks, and how far it is scrolled. */
export default function usePage(link: MarkLink) {
  const page = useRef<MarkedPage | null>(null);
  const last = useRef(TOP);
  /** Null while the page moves: the marks would lag behind. */
  const [scroll, setScroll] = useState<Scroll | null>(TOP);
  /** Before the page has said how far it is scrolled, a mark would not stay in its place. */
  const [isReady, setReady] = useState(false);
  const [isPlain, setPlain] = useState(false);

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

  return {
    page,
    last,
    isReady,
    isPlain,
    isStill: scroll !== null,
    /** Where it is now, or was before it began to move. */
    now: scroll ?? last.current,
    /** The page also tells of its scrolling, but maybe later than the next key. */
    moved: (next: Scroll = last.current) => {
      last.current = next;
      setScroll(next);
    },
  };
}
