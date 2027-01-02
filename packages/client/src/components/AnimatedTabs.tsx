import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import * as Ariakit from '@ariakit/react';
import type { ElementRef, JSX } from 'react';
import { cn, disabledInkClasses } from '~/utils';
import './AnimatedTabs.css';

export interface TabItem {
  id?: string;
  label: React.ReactNode;
  /** Shown before the label. Decoration only: the label has to say it all. */
  icon?: React.ReactNode;
  /** The tab's own panel. Leave it out when the tabs filter one shared panel (`children`). */
  content?: React.ReactNode;
  disabled?: boolean;
}

export interface AnimatedTabsProps {
  tabs: TabItem[];
  className?: string;
  tabListClassName?: string;
  tabClassName?: string;
  tabPanelClassName?: string;
  tabListProps?: Ariakit.TabListProps;
  containerClassName?: string;
  defaultSelectedId?: string;
  /** Controlled selection, for tabs that act as filters the caller owns. */
  selectedId?: string;
  onSelectedIdChange?: (id: string) => void;
  tone?: 'default' | 'muted';
  /** `page` draws a full page's underline tabs: spaced labels in body weight, quiet until
   *  hovered or chosen. A row wider than the page scrolls instead of widening it. */
  variant?: 'default' | 'page';
  /** One panel every tab shows, such as a list the tabs filter, in place of each tab's own
   *  `content`. It stays mounted across tab changes, so it does not slide. */
  children?: React.ReactNode;
}

function usePrevious<T>(value: T) {
  const ref = useRef<T | undefined>(undefined);
  useEffect(() => {
    ref.current = value;
  }, [value]);
  return ref.current;
}

/* The shared Button's ring, drawn inside the row: the rows scroll sideways and cut off anything
 * outside it, the transparent outline of forced colours included. */
const TAB_RING =
  'focus-visible:ring-focus-control rounded-lg focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset forced-colors:focus-visible:-outline-offset-2';

/* A page tab is only as wide as its label, so its ring is a little wider than the tab; the row
 * keeps that much room at both ends. High contrast already outlines the tab itself. */
const PAGE_TAB_RING =
  'after:ring-focus-control focus-visible:outline-none after:pointer-events-none after:absolute after:-inset-x-2 after:top-0 after:bottom-1.5 after:rounded-lg after:ring-inset focus-visible:after:ring-2 forced-colors:focus-visible:after:outline-2 forced-colors:focus-visible:after:-outline-offset-2 high-contrast:after:hidden';

const Tab = forwardRef<ElementRef<typeof Ariakit.Tab>, Ariakit.TabProps>(function Tab(props, ref) {
  return (
    <Ariakit.Tab
      ref={ref}
      {...props}
      className={cn(
        'animated-tab aria-selected:text-text-primary flex items-center justify-center gap-2 border-none text-sm font-medium whitespace-nowrap transition-colors select-none aria-disabled:opacity-50 motion-reduce:transition-none',
        disabledInkClasses,
        props.className,
      )}
    />
  );
});

const TabPanel = forwardRef<ElementRef<typeof Ariakit.TabPanel>, Ariakit.TabPanelProps>(
  function TabPanel(props, ref) {
    const tab = Ariakit.useTabContext();
    const previousTabId = usePrevious(Ariakit.useStoreState(tab, 'selectedId'));
    const wasOpen = props.tabId && previousTabId === props.tabId;

    return (
      <Ariakit.TabPanel
        ref={ref}
        {...props}
        data-was-open={wasOpen || undefined}
        className={`animated-tab-panel max-w-full ${props.className || ''}`}
      />
    );
  },
);

/** The one panel filter tabs share: labelled by whichever tab is selected. */
function SharedPanel({ className, children }: { className?: string; children: React.ReactNode }) {
  const tab = Ariakit.useTabContext();
  const selectedId = Ariakit.useStoreState(tab, 'selectedId');
  return (
    <Ariakit.TabPanel tabId={selectedId} className={className}>
      {children}
    </Ariakit.TabPanel>
  );
}

interface AnimatedTabListProps {
  tabs: TabItem[];
  tabIds: string[];
  tabListClassName: string;
  tabClassName: string;
  tabListProps: Ariakit.TabListProps;
  tone: 'default' | 'muted';
  variant: 'default' | 'page';
}

interface IndicatorRect {
  left: number;
  width: number;
}

