import React, { useCallback, useLayoutEffect, useMemo, useRef, useState, useEffect } from 'react';
import { OGDialog, useMediaQuery } from '@librechat/client';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import type { Range } from '@tanstack/react-virtual';
import type t from 'librechat-data-provider';
import type { MorphOffset } from './morph';
import { computeCardOffset, MORPH_CLOSE_MS, ZERO_MORPH_OFFSET } from './morph';
import { useGetAgentByIdQuery } from '~/data-provider/Agents';
import AgentDetailContent from './AgentDetailContent';
import { useAuthContext } from '~/hooks';
import AgentCard from './AgentCard';

const isAgentUnavailableError = (error: unknown): boolean => {
  if (
    error == null ||
    typeof error !== 'object' ||
    !('response' in error) ||
    error.response == null ||
    typeof error.response !== 'object' ||
    !('status' in error.response)
  ) {
    return false;
  }
  return error.response.status === 403 || error.response.status === 404;
};
const mergeRevalidatedAgent = (agent: t.Agent, revalidatedAgent: t.Agent | undefined): t.Agent =>
  revalidatedAgent == null ? agent : { ...agent, ...revalidatedAgent };

interface VirtualizedAgentGridProps {
  agents: t.Agent[];
  scrollElementRef: React.RefObject<HTMLElement>;
  label: string;
  hasNextPage: boolean;
  isFetching: boolean;
  onLoadMore: () => void;
  onSelectAgent?: (agent: t.Agent) => void;
  /**
   * Rendered whenever the marketplace has something else to say — no results, or a
   * failure it is recovering from. It lives here rather than beside this component
   * because this grid owns the detail dialog and the focus it has to hand back: a parent
   * that swapped the grid out for those states would tear an open dialog down mid-flight
   * and strand keyboard focus. Rows that are already loaded keep their place; the
   * placeholder follows them instead of replacing them.
   */
  placeholder?: React.ReactNode;
  /**
   * Height the placeholder reserves at the top of the scroll frame while it is pinned
   * there. A focused row that the reserve does not already clear is scrolled out from
   * under it, which is the case for a row the reader had already scrolled past.
   */
  placeholderInset?: number;
  /** The scroll frame is shared with other content: never reset or re-anchor its scroll. */
  embedded?: boolean;
}

const OVERSCAN_ROWS = 2;
const WINDOW_THRESHOLD = 32;
const FOCUSABLE = 'button:not(:disabled), a[href]';

