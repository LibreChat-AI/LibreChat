import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, FocusEvent, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import EdgeFades from '~/components/ui/EdgeFades';
import { cn } from '~/utils';
import './fades.css';

const DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';
const PRIMARY_FOCUS_SELECTOR = 'button:not(:disabled)';
const FALLBACK_FOCUS_SELECTOR = '[href], [tabindex="0"]';

function rowTarget(rows: HTMLLIElement[], from: number) {
  const row = rows[Math.min(from, rows.length - 1)];
  return (
    row?.querySelector<HTMLElement>(PRIMARY_FOCUS_SELECTOR) ??
    row?.querySelector<HTMLElement>(FALLBACK_FOCUS_SELECTOR)
  );
}

/** An editor can outlive its opener or close before the list refreshes. */
export function afterRemoval(trigger: HTMLElement | null) {
  const row = trigger?.closest<HTMLLIElement>('li[data-list-index]');
  if (!row) return;
  const { listKey, listIndex } = row.dataset;
  return (section: HTMLElement | null) => {
    if (!section) return;
    const rows = Array.from(section.querySelectorAll<HTMLLIElement>('li[data-list-index]'));
    const index = rows.findIndex((item) => item.dataset.listKey === listKey);
    if (index >= 0) rows.splice(index, 1);
    return rowTarget(rows, index >= 0 ? index : Number(listIndex));
  };
}

export interface EmptyConfig {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  title: string;
}

/** Compact, single-row-height centered empty state for full-page capability lists. */
export function CompactEmpty({ icon: Icon, title }: EmptyConfig) {
  return (
    <div
      data-empty-state=""
      className="text-text-secondary flex min-h-12 w-full min-w-0 items-center justify-center gap-2 px-2 py-1.5 text-center text-sm wrap-anywhere"
    >
      <Icon className="text-text-tertiary size-4 shrink-0" aria-hidden="true" />
      <span>{title}</span>
    </div>
  );
}

interface Props<T> {
  items: readonly T[];
  getKey: (item: T) => string;
  renderItem: (item: T) => ReactNode;
  /** Optional list element id (for `aria-controls` on a disclosure trigger). */
  id?: string;
  /** Optional compact empty state; omit when an error notice or disclosure owns the empty case. */
  empty?: EmptyConfig;
  /** Resets scroll position and tracked focus when switching entities (e.g. agentId). */
  resetKey?: string;
  /** Smallest visible row count across the page's height breakpoints. */
  minRows?: number;
  className?: string;
}

/**
 * Full-page capability list shared by Tools, Selected skills, and unfolded All skills.
 * The page reserves whole rows according to the available height. Longer lists
 * scroll in place with edge fades, focus-ring scroll padding, scroll chaining at either end,
 * and focus handoff to the next row after a removal.
 */
