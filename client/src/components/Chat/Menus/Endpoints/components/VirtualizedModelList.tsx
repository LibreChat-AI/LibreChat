import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { List } from 'react-virtualized';
import * as Ariakit from '@ariakit/react';
import { useRemScale } from '@librechat/client';
import type { ListRowProps } from 'react-virtualized';
import type { Endpoint } from '~/common';
import { EndpointModelItem } from './EndpointModelItem';

/** Matches the rendered height of a `CustomMenuItem` row (px-2 py-1 around a py-1 body). */
const ROW_HEIGHT = 36;
const OVERSCAN = 8;

interface VirtualizedModelListProps {
  endpoint: Endpoint;
  modelIds: string[];
  globalByName: Map<string, boolean>;
  isFavorite: (modelId: string) => boolean;
  onToggleFavorite: (modelId: string) => void;
  endpointIndex?: number;
  selectedModel?: string;
  /** Count of options rendered ahead of this list in the same listbox. */
  precedingOptionCount: number;
  /** Total selectable options in the surrounding listbox, when known. */
  listboxSetSize?: number;
}

/**
 * Windowed model list for endpoints with very large model sets (agents, mainly).
 *
 * Only the visible slice is mounted, so the per-row costs — Ariakit composite
 * registration, the active-item subscription, and ~12 DOM nodes each — stay
 * bounded no matter how many agents the user can see.
 *
 * Ariakit's composite only knows about mounted rows, so arrow-keying to the edge
 * of the window would otherwise find no next item and let focus escape the nested
 * menu, closing it. `handleBoundaryNavigation` catches that case: it scrolls the
 * next index into the window, waits for the row to mount, then moves the composite
 * onto it. Navigation inside the window is left entirely to Ariakit, whose own
 * `scrollIntoView` drives the list's scroll position.
 */