const INDICATOR_DURATION_MS = 200;
const INDICATOR_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Measures a tab button inside its scrollable tab list in padding-box coordinates.
 * Using `getBoundingClientRect()` avoids integer rounding drift and handles scrolled
 * LTR and RTL tab lists; falls back to `offsetLeft`/`offsetWidth` in layout-less
 * environments (jsdom).
 */
function measureTabRect(tabList: HTMLElement, activeTab: HTMLElement): IndicatorRect | null {
  const listRect = tabList.getBoundingClientRect();
  const tabRect = activeTab.getBoundingClientRect();
  if (listRect.width > 0 && tabRect.width > 0) {
    const scaleX = tabList.offsetWidth > 0 ? listRect.width / tabList.offsetWidth : 1;
    return {
      left: (tabRect.left - listRect.left) / scaleX + tabList.scrollLeft - tabList.clientLeft,
      width: tabRect.width / scaleX,
    };
  }

  const width = activeTab.offsetWidth;
  if (width <= 0) {
    return null;
  }
  return {
    left: activeTab.offsetLeft,
    width,
  };
}

function readInFlightRect(tabList: HTMLElement, indicator: HTMLElement): IndicatorRect | null {
  const listRect = tabList.getBoundingClientRect();
  const indRect = indicator.getBoundingClientRect();
  if (listRect.width <= 0 || indRect.width <= 0) {
    return null;
  }
  const scaleX = tabList.offsetWidth > 0 ? listRect.width / tabList.offsetWidth : 1;
  return {
    left: (indRect.left - listRect.left) / scaleX + tabList.scrollLeft - tabList.clientLeft,
    width: indRect.width / scaleX,
  };
}

function AnimatedTabList({
  tabs,
  tabIds,
  tabListClassName,
  tabClassName,
  tabListProps,
  tone,
  variant,
}: AnimatedTabListProps): JSX.Element {
  const tab = Ariakit.useTabContext();
  const selectedId = Ariakit.useStoreState(tab, 'selectedId');
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const tabRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevRectRef = useRef<IndicatorRect | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const tabIdsKey = tabIds.join('\0');
  const tabLabelsKey = tabs
    .map((item) =>
      typeof item.label === 'string' || typeof item.label === 'number' ? String(item.label) : '',
    )
    .join('\0');

  const positionIndicator = useCallback(
    (snap: boolean) => {
      const tabList = tabListRef.current;
      const indicator = indicatorRef.current;
      if (!tabList || !indicator) {
        return;
      }

      const activeTab = selectedId != null ? tabRefs.current.get(selectedId) : undefined;
      const nextRect = activeTab ? measureTabRect(tabList, activeTab) : null;
      if (!nextRect) {
        animationRef.current?.cancel();
        animationRef.current = null;
        prevRectRef.current = null;
        indicator.style.opacity = '0';
        return;
      }

      const running = animationRef.current;
      const prevRect =
        running && running.playState === 'running'
          ? (readInFlightRect(tabList, indicator) ?? prevRectRef.current)
          : prevRectRef.current;

      if (running) {
        running.cancel();
        animationRef.current = null;
      }

      /* Set real CSS width rather than scaling a 1px leaf by `scaleX(width)`: fractional
         DPR and browser zoom snap a 1px box to 1 device pixel before scaling, which shrinks
         or stretches the underline away from the active label's width. */
      indicator.style.width = `${nextRect.width}px`;
      indicator.style.transform = `translate3d(${nextRect.left}px, 0, 0)`;
      indicator.style.opacity = '1';

      if (
        !snap &&
        prevRect != null &&
        prevRect.width > 0 &&
        nextRect.width > 0 &&
        !prefersReducedMotion() &&
        typeof indicator.animate === 'function'
      ) {
        const sx = prevRect.width / nextRect.width;
        const hasDelta = Math.abs(prevRect.left - nextRect.left) > 0.5 || Math.abs(sx - 1) > 0.005;
        if (hasDelta) {
          const anim = indicator.animate(
            [
              { transform: `translate3d(${prevRect.left}px, 0, 0) scaleX(${sx})` },
              { transform: `translate3d(${nextRect.left}px, 0, 0) scaleX(1)` },
            ],
            {
              duration: INDICATOR_DURATION_MS,
              easing: INDICATOR_EASING,
            },
          );
          animationRef.current = anim;
          const clear = () => {
            if (animationRef.current === anim) {
              animationRef.current = null;
            }
          };
          anim.onfinish = clear;
          anim.oncancel = clear;
        }
      }

      prevRectRef.current = nextRect;
    },
    [selectedId],
  );

  const positionRef = useRef(positionIndicator);
  positionRef.current = positionIndicator;

  useLayoutEffect(() => {
    positionIndicator(false);
  }, [positionIndicator, tabIdsKey]);

  useLayoutEffect(() => {
    positionRef.current(true);
  }, [tabLabelsKey]);

  useLayoutEffect(() => {
    const tabList = tabListRef.current;
    if (!tabList) {
      return;
    }

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => positionRef.current(true));
      resizeObserver.observe(tabList);
      for (const el of tabRefs.current.values()) {
        resizeObserver.observe(el);
      }
    }

    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(() => positionRef.current(true));
      mutationObserver.observe(tabList, { attributes: true, attributeFilter: ['dir'] });
      if (document.documentElement) {
        mutationObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['dir', 'style', 'class'],
        });
      }
    }

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) {
        positionRef.current(true);
      }
    });

    return () => {
      cancelled = true;
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [tabIdsKey]);

  useEffect(() => {
    return () => {
      animationRef.current?.cancel();
      animationRef.current = null;
    };
  }, []);

  return (
    <Ariakit.TabList
      ref={tabListRef}
      aria-label="Tabs"
      className={cn(
        'animated-tab-list flex',
        variant === 'page'
          ? 'hide-scrollbar -mx-2 max-w-[calc(100%+var(--spacing)*4)] shrink-0 gap-6 overflow-x-auto px-2'
          : 'py-1',
        tabListClassName,
      )}
      {...tabListProps}
    >
      {tabs.map((item, index) => {
        const id = tabIds[index];
        return (
          <Tab
            key={id}
            id={id}
            ref={(node) => {
              if (node) {
                tabRefs.current.set(id, node);
              } else {
                tabRefs.current.delete(id);
              }
            }}
            disabled={item.disabled}
            className={cn(
              variant === 'page' ? PAGE_TAB_RING : TAB_RING,
              (tone === 'muted' || variant === 'page') &&
                'text-text-secondary hover:text-text-primary',
              variant === 'page' && 'shrink-0 gap-1.5 pt-1 pb-2.5 font-normal',
              tabClassName,
            )}
            data-state={id === selectedId ? 'active' : 'inactive'}
          >
            {/* TypeScript workaround for React i18next children type compatibility */}
            {item.icon}
            {item.label}
          </Tab>
        );
      })}
      <span ref={indicatorRef} aria-hidden="true" data-tab-indicator="" />
    </Ariakit.TabList>
  );
}