export default function List<T>({
  items,
  getKey,
  renderItem,
  id,
  empty,
  resetKey,
  minRows = 3,
  className,
}: Props<T>) {
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const keys = useMemo(() => items.map(getKey), [items, getKey]);
  const scrolls = items.length > minRows;
  const [fade, setFade] = useState({ top: false, bottom: scrolls });

  const prevKeysRef = useRef<string[]>(keys);
  const prevResetKeyRef = useRef(resetKey);
  const lastFocusedRef = useRef<{ key: string; index: number; wasRemove: boolean } | null>(null);
  /** Stops waiting for the confirmation that removed a row to close. */
  const stopWaitingRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopWaitingRef.current?.(), []);

  const updateFades = useCallback(() => {
    const el = listRef.current;
    if (!el || !scrolls) {
      setFade((prev) => (prev.top || prev.bottom ? { top: false, bottom: false } : prev));
      return;
    }
    const hasLayout = el.scrollHeight > 0 || el.clientHeight > 0;
    const nextTop = hasLayout ? el.scrollTop > 1 : false;
    const nextBottom = hasLayout ? el.scrollTop + el.clientHeight < el.scrollHeight - 1 : true;
    setFade((prev) =>
      prev.top === nextTop && prev.bottom === nextBottom
        ? prev
        : { top: nextTop, bottom: nextBottom },
    );
  }, [scrolls]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el || !scrolls || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(updateFades);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrolls, updateFades]);

  useLayoutEffect(() => {
    updateFades();
  }, [scrolls, items.length, updateFades]);

  /** Gives the focus a removed row took with it to the next Remove button, or else to the row that
   *  stands in its place now. The section's Add button takes it once nothing can be removed.
   *  Focus that went elsewhere stays there. */
  const handOff = useCallback((from: number, wasRemove: boolean) => {
    const active = document.activeElement;
    if (active != null && active !== document.body && active !== document.documentElement) {
      return;
    }

    const rows = Array.from(
      listRef.current?.querySelectorAll<HTMLLIElement>('li[data-list-index]') ?? [],
    );
    let index = Math.min(from, rows.length - 1);
    let target: HTMLElement | null | undefined;
    if (wasRemove) {
      const removes = rows.map((row) =>
        row.querySelector<HTMLElement>('[data-row-remove]:not(:disabled)'),
      );
      const next = removes.findIndex((button, at) => at >= from && button != null);
      index = next === -1 ? removes.findLastIndex((button) => button != null) : next;
      target = removes[index];
    } else {
      target = rowTarget(rows, from);
    }
    if (!target) {
      rootRef.current
        ?.closest('section')
        ?.querySelector<HTMLElement>('[data-return-focus]:not(:disabled)')
        ?.focus();
      return;
    }
    target.focus();
    lastFocusedRef.current = { key: prevKeysRef.current[index], index, wasRemove };
  }, []);

  useLayoutEffect(() => {
    const prevKeys = prevKeysRef.current;
    const resetChanged = prevResetKeyRef.current !== resetKey;
    prevKeysRef.current = keys;
    prevResetKeyRef.current = resetKey;

    if (resetChanged) {
      stopWaitingRef.current?.();
      lastFocusedRef.current = null;
      if (listRef.current) {
        listRef.current.scrollTop = 0;
      }
      updateFades();
      return;
    }

    const tracked = lastFocusedRef.current;
    if (!tracked) {
      return;
    }

    const currentIndex = keys.indexOf(tracked.key);
    if (currentIndex !== -1) {
      tracked.index = currentIndex;
      return;
    }

    const prevIndex = prevKeys.indexOf(tracked.key);
    if (prevIndex === -1) {
      lastFocusedRef.current = null;
      return;
    }

    lastFocusedRef.current = null;
    const dialog = document.activeElement?.closest(DIALOG_SELECTOR);
    if (!dialog) {
      handOff(prevIndex, tracked.wasRemove);
      return;
    }
    /* The row was confirmed away, and the confirmation keeps the focus until it has closed. */
    stopWaitingRef.current?.();
    const observer = new MutationObserver(() => {
      if (dialog.isConnected) {
        return;
      }
      stopWaitingRef.current?.();
      handOff(prevIndex, tracked.wasRemove);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    stopWaitingRef.current = () => {
      observer.disconnect();
      stopWaitingRef.current = null;
    };
  }, [keys, resetKey, updateFades, handOff]);

  const handleFocusCapture = useCallback(
    (event: FocusEvent<HTMLUListElement>) => {
      const target = event.target as HTMLElement | null;
      const li = target?.closest<HTMLLIElement>('li[data-list-index]');
      if (!li || !listRef.current?.contains(li)) {
        return;
      }
      const index = Number(li.dataset.listIndex);
      const key = keys[index];
      if (key == null) {
        return;
      }
      lastFocusedRef.current = {
        key,
        index,
        wasRemove: target?.closest('[data-row-remove]') != null,
      };
    },
    [keys],
  );

  const handleBlurCapture = useCallback((event: FocusEvent<HTMLUListElement>) => {
    const next = event.relatedTarget as HTMLElement | null;
    if (next == null) {
      return;
    }
    if (listRef.current?.contains(next) || next.closest(DIALOG_SELECTOR) != null) {
      return;
    }
    lastFocusedRef.current = null;
  }, []);

  if (items.length === 0) {
    if (empty) {
      return (
        <div ref={rootRef} className="min-w-0">
          <CompactEmpty icon={empty.icon} title={empty.title} />
        </div>
      );
    }
    if (id != null) {
      return (
        <div ref={rootRef} className="-mx-2 min-w-0">
          <ul id={id} className="flex flex-col" />
        </div>
      );
    }
    return <div ref={rootRef} className="hidden" aria-hidden="true" />;
  }

  const fadeBoth = scrolls && fade.top && fade.bottom;
  let fadeEdge: 'top' | 'bottom' | undefined;
  if (scrolls && !fadeBoth) {
    if (fade.bottom) {
      fadeEdge = 'bottom';
    } else if (fade.top) {
      fadeEdge = 'top';
    }
  }

  return (
    <div ref={rootRef} className={cn('-mx-2 min-w-0', scrolls && 'relative')}>
      <ul
        ref={listRef}
        id={id}
        data-edge-fade={fadeEdge}
        onScroll={scrolls ? updateFades : undefined}
        onFocusCapture={handleFocusCapture}
        onBlurCapture={handleBlurCapture}
        className={cn(
          'flex flex-col',
          /* The room above, below and at the start is for a row's focus ring, which the list would
             cut off. */
          scrolls &&
            '-my-2 -ms-2 box-content max-h-[calc(var(--agent-list-rows,4)*var(--agent-row-height,3rem))] scroll-pt-7 scroll-pb-9 overflow-x-hidden overflow-y-auto py-2 ps-2',
          fadeBoth && 'scroll-edge-fade',
          className,
        )}
      >
        {items.map((item, index) => (
          <li
            key={keys[index]}
            data-list-index={index}
            data-list-key={keys[index]}
            className="min-w-0"
          >
            {renderItem(item)}
          </li>
        ))}
      </ul>
      {scrolls && <EdgeFades surface="page" />}
    </div>
  );
}