export default function VirtualizedModelList({
  endpoint,
  modelIds,
  globalByName,
  isFavorite,
  onToggleFavorite,
  endpointIndex,
  selectedModel,
  precedingOptionCount,
  listboxSetSize,
}: VirtualizedModelListProps) {
  const initial = useRef(selectedModel);
  const pending = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const combobox = Ariakit.useComboboxContext();
  const remScale = useRemScale();
  const indexSuffix = endpointIndex != null ? `-${endpointIndex}` : '';
  const rowCount = modelIds.length;

  const rowHeight = ROW_HEIGHT * remScale;
  const total = rowCount * rowHeight;
  const [viewport, setViewport] = useState({ top: 0, height: 0, width: 0 });

  useLayoutEffect(() => {
    const group = containerRef.current;
    const list = group?.closest<HTMLElement>('[role="listbox"]');
    if (!group || !list) {
      return;
    }

    /** The positioned listbox is the offset parent. Headings, Marketplace and earlier
     * groups all occupy space in it, even when none of their rows are mounted. */
    const measure = () => {
      if (initial.current && list.clientHeight) {
        const index = modelIds.indexOf(initial.current);
        if (index >= 0) {
          list.scrollTop = Math.max(
            0,
            group.offsetTop + (index + 1) * rowHeight - list.clientHeight,
          );
          initial.current = undefined;
        }
      }
      const offset = list.scrollTop - group.offsetTop;
      const top = Math.min(total, Math.max(0, offset));
      const height = Math.max(0, Math.min(total, offset + list.clientHeight) - top);
      const width = group.offsetWidth;
      setViewport((prev) =>
        prev.top === top && prev.height === height && prev.width === width
          ? prev
          : { top, height, width },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    observer.observe(group);
    list.addEventListener('scroll', measure);
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', measure);
    };
  }, [modelIds, rowHeight, total]);

  useLayoutEffect(() => {
    const group = containerRef.current;
    const list = group?.closest<HTMLElement>('[role="listbox"]');
    const input = list?.parentElement?.querySelector('input');
    if (!combobox || !group || !list || !input) {
      return;
    }

    const handleBoundaryNavigation = (event: KeyboardEvent) => {
      const { key } = event;
      if (
        event.target !== input ||
        event.defaultPrevented ||
        event.isComposing ||
        event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey
      ) {
        return;
      }
      pending.current = null;
      const edge = key === 'Home' || key === 'End';
      if (
        (key === 'Home' && input.selectionStart !== 0) ||
        (key === 'End' && input.selectionEnd !== input.value.length)
      ) {
        return;
      }
      let target: number;
      switch (key) {
        case 'ArrowDown':
        case 'ArrowUp': {
          const activeId = combobox.getState().activeId;
          const active = activeId ? document.getElementById(activeId) : null;
          const position = Number(active?.getAttribute('aria-posinset'));
          // Scrolling can unmount the active option. Let Ariakit pick a mounted row.
          if (!Number.isInteger(position) || position < 1) {
            return;
          }
          target = position + (key === 'ArrowDown' ? 1 : -1);
          break;
        }
        case 'Home':
          target = 1;
          break;
        case 'End':
          target = listboxSetSize ?? precedingOptionCount + rowCount;
          break;
        default:
          return;
      }

      const mounted = list.querySelector<HTMLElement>(`[aria-posinset="${target}"]`);
      if (mounted) {
        if (edge) {
          event.preventDefault();
          event.stopPropagation();
          mounted.scrollIntoView({ block: 'nearest' });
          combobox.move(mounted.id);
        }
        return;
      }
      const index = target - precedingOptionCount - 1;
      if (index < 0 || index >= rowCount) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const top = group.offsetTop + index * rowHeight;
      list.scrollTop =
        key === 'Home'
          ? 0
          : Math.max(top + rowHeight - list.clientHeight, Math.min(list.scrollTop, top));
      pending.current = target;
    };
    // Intercept before Ariakit forwards the key to the active option in React's
    // capture phase. At the input it has already moved to the next mounted row.
    document.addEventListener('keydown', handleBoundaryNavigation, true);
    return () => {
      pending.current = null;
      document.removeEventListener('keydown', handleBoundaryNavigation, true);
    };
  }, [combobox, listboxSetSize, precedingOptionCount, rowCount, rowHeight]);

  /** A scroll can take more than one frame to mount a new window. Move focus only
   * after React has committed the target and Ariakit has registered its option. */
  useLayoutEffect(() => {
    const target = pending.current;
    if (target == null || !combobox) {
      return;
    }
    const row = containerRef.current?.querySelector<HTMLElement>(`[aria-posinset="${target}"]`);
    if (!row) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (pending.current === target && row.isConnected) {
        pending.current = null;
        combobox.move(row.id);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [combobox, viewport]);

  const rowRenderer = useCallback(
    ({ index, key, style }: ListRowProps) => {
      const modelId = modelIds[index];
      return (
        <div key={key} style={style} data-row-index={index}>
          <EndpointModelItem
            modelId={modelId}
            endpoint={endpoint}
            isGlobal={globalByName.get(modelId) ?? false}
            isFavorite={isFavorite(modelId)}
            onToggleFavorite={onToggleFavorite}
            posInSet={precedingOptionCount + index + 1}
            setSize={listboxSetSize ?? precedingOptionCount + rowCount}
          />
        </div>
      );
    },
    [
      globalByName,
      endpoint,
      isFavorite,
      listboxSetSize,
      modelIds,
      onToggleFavorite,
      precedingOptionCount,
      rowCount,
    ],
  );

  return (
    <div
      ref={containerRef}
      data-endpoint-models={`${endpoint.value}${indexSuffix}`}
      className="w-0 min-w-full"
      style={{ height: total }}
    >
      {viewport.height > 0 && (
        <List
          autoHeight
          scrollTop={viewport.top}
          width={viewport.width}
          height={viewport.height}
          rowCount={rowCount}
          rowHeight={rowHeight}
          overscanRowCount={OVERSCAN}
          rowRenderer={rowRenderer}
          className="overflow-visible! outline-hidden!"
          /**
           * `List` spreads its props onto the underlying `Grid`, whose defaults are
           * `role="grid"`, `containerRole="row"` and `tabIndex={0}`. Left alone, that puts a
           * focusable grid between Ariakit's listbox and its options: tabbing out of the
           * search field lands on the wrapper instead of a row, where the combobox no longer
           * owns the keystroke, and the grid/row semantics fight the surrounding listbox.
           * Neutralise both so focus and ARIA stay with the combobox items.
           */
          role="presentation"
          containerRole="presentation"
          tabIndex={-1}
        />
      )}
    </div>
  );
}
