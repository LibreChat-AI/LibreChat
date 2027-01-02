import { Children, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import { PLACED } from '../travel/Traveller';

/** Below the line a list ends at, so its letters are still seen through the fade. */
const CUT_ROOM = 14;
/** Less than this is a rounding difference and nothing to scroll to. */
const SLACK = 4;

/**
 * A part of a card that scrolls when it does not fit. The last lines fade while more is below, so
 * nobody takes the visible part for all of it.
 */
export default function More({
  className,
  text = false,
  part,
  cut,
  children,
}: {
  className?: string;
  /** Its name in the card around it, for the styles. */
  part?: string;
  /** Holds nothing to focus, so the keyboard needs the scroller itself. */
  text?: boolean;
  /** Finds the first line of each part. A list that has to scroll ends just below one of them, so the
   *  fade lies over words that go on and never over half a button. */
  cut?: string;
  children: ReactNode;
}): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const read = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const rest = box.scrollHeight - box.clientHeight;
    box.toggleAttribute('data-more-below', rest > SLACK && rest - box.scrollTop > SLACK);
    setOverflows(rest > SLACK);
  }, []);
  const fit = useCallback(() => {
    const box = ref.current;
    if (!box || cut == null) return;
    box.style.maxHeight = '';
    const room = box.clientHeight;
    if (box.scrollHeight - room <= SLACK) return;
    const { top } = box.getBoundingClientRect();
    const ends = Array.from(box.querySelectorAll(cut), (line) =>
      Math.ceil(line.getBoundingClientRect().bottom - top + box.scrollTop + CUT_ROOM),
    );
    const end = ends.slice(1).reduce((best, at) => (at <= room ? Math.max(best, at) : best), 0);
    if (end > 0) box.style.maxHeight = `${end}px`;
  }, [cut]);
  const count = Children.count(children);
  useLayoutEffect(() => {
    fit();
    read();
  }, [fit, read, count]);
  useEffect(() => {
    const box = ref.current;
    if (box == null || typeof ResizeObserver === 'undefined') return undefined;
    const settle = () => {
      fit();
      read();
    };
    const observer = new ResizeObserver(settle);
    const observeChildren = () => {
      observer.disconnect();
      observer.observe(box);
      Array.from(box.children, (child) => observer.observe(child));
    };
    observeChildren();
    const mutations =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            observeChildren();
            settle();
          });
    mutations?.observe(box, { childList: true });
    window.addEventListener('resize', settle);
    /** A row that was just put in counts at once: a move is laid out before the observer reports. */
    box.addEventListener(PLACED, settle);
    return () => {
      mutations?.disconnect();
      observer.disconnect();
      window.removeEventListener('resize', settle);
      box.removeEventListener(PLACED, settle);
    };
  }, [fit, read, count]);
  return (
    <div
      ref={ref}
      onScroll={read}
      data-requests-part={part}
      tabIndex={text && overflows ? 0 : undefined}
      className={cn(
        'shrink overflow-y-auto overscroll-contain data-more-below:[mask-image:linear-gradient(to_bottom,black_calc(100%-2.25rem),transparent)]',
        className,
      )}
    >
      {children}
    </div>
  );
}
