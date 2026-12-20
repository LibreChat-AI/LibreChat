import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import * as Ariakit from '@ariakit/react';
import type { ElementRef, JSX } from 'react';
import { cn, disabledInkClasses } from '~/utils';
import './AnimatedTabs.css';

export interface TabItem {
  id?: string;
  label: React.ReactNode;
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

const Tab = forwardRef<ElementRef<typeof Ariakit.Tab>, Ariakit.TabProps>(function Tab(props, ref) {
  return (
    <Ariakit.Tab
      ref={ref}
      {...props}
      className={cn(
        'animated-tab aria-selected:text-text-primary flex items-center justify-center gap-2 border-none text-sm font-medium whitespace-nowrap outline-hidden transition-colors select-none aria-disabled:opacity-50 motion-reduce:transition-none',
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
  const readyFrameRef = useRef<number | null>(null);
  const snapFrameRef = useRef<number | null>(null);
  const hasMeasuredRef = useRef(false);
  const tabIdsKey = tabIds.join('\0');

  const positionIndicator = useCallback(
    (snap: boolean) => {
      const indicator = indicatorRef.current;
      if (!indicator) {
        return;
      }

      const activeTab = selectedId != null ? tabRefs.current.get(selectedId) : undefined;
      if (!activeTab) {
        indicator.style.opacity = '0';
        hasMeasuredRef.current = false;
        return;
      }

      const left = activeTab.offsetLeft;
      const width = activeTab.offsetWidth;
      if (width <= 0) {
        indicator.style.opacity = '0';
        hasMeasuredRef.current = false;
        return;
      }

      const transform = `translate3d(${left}px, 0, 0) scaleX(${width})`;
      const shouldSnap = snap || !hasMeasuredRef.current;

      if (shouldSnap) {
        indicator.style.transition = 'none';
        indicator.style.transform = transform;
        indicator.style.opacity = '1';
        if (snapFrameRef.current != null) {
          cancelAnimationFrame(snapFrameRef.current);
        }
        snapFrameRef.current = requestAnimationFrame(() => {
          snapFrameRef.current = null;
          if (indicatorRef.current) {
            indicatorRef.current.style.transition = '';
          }
        });
      } else {
        if (snapFrameRef.current != null) {
          cancelAnimationFrame(snapFrameRef.current);
          snapFrameRef.current = null;
          indicator.style.transition = '';
        }
        if (readyFrameRef.current != null) {
          cancelAnimationFrame(readyFrameRef.current);
          readyFrameRef.current = null;
          indicator.dataset.ready = 'true';
        }
        indicator.style.transform = transform;
        indicator.style.opacity = '1';
      }

      if (!hasMeasuredRef.current) {
        hasMeasuredRef.current = true;
        if (readyFrameRef.current != null) {
          cancelAnimationFrame(readyFrameRef.current);
        }
        readyFrameRef.current = requestAnimationFrame(() => {
          readyFrameRef.current = null;
          if (indicatorRef.current) {
            indicatorRef.current.dataset.ready = 'true';
          }
        });
      }
    },
    [selectedId],
  );

  const positionRef = useRef(positionIndicator);
  positionRef.current = positionIndicator;

  useLayoutEffect(() => {
    positionIndicator(false);
  }, [positionIndicator, tabIdsKey]);

  useLayoutEffect(() => {
    const tabList = tabListRef.current;
    if (!tabList) {
      return;
    }

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => positionRef.current(true));
      observer.observe(tabList);
      for (const el of tabRefs.current.values()) {
        observer.observe(el);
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
      observer?.disconnect();
    };
  }, [tabIdsKey]);

  useEffect(() => {
    return () => {
      if (readyFrameRef.current != null) {
        cancelAnimationFrame(readyFrameRef.current);
      }
      if (snapFrameRef.current != null) {
        cancelAnimationFrame(snapFrameRef.current);
      }
    };
  }, []);

  return (
    <Ariakit.TabList
      ref={tabListRef}
      aria-label="Tabs"
      className={cn(
        'animated-tab-list flex',
        variant === 'page' ? 'hide-scrollbar max-w-full shrink-0 gap-6 overflow-x-auto' : 'py-1',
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
              (tone === 'muted' || variant === 'page') &&
                'text-text-secondary hover:text-text-primary',
              variant === 'page' && 'pt-1 pb-2.5 font-normal',
              tabClassName,
            )}
            data-state={id === selectedId ? 'active' : 'inactive'}
          >
            {/* TypeScript workaround for React i18next children type compatibility */}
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
