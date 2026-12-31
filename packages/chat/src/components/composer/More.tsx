import { Children, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { cn } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';

/** Less than this is a rounding difference and nothing to scroll to. */
const SLACK = 4;

/**
 * A part of a menu that scrolls when it does not fit. The last lines fade while more is below, so
 * nobody takes the visible part for all of it.
 */
export default function More({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const read = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const rest = box.scrollHeight - box.clientHeight;
    box.toggleAttribute('data-more-below', rest > SLACK && rest - box.scrollTop > SLACK);
  }, []);
  const count = Children.count(children);
  useLayoutEffect(() => {
    read();
  }, [read, count]);
  useEffect(() => {
    const box = ref.current;
    if (box == null || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(read);
    const observeChildren = () => {
      observer.disconnect();
      observer.observe(box);
      Array.from(box.children, (part) => observer.observe(part));
    };
    observeChildren();
    const mutations =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            observeChildren();
            read();
          });
    mutations?.observe(box, { childList: true });
    window.addEventListener('resize', read);
    return () => {
      mutations?.disconnect();
      observer.disconnect();
      window.removeEventListener('resize', read);
    };
  }, [read, count]);
  return (
    <div
      ref={ref}
      onScroll={read}
      className={cn(
        'shrink overflow-y-auto overscroll-contain data-more-below:[mask-image:linear-gradient(to_bottom,black_calc(100%-2.25rem),transparent)]',
        className,
      )}
    >
      {children}
    </div>
  );
}
