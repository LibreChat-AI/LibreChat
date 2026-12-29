import { useLayoutEffect, useState } from 'react';

function useObserved(read: (node: HTMLElement) => void, change?: unknown) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!node) {
      return;
    }
    read(node);
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => read(node));
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, read, change]);
  return setNode;
}

/**
 * Whether the page's stylesheet has laid the form out in two columns. The stylesheet decides, by
 * the width the form has, and this only reads it: the parts have to follow each other in the
 * document as they are seen, which is another order in two columns than in one.
 * A `change` that is known to move the width is read at once, before anything is drawn.
 */
export default function useColumns(change?: unknown) {
  const [split, setSplit] = useState(false);
  const [read] = useState(
    () => (node: HTMLElement) =>
      setSplit(getComputedStyle(node).gridTemplateColumns.trim().split(/\s+/).length > 1),
  );
  return { ref: useObserved(read, change), split };
}

/** Tells the page's stylesheet how wide the scrollbar of the node is, which differs by browser
 *  and is nothing on a touch screen, so that the space at both sides of the page stays equal. */
export function useScrollbar() {
  const [read] = useState(
    () => (node: HTMLElement) =>
      node.style.setProperty('--agent-scrollbar', `${node.offsetWidth - node.clientWidth}px`),
  );
  return useObserved(read);
}
