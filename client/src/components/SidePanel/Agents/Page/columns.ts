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
  return { node, ref: setNode };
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
  return { ...useObserved(read, change), split };
}

/** Tells the page's stylesheet how wide the scrollbar of the node is, which differs by browser
 *  and is nothing on a touch screen, so that the space at both sides of the page stays equal. */
export function useScrollbar() {
  const [read] = useState(
    () => (node: HTMLElement) =>
      node.style.setProperty('--agent-scrollbar', `${node.offsetWidth - node.clientWidth}px`),
  );
  return useObserved(read).ref;
}

/** The left cards are separate flex containers. Share the intrinsic widths of their
 * captions, never the values or validation messages beside them. */
export function useLabels(
  node: HTMLElement | null,
  id?: string,
  remote?: boolean,
  history?: boolean,
) {
  useLayoutEffect(() => {
    if (!node) return;
    const labels = node.querySelectorAll<HTMLElement>(
      '[data-agent-field] > span:first-child, [data-agent-field] > div:first-child > label, [data-agent-field] > h3, [data-agent-details] .grid > label',
    );
    const fit = () => {
      let width = 0;
      for (const label of labels) width = Math.max(width, label.getBoundingClientRect().width);
      if (width) node.style.setProperty('--agent-label', `${Math.ceil(width)}px`);
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(fit);
    for (const label of labels) observer.observe(label);
    return () => observer.disconnect();
  }, [node, id, remote, history]);
}
