import { useRef, useState, useLayoutEffect } from 'react';

interface Keyed {
  key: string;
}

/**
 * Measures rendered chip widths keyed by id so the composer bar can decide
 * whether every chip fits inline without reordering them.
 */
export default function useChipWidths<T extends Keyed>(
  items: T[],
): {
  /** Put this on whatever encloses the chips; they are found by role, so they
   *  may be split across several containers. */
  rootRef: React.RefObject<HTMLDivElement>;
  /** Measured chip widths by key, pruning any chip that has left. */
  widths: Record<string, number>;
} {
  const rootRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<Record<string, number>>({});

  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const measured: Record<string, number> = {};
    /* Queried by role rather than walked as children: the caller may split the
       chips across rows. Document order matches `items`. */
    root.querySelectorAll<HTMLElement>('[role="listitem"]').forEach((node, index) => {
      const key = items[index]?.key;
      const width = node.offsetWidth;
      if (key != null && width > 0) {
        measured[key] = width;
      }
    });

    setWidths((prev) => {
      const next: Record<string, number> = {};
      let changed = false;
      /* Only live chips are carried over, so a width cannot outlive the chip it
         belongs to and linger when it comes back. */
      for (const item of items) {
        const width = measured[item.key] ?? prev[item.key];
        if (width != null) {
          next[item.key] = width;
        }
        if (next[item.key] !== prev[item.key]) {
          changed = true;
        }
      }
      if (!changed && Object.keys(next).length === Object.keys(prev).length) {
        return prev;
      }
      return next;
    });
  }, [items]);

  return { rootRef, widths };
}
