import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, useMediaQuery } from '@librechat/client';
import type t from 'librechat-data-provider';
import { useLocalize, TranslationKeys } from '~/hooks';
import { SmartLoader } from './SmartLoader';
import { cn } from '~/utils';
import './motion.css';

/**
 * Props for the CategoryTabs component
 */
interface CategoryTabsProps {
  /** Array of agent categories to display as tabs */
  categories: t.TMarketplaceCategory[];
  /** Optional non-tab filter inserted before the matching category chip. */
  contentBeforeCategory?: {
    category: string;
    content: React.ReactNode;
  };
  /** Currently selected tab value */
  activeTab: string;
  /** Whether categories are currently loading */
  isLoading: boolean;
  /** Callback fired when a tab is selected */
  onChange: (value: string) => void;
}

const ARROW_SWAP: Record<string, string> = { ArrowLeft: 'ArrowRight', ArrowRight: 'ArrowLeft' };
const SCROLL_TOLERANCE = 1;
const MIN_SCROLL_STEP = 120;
const SCROLL_STEP_RATIO = 0.65;

interface TabScrollState {
  start: boolean;
  end: boolean;
  rtl: boolean;
}

const INITIAL_SCROLL_STATE: TabScrollState = { start: false, end: false, rtl: false };

const readTabScrollState = (element: HTMLElement | null): TabScrollState => {
  if (element == null) {
    return INITIAL_SCROLL_STATE;
  }
  const rtl = getComputedStyle(element).direction === 'rtl';
  const maxScroll = Math.max(0, element.scrollWidth - element.clientWidth);
  if (maxScroll <= SCROLL_TOLERANCE) {
    return { start: false, end: false, rtl };
  }
  const offset = Math.abs(element.scrollLeft);
  return {
    start: offset > SCROLL_TOLERANCE,
    end: maxScroll - offset > SCROLL_TOLERANCE,
    rtl,
  };
};

type FadeEdge = 'left' | 'right' | 'both' | undefined;

const resolveEdgeFade = ({ start, end, rtl }: TabScrollState): FadeEdge => {
  const fadeLeft = rtl ? end : start;
  const fadeRight = rtl ? start : end;
  if (!fadeLeft && !fadeRight) {
    return undefined;
  }
  if (fadeLeft && fadeRight) {
    return 'both';
  }
  return fadeLeft ? 'left' : 'right';
};