export function AnimatedTabs({
  tabs,
  className = '',
  tabListClassName = '',
  tabClassName = '',
  tabPanelClassName = '',
  containerClassName = '',
  tabListProps = {},
  defaultSelectedId,
  selectedId,
  onSelectedIdChange,
  tone = 'default',
  variant = 'default',
  children,
}: AnimatedTabsProps): JSX.Element {
  const tabIds = tabs.map((tab, index) => tab.id || `tab-${index}`);
  const firstTabId = defaultSelectedId || tabIds[0];
  const shared = children != null;

  return (
    <div className={`w-full ${className}`}>
      <Ariakit.TabProvider
        defaultSelectedId={firstTabId}
        selectedId={selectedId}
        setSelectedId={
          onSelectedIdChange
            ? (id) => {
                if (id != null) {
                  onSelectedIdChange(id);
                }
              }
            : undefined
        }
      >
        <AnimatedTabList
          tabs={tabs}
          tabIds={tabIds}
          tabListClassName={tabListClassName}
          tabClassName={tabClassName}
          tabListProps={tabListProps}
          tone={tone}
          variant={variant}
        />

        {shared ? (
          <SharedPanel className={cn(containerClassName, tabPanelClassName)}>
            {children}
          </SharedPanel>
        ) : (
          <div
            className={cn(
              'animated-panels relative flex w-full flex-col items-center overflow-hidden p-0',
              containerClassName,
            )}
          >
            {tabs.map((tab, index) => (
              <TabPanel
                key={`panel-${tabIds[index]}`}
                id={`panel-${tabIds[index]}`}
                tabId={tabIds[index]}
                className={tabPanelClassName}
              >
                {/* TypeScript workaround for React i18next children type compatibility */}
                {tab.content}
              </TabPanel>
            ))}
          </div>
        )}
      </Ariakit.TabProvider>
    </div>
  );
}