/** The card grid and workspace rows share one selection, revalidation and close lifecycle. */
export function useDetails({
  agents = [],
  trigger,
}: {
  agents?: t.Agent[];
  trigger?: React.RefObject<HTMLElement | null>;
}) {
  const opener = useRef<HTMLElement | null>(null);
  const focusReturnRef = trigger ?? opener;
  const viewerName = useAuthContext().user?.name;
  /**
   * `closing` keeps the dialog mounted briefly after Radix reports a close so the
   * compositor exit can finish and Radix's focus restoration lands cleanly on the
   * originating card before unmount.
   */
  const [selection, setSelection] = useState<{
    agent: t.Agent;
    phase: 'open' | 'closing';
    origin: MorphOffset;
  } | null>(null);
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const closeTimerRef = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(closeTimerRef.current), []);

  const index = selection ? agents.findIndex((agent) => agent.id === selection.agent.id) : -1;
  const selectedIndex = index < 0 ? undefined : index;
  /**
   * Missing from the cursor window is not proof of deletion: sorting, paging, and scope
   * changes can all move a row out of the loaded pages. Ask the per-agent endpoint instead;
   * it enforces the current access check. While that request is in flight, action controls
   * stay inert, but a transient non-403/404 failure does not permanently mark the agent gone.
   */
  const selectedAgentQuery = useGetAgentByIdQuery(selection?.agent.id, {
    enabled: selection != null,
    staleTime: 0,
    refetchOnMount: 'always',
  });
  const selectedAgentUnavailable =
    selection != null && isAgentUnavailableError(selectedAgentQuery.error);
  const selectedAgentChecking =
    selection != null && selectedAgentQuery.isFetching && !selectedAgentUnavailable;
  const revalidateSelectedAgent = selectedAgentQuery.refetch;
  const selectedAgentId = selection?.agent.id;
  useEffect(() => {
    if (selectedAgentId != null && selectedIndex == null) {
      /* A missing cursor-window row may just have moved pages, so revalidate the
         captured id when the refresh actually removes it instead of inferring deletion. */
      void revalidateSelectedAgent();
    }
  }, [revalidateSelectedAgent, selectedAgentId, selectedIndex]);
  /**
   * The open dialog reads the row the list holds now, not the one it was opened from: a
   * background refresh can land a newer description, avatar, support contact or
   * conversation starter while the dialog is up, and a starter must not launch a chat
   * with text its owner has already replaced.
   *
   * Out of the window there is no row, and the per-agent endpoint is authoritative only
   * for what it returns: its VIEW response carries no `category`
   * (`api/server/controllers/agents/v1.js`), so replacing the captured row outright would
   * drop the badge off an agent that still has one. The revalidated fields are therefore
   * laid over the snapshot — fresh where the endpoint speaks, captured where it is silent.
   */
  let selectedAgent: t.Agent | null = null;
  if (selection != null) {
    if (selectedIndex != null) {
      selectedAgent = mergeRevalidatedAgent(agents[selectedIndex], selectedAgentQuery.data);
    } else if (selectedAgentQuery.data != null) {
      selectedAgent = mergeRevalidatedAgent(selection.agent, selectedAgentQuery.data);
    } else {
      selectedAgent = selection.agent;
    }
  }

  const open = useCallback(
    (agent: t.Agent, cardElement: HTMLElement | null) => {
      opener.current = cardElement;
      clearTimeout(closeTimerRef.current);
      const origin = reducedMotion ? ZERO_MORPH_OFFSET : computeCardOffset(cardElement);
      setSelection({ agent, phase: 'open', origin });
    },
    [reducedMotion],
  );
  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        return;
      }
      clearTimeout(closeTimerRef.current);
      const closeOrigin = reducedMotion
        ? ZERO_MORPH_OFFSET
        : computeCardOffset(focusReturnRef.current);
      setSelection((current) =>
        current == null ? current : { ...current, phase: 'closing', origin: closeOrigin },
      );
      closeTimerRef.current = setTimeout(
        () => setSelection(null),
        reducedMotion ? 0 : MORPH_CLOSE_MS,
      );
    },
    [reducedMotion, focusReturnRef],
  );

  const details = (
    <OGDialog
      open={selection?.phase === 'open'}
      onOpenChange={handleOpenChange}
      triggerRef={focusReturnRef}
    >
      {selection != null && selectedAgent != null && (
        <AgentDetailContent
          key={selectedAgent.id}
          agent={selectedAgent}
          viewerName={viewerName}
          morph={selection.phase}
          originOffset={selection.origin}
          actionsUnavailable={selectedAgentUnavailable}
          actionsDisabled={selectedAgentChecking}
        />
      )}
    </OGDialog>
  );

  return { open, details, selection };
}