/** Keyboard-accessible category filters with immediate selection feedback. */
const CategoryTabs: React.FC<CategoryTabsProps> = ({
  categories,
  contentBeforeCategory,
  activeTab,
  isLoading,
  onChange,
}) => {
  const localize = useLocalize();
  const isSmallScreen = useMediaQuery('(max-width: 768px)');
  const reducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [tablist, setTablist] = useState<HTMLDivElement | null>(null);
  const startButtonRef = useRef<HTMLButtonElement>(null);
  const endButtonRef = useRef<HTMLButtonElement>(null);
  const [scrollState, setScrollState] = useState<TabScrollState>(INITIAL_SCROLL_STATE);

  const syncScrollState = useCallback(() => {
    const next = isSmallScreen ? readTabScrollState(tablist) : INITIAL_SCROLL_STATE;
    const active = document.activeElement;
    if (
      (!next.start && startButtonRef.current != null && active === startButtonRef.current) ||
      (!next.end && endButtonRef.current != null && active === endButtonRef.current)
    ) {
      const fallback =
        tablist?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
        tablist?.querySelector<HTMLElement>('[role="tab"]');
      fallback?.focus({ preventScroll: true });
    }
    setScrollState((current) =>
      current.start === next.start && current.end === next.end && current.rtl === next.rtl
        ? current
        : next,
    );
  }, [isSmallScreen, tablist]);

  useEffect(() => {
    if (!isSmallScreen || tablist == null) {
      setScrollState(INITIAL_SCROLL_STATE);
      return;
    }
    syncScrollState();
    tablist.addEventListener('scroll', syncScrollState, { passive: true });
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncScrollState) : null;
    resizeObserver?.observe(tablist);
    const dirObserver =
      typeof MutationObserver !== 'undefined' ? new MutationObserver(syncScrollState) : null;
    dirObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['dir'],
    });
    return () => {
      tablist.removeEventListener('scroll', syncScrollState);
      resizeObserver?.disconnect();
      dirObserver?.disconnect();
    };
  }, [categories, isSmallScreen, tablist, syncScrollState]);

  useEffect(() => {
    if (!isSmallScreen || !activeTab || tablist == null) {
      return;
    }
    const tab = document.getElementById(`category-tab-${activeTab}`);
    if (tab && tablist.contains(tab)) {
      tab.scrollIntoView?.({
        block: 'nearest',
        inline: 'nearest',
        behavior: 'auto',
      });
    }
    syncScrollState();
  }, [activeTab, categories, isSmallScreen, tablist, syncScrollState]);

  const scrollTabs = useCallback(
    (direction: 'start' | 'end') => {
      if (tablist == null) {
        return;
      }
      const rtl = getComputedStyle(tablist).direction === 'rtl';
      const step = Math.max(MIN_SCROLL_STEP, Math.round(tablist.clientWidth * SCROLL_STEP_RATIO));
      const sign = direction === 'end' ? 1 : -1;
      const delta = (rtl ? -sign : sign) * step;
      if (typeof tablist.scrollBy === 'function') {
        tablist.scrollBy({ left: delta, behavior: reducedMotion ? 'auto' : 'smooth' });
      } else {
        tablist.scrollLeft += delta;
      }
      syncScrollState();
    },
    [reducedMotion, syncScrollState, tablist],
  );

  /** Helper function to get category display name from database data */
  const getCategoryDisplayName = (category: t.TCategory) => {
    // Special cases for system categories
    if (category.value === 'promoted') {
      return localize('com_agents_top_picks');
    }
    if (category.value === 'all') {
      return localize('com_agents_all_category');
    }
    if (category.label && category.label.startsWith('com_')) {
      return localize(category.label as TranslationKeys);
    }
    // Use database label or fallback to capitalized value
    return category.label || category.value.charAt(0).toUpperCase() + category.value.slice(1);
  };

  const loadingSkeleton = (
    <div className="min-h-8 w-full min-w-0">
      <div
        className={cn(
          'flex min-h-8 gap-1.5',
          isSmallScreen ? 'overflow-hidden' : 'flex-wrap justify-start',
        )}
        aria-hidden="true"
      >
        {[...Array(6)].map((_, i) => (
          <div key={i} className="bg-surface-tertiary h-8 min-w-[5rem] shrink-0 rounded-full" />
        ))}
      </div>
    </div>
  );

  // Handle keyboard navigation between tabs
  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>, currentCategory: string) => {
    const currentIndex = categories.findIndex((cat) => cat.value === currentCategory);
    let newIndex = currentIndex;

    const isRtl = getComputedStyle(e.currentTarget).direction === 'rtl';
    const key = isRtl ? (ARROW_SWAP[e.key] ?? e.key) : e.key;

    switch (key) {
      case 'ArrowLeft':
        e.preventDefault();
        newIndex = currentIndex > 0 ? currentIndex - 1 : categories.length - 1;
        break;
      case 'ArrowRight':
        e.preventDefault();
        newIndex = currentIndex < categories.length - 1 ? currentIndex + 1 : 0;
        break;
      case 'ArrowUp':
        e.preventDefault();
        // Move up a row (approximate by moving back ~4-6 items)
        newIndex = Math.max(0, currentIndex - 5);
        break;
      case 'ArrowDown':
        e.preventDefault();
        // Move down a row (approximate by moving forward ~4-6 items)
        newIndex = Math.min(categories.length - 1, currentIndex + 5);
        break;
      case 'Home':
        e.preventDefault();
        newIndex = 0;
        break;
      case 'End':
        e.preventDefault();
        newIndex = categories.length - 1;
        break;
      default:
        return;
    }

    const newCategory = categories[newIndex];
    if (newCategory) {
      onChange(newCategory.value);
      // Focus the new tab
      setTimeout(() => {
        const newTab = document.getElementById(`category-tab-${newCategory.value}`);
        if (newTab) {
          newTab.focus();
          newTab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
        }
      }, 0);
    }
  };

  // Early return if no categories available
  if (!isLoading && (!categories || categories.length === 0)) {
    return (
      <div
        className={cn(
          'text-text-secondary flex min-h-8 min-w-0 flex-1 items-center justify-center gap-1.5 text-center',
          isSmallScreen ? 'hide-scrollbar overflow-x-auto' : 'flex-wrap',
        )}
      >
        <div>{localize('com_ui_no_categories')}</div>
        {contentBeforeCategory?.content}
      </div>
    );
  }

  const fadeEdge = isSmallScreen ? resolveEdgeFade(scrollState) : undefined;

  // Main tabs content
  const tabsContent = (
    <div className="flex min-h-8 w-full min-w-0 items-center gap-1">
      {isSmallScreen && scrollState.start && (
        <Button
          ref={startButtonRef}
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={localize(scrollState.rtl ? 'com_ui_scroll_right' : 'com_ui_scroll_left')}
          onClick={() => scrollTabs('start')}
        >
          <ChevronLeft className="size-4 rtl:rotate-180" aria-hidden="true" />
        </Button>
      )}
      <div
        ref={setTablist}
        data-category-tabs-fade={fadeEdge}
        className={cn(
          'min-h-8 min-w-0 flex-1',
          isSmallScreen
            ? 'hide-scrollbar flex gap-1.5 overflow-x-auto'
            : 'flex flex-wrap justify-start gap-1.5',
        )}
        role="tablist"
        aria-label={localize('com_agents_category_tabs_label')}
        aria-orientation="horizontal"
      >
        {categories.map((category, index) => {
          const displayName = getCategoryDisplayName(category);
          return (
            <React.Fragment key={category.value}>
              {contentBeforeCategory?.category === category.value && contentBeforeCategory.content}
              <button
                id={`category-tab-${category.value}`}
                type="button"
                title={displayName}
                onClick={() => onChange(category.value)}
                onKeyDown={(e) => handleKeyDown(e, category.value)}
                className={cn(
                  'focus-visible:ring-text-primary inline-flex h-8 min-w-0 cursor-pointer items-center justify-center rounded-full border px-2.5 text-xs font-medium whitespace-nowrap select-none focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset',
                  isSmallScreen ? 'max-w-[min(12rem,100%)] shrink-0' : 'max-w-[min(16rem,100%)]',
                  activeTab === category.value
                    ? 'border-border-chrome-heavy bg-surface-active-alt text-text-primary'
                    : 'border-border-chrome bg-surface-secondary text-text-secondary hover:bg-surface-hover hover:text-text-primary',
                )}
                role="tab"
                aria-selected={activeTab === category.value}
                aria-controls={`category-panel-${category.value}`}
                tabIndex={activeTab === category.value ? 0 : -1}
                aria-label={localize('com_agents_category_tab_label', {
                  category: displayName,
                  position: index + 1,
                  total: categories.length,
                })}
              >
                <span dir="auto" className="min-w-0 truncate">
                  {displayName}
                </span>
              </button>
            </React.Fragment>
          );
        })}
        {!categories.some((category) => category.value === contentBeforeCategory?.category) &&
          contentBeforeCategory?.content}
      </div>
      {isSmallScreen && scrollState.end && (
        <Button
          ref={endButtonRef}
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={localize(scrollState.rtl ? 'com_ui_scroll_left' : 'com_ui_scroll_right')}
          onClick={() => scrollTabs('end')}
        >
          <ChevronRight className="size-4 rtl:rotate-180" aria-hidden="true" />
        </Button>
      )}
    </div>
  );

  // Use SmartLoader to prevent category loading flashes
  return (
    <SmartLoader
      className="min-h-8 w-full min-w-0"
      isLoading={isLoading}
      hasData={categories?.length > 0}
      delay={100} // Very short delay since categories should load quickly
      loadingComponent={loadingSkeleton}
    >
      <div
        className={cn(
          'flex min-w-0 flex-1 items-center gap-1.5',
          isSmallScreen ? 'hide-scrollbar overflow-x-auto' : 'flex-wrap',
        )}
      >
        <SmartLoader
          className="contents"
          isLoading={isLoading}
          hasData={categories?.length > 0}
          delay={100}
          loadingComponent={loadingSkeleton}
        >
          {tabsContent}
        </SmartLoader>
      </div>
    </SmartLoader>
  );
};

export default CategoryTabs;