/** One measured row per virtual item preserves the existing 1–4-column card layout. */
export default function VirtualizedAgentGrid({
  agents,
  scrollElementRef,
  label,
  hasNextPage,
  isFetching,
  onLoadMore,
  onSelectAgent,
  placeholder,
  placeholderInset = 0,
  embedded,
}: VirtualizedAgentGridProps) {
  const [listElement, setListElement] = useState<HTMLDivElement | null>(null);
  const [hostElement, setHostElement] = useState<HTMLDivElement | null>(null);
  const [layout, setLayout] = useState({ columns: 1, width: 0, gap: 20, margin: 0, estimate: 300 });
  const viewerName = useAuthContext().user?.name;
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(null);
  const selectedTriggerRef = useRef<HTMLButtonElement>(null);
  // Return focus to the grid when a refresh removes the selected card.
  const focusReturnRef = useRef<HTMLButtonElement | HTMLDivElement | null>(null);

  const { open: openDetails, selection, details } = useDetails({ agents, trigger: focusReturnRef });
  const resizeAnchorRef = useRef<number | null>(null);
  const focusedElementRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<{ id: string; backwards: boolean } | null>(null);
  const rowCount = Math.ceil(agents.length / layout.columns);
  const windowed = agents.length > WINDOW_THRESHOLD;

  const indexById = useMemo(() => {
    const indexes = new Map<string, number>();
    for (let index = 0; index < agents.length; index++) {
      indexes.set(agents[index].id, index);
    }
    return indexes;
  }, [agents]);
  const focusedIndex = focusedAgentId == null ? undefined : indexById.get(focusedAgentId);
  const selectedIndex = selection ? indexById.get(selection.agent.id) : undefined;
  const focusedRow = focusedIndex == null ? undefined : Math.floor(focusedIndex / layout.columns);
  const selectedRow =
    selectedIndex == null ? undefined : Math.floor(selectedIndex / layout.columns);

  const getScrollElement = useCallback(() => scrollElementRef.current, [scrollElementRef]);
  const estimateSize = useCallback(() => layout.estimate, [layout.estimate]);
  const getItemKey = useCallback(
    (index: number) => `${layout.columns}:${agents[index * layout.columns]?.id ?? index}`,
    [agents, layout.columns],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      const indexes = defaultRangeExtractor(range);
      for (const row of [focusedRow, selectedRow]) {
        if (row != null && row < range.count && !indexes.includes(row)) {
          indexes.push(row);
        }
      }
      return indexes.sort((a, b) => a - b);
    },
    [focusedRow, selectedRow],
  );
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    enabled: listElement != null && layout.width > 0 && scrollElementRef.current != null,
    count: rowCount,
    getScrollElement,
    estimateSize,
    getItemKey,
    rangeExtractor,
    overscan: OVERSCAN_ROWS,
    gap: layout.gap,
    scrollMargin: layout.margin,
  });

  useLayoutEffect(() => {
    const frame = scrollElementRef.current;
    if (!listElement || !frame) {
      return;
    }
    if (!embedded) {
      frame.scrollTop = 0;
    }
    const updateLayout = () => {
      const rect = listElement.getBoundingClientRect();
      if (rect.width === 0) {
        return;
      }
      const style = getComputedStyle(listElement);
      const columns = Math.max(1, Math.min(4, style.gridTemplateColumns.split(' ').length));
      const fontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const next = {
        columns,
        width: rect.width,
        gap: parseFloat(style.rowGap) || 0,
        margin: rect.top - frame.getBoundingClientRect().top - frame.clientTop + frame.scrollTop,
        estimate: fontSize * 18.75,
      };
      const previous = layoutRef.current;
      if (
        previous.width === next.width &&
        previous.columns === next.columns &&
        previous.gap === next.gap &&
        previous.margin === next.margin &&
        previous.estimate === next.estimate
      ) {
        return;
      }
      if (previous.width > 0 && previous.columns !== columns) {
        resizeAnchorRef.current = (virtualizer.range?.startIndex ?? 0) * previous.columns;
      }
      layoutRef.current = next;
      setLayout(next);
    };
    const observer = new ResizeObserver(updateLayout);
    /* Content above the grid (a banner, a rail) moves it without resizing it or the frame. */
    const observeChildren = () => {
      observer.disconnect();
      observer.observe(listElement);
      observer.observe(frame);
      Array.from(frame.children).forEach((child) => observer.observe(child));
      updateLayout();
    };
    observeChildren();
    const mutations = new MutationObserver(observeChildren);
    mutations.observe(frame, { childList: true });
    return () => {
      observer.disconnect();
      mutations.disconnect();
    };
  }, [listElement, scrollElementRef, virtualizer, embedded]);

  useLayoutEffect(() => {
    const anchor = resizeAnchorRef.current;
    if (anchor == null || rowCount === 0) {
      return;
    }
    resizeAnchorRef.current = null;
    if (embedded) {
      return;
    }
    virtualizer.scrollToIndex(Math.min(rowCount - 1, Math.floor(anchor / layout.columns)), {
      align: 'start',
    });
  }, [layout.columns, rowCount, virtualizer, embedded]);

  const virtualRows = virtualizer.getVirtualItems();
  const visibleEnd = virtualizer.range?.endIndex;
  useEffect(() => {
    if (
      hasNextPage &&
      !isFetching &&
      visibleEnd != null &&
      visibleEnd + OVERSCAN_ROWS >= rowCount - 1
    ) {
      onLoadMore();
    }
  }, [hasNextPage, isFetching, onLoadMore, rowCount, visibleEnd]);

  const handleSelect = useCallback(
    (agent: t.Agent) => {
      const index = indexById.get(agent.id);
      const cardElement =
        index != null && listElement != null
          ? listElement.querySelector<HTMLElement>(`[data-agent-index="${index}"]`)
          : null;
      setFocusedAgentId(agent.id);
      openDetails(agent, cardElement);
      onSelectAgent?.(agent);
    },
    [indexById, listElement, onSelectAgent, openDetails],
  );
  const handleFocus = useCallback(
    (event: React.FocusEvent<HTMLDivElement>) => {
      if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target)) {
        return;
      }
      const item = event.target.closest<HTMLElement>('[data-agent-index]');
      const agent = item ? agents[Number(item.dataset.agentIndex)] : undefined;
      if (agent) {
        setFocusedAgentId(agent.id);
        if (event.target instanceof HTMLElement) {
          focusedElementRef.current = event.target;
        }
      }
    },
    [agents],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        event.key !== 'Tab' ||
        !(event.target instanceof HTMLElement) ||
        !event.currentTarget.contains(event.target)
      ) {
        return;
      }
      const item = event.target.closest<HTMLElement>('[data-agent-index]');
      if (!item) {
        return;
      }
      const controls = item.querySelectorAll<HTMLElement>(FOCUSABLE);
      const boundary = event.shiftKey ? controls[0] : controls[controls.length - 1];
      if (event.target !== boundary) {
        return;
      }
      const index = Number(item.dataset.agentIndex) + (event.shiftKey ? -1 : 1);
      const nextAgent = agents[index];
      if (!nextAgent || event.currentTarget.querySelector(`[data-agent-index="${index}"]`)) {
        return;
      }
      event.preventDefault();
      pendingFocusRef.current = { id: nextAgent.id, backwards: event.shiftKey };
      setFocusedAgentId(nextAgent.id);
      virtualizer.scrollToIndex(Math.floor(index / layout.columns), { align: 'auto' });
    },
    [agents, layout.columns, virtualizer],
  );

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    const index = pending ? indexById.get(pending.id) : undefined;
    if (!pending || index == null || !listElement) {
      return;
    }
    const item = listElement.querySelector(`[data-agent-index="${index}"]`);
    const controls = item?.querySelectorAll<HTMLElement>(FOCUSABLE);
    const target = pending.backwards ? controls?.[controls.length - 1] : controls?.[0];
    if (target) {
      pendingFocusRef.current = null;
      target.focus();
    }
  }, [focusedAgentId, indexById, listElement, virtualRows]);
  /**
   * Virtual row keys intentionally follow the first agent in each row so measured rows can be
   * recycled. When a reorder changes that key, React removes the focused trigger; restore the
   * same agent only when that removal actually left focus on the document body, never when the
   * user has moved focus elsewhere or while a detail dialog is open over the grid.
   */
  useLayoutEffect(() => {
    const focusedElement = focusedElementRef.current;
    if (
      selection?.phase === 'open' ||
      focusedAgentId == null ||
      focusedElement == null ||
      focusedElement.isConnected ||
      document.activeElement !== document.body ||
      !listElement
    ) {
      return;
    }
    const index = indexById.get(focusedAgentId);
    if (index == null) {
      return;
    }
    const item = listElement.querySelector(`[data-agent-index="${index}"]`);
    const target = item?.querySelector<HTMLElement>(FOCUSABLE);
    if (target) {
      focusedElementRef.current = target;
      target.focus();
    }
  }, [focusedAgentId, indexById, listElement, selection?.phase, virtualRows]);

  /**
   * The pinned placeholder reserves its height at the top of the content, so the rows
   * start below it — but a row the reader has already scrolled past still travels under
   * it. A focused card there would carry a focus ring nobody can see, so the frame
   * scrolls back by the overlap, which the reserve has made room for. Only the focused
   * card is moved into view: the reader's own scroll position is otherwise left alone.
   */
  useLayoutEffect(() => {
    const frame = scrollElementRef.current;
    const focusedElement = focusedElementRef.current;
    if (
      placeholderInset <= 0 ||
      frame == null ||
      focusedElement == null ||
      !focusedElement.isConnected ||
      document.activeElement !== focusedElement
    ) {
      return;
    }
    const obstructedUntil = frame.getBoundingClientRect().top + frame.clientTop + placeholderInset;
    const overlap = obstructedUntil - focusedElement.getBoundingClientRect().top;
    if (overlap > 0) {
      frame.scrollTop = Math.max(0, frame.scrollTop - overlap);
    }
  }, [focusedAgentId, placeholderInset, scrollElementRef, virtualRows]);

  /* Runs after every commit so the ref is current when `OGDialog` reads it on close: the
     card's own trigger while it is mounted, the grid once it is not. */
  useLayoutEffect(() => {
    focusReturnRef.current = selectedTriggerRef.current ?? hostElement;
  });

  const rows = windowed
    ? virtualRows
    : Array.from({ length: rowCount }, (_, index) => ({ index, key: getItemKey(index), start: 0 }));
  const columns = `repeat(${layout.columns}, minmax(0, 1fr))`;

  return (
    <>
      {/* Stays mounted in both states so the dialog always has somewhere to hand focus
          back to, even when the refresh that removed the selected agent also emptied the
          marketplace. */}
      <div ref={setHostElement} tabIndex={-1} className="min-w-0 focus-visible:outline-hidden">
        {/* The rows stay mounted while the marketplace has something else to say: replacing
            the list collapses its scrollable height, the browser clamps the scroll position to
            the shorter document, and the remount that follows a recovery starts the list at
            the top again — so a transient pagination failure would send someone browsing deep
            in the marketplace back to the first row. The placeholder therefore sits beside the
            rows rather than in their place, and before them, so recovery is first in reading
            and keyboard order: a failure card pins itself to the top of the scroll frame,
            where placing it after the rows would have made keyboard users traverse every
            loaded agent to reach Retry. With no rows there is no height to keep, and the
            placeholder is all there is to show. */}
        {placeholder}
        {agents.length > 0 && (
          <div
            role="list"
            tabIndex={-1}
            ref={setListElement}
            className="relative grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,max(20rem,calc((100%_-_3.75rem)/4))),1fr))] gap-5"
            style={windowed ? { height: virtualizer.getTotalSize() } : undefined}
            aria-label={label}
            onFocusCapture={handleFocus}
            onKeyDownCapture={handleKeyDown}
          >
            {rows.map((row) => {
              const cards: React.ReactNode[] = [];
              const end = Math.min((row.index + 1) * layout.columns, agents.length);
              for (let index = row.index * layout.columns; index < end; index++) {
                const agent = agents[index];
                const selected = selection?.agent.id === agent.id;
                cards.push(
                  <div
                    key={agent.id}
                    role="listitem"
                    aria-posinset={index + 1}
                    aria-setsize={agents.length}
                    data-agent-index={index}
                    className="h-full min-w-0"
                  >
                    <AgentCard
                      agent={agent}
                      viewerName={viewerName}
                      onSelect={handleSelect}
                      expanded={selected && selection.phase === 'open'}
                      ref={selected ? selectedTriggerRef : undefined}
                    />
                  </div>,
                );
              }
              return (
                <div
                  key={row.key}
                  role="presentation"
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className={
                    windowed
                      ? 'absolute top-0 left-0 grid w-full grid-cols-(--agent-columns) items-stretch gap-5'
                      : 'relative col-span-full grid grid-cols-(--agent-columns) items-stretch gap-5'
                  }
                  style={
                    {
                      '--agent-columns': columns,
                      transform: windowed
                        ? `translateY(${row.start - layout.margin}px)`
                        : undefined,
                    } as React.CSSProperties
                  }
                >
                  {cards}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {details}
    </>
  );
}
