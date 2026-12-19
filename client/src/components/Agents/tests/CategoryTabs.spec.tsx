import React from 'react';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import type t from 'librechat-data-provider';
import CategoryTabs from '../CategoryTabs';

// Mock useLocalize hook
jest.mock('~/hooks/useLocalize', () => () => (key: string) => {
  const mockTranslations: Record<string, string> = {
    com_agents_top_picks: 'Top Picks',
    com_agents_all: 'All Agents',
    com_agents_all_category: 'All',
    com_ui_no_categories: 'No categories available',
    com_agents_category_tabs_label: 'Agent Categories',
    com_ui_agent_category_general: 'General',
    com_ui_agent_category_hr: 'HR',
    com_ui_agent_category_rd: 'R&D',
    com_ui_agent_category_finance: 'Finance',
    com_ui_agent_category_it: 'IT',
    com_ui_agent_category_sales: 'Sales',
    com_ui_agent_category_aftersales: 'After Sales',
    com_ui_scroll_left: 'Scroll left',
    com_ui_scroll_right: 'Scroll right',
  };
  return mockTranslations[key] || key;
});

describe('CategoryTabs', () => {
  const mockCategories: t.TMarketplaceCategory[] = [
    { value: 'promoted', label: 'Top Picks', description: 'Our recommended agents', count: 5 },
    { value: 'all', label: 'All', description: 'All available agents', count: 20 },
    { value: 'general', label: 'General', description: 'General purpose agents', count: 8 },
    { value: 'hr', label: 'HR', description: 'HR agents', count: 3 },
    { value: 'finance', label: 'Finance', description: 'Finance agents', count: 4 },
  ];

  const mockOnChange = jest.fn();
  const user = userEvent.setup();

  beforeEach(() => {
    mockOnChange.mockClear();
  });

  it('renders provided categories', () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    // Check for provided categories
    expect(screen.getByText('Top Picks')).toBeInTheDocument();
    expect(screen.getByText('All')).toBeInTheDocument();
    expect(screen.getByText('General')).toBeInTheDocument();
    expect(screen.getByText('HR')).toBeInTheDocument();
    expect(screen.getByText('Finance')).toBeInTheDocument();
  });

  it('handles loading state properly', () => {
    render(
      <CategoryTabs
        categories={[]}
        activeTab="promoted"
        isLoading={true}
        onChange={mockOnChange}
      />,
    );

    // SmartLoader should handle loading behavior correctly
    // The component should render without crashing during loading
    expect(screen.queryByText('No categories available')).not.toBeInTheDocument();
  });

  it('marks the active tab as selected', () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="general"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const generalTab = screen.getByText('General').closest('button');
    expect(generalTab).toHaveAttribute('aria-selected', 'true');
  });

  it('calls onChange when a tab is clicked', async () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const hrTab = screen.getByText('HR');
    await user.click(hrTab);

    expect(mockOnChange).toHaveBeenCalledWith('hr');
  });

  it('handles promoted tab click correctly', async () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="general"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const topPicksTab = screen.getByText('Top Picks');
    await user.click(topPicksTab);

    expect(mockOnChange).toHaveBeenCalledWith('promoted');
  });

  it('handles all tab click correctly', async () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const allTab = screen.getByText('All');
    await user.click(allTab);

    expect(mockOnChange).toHaveBeenCalledWith('all');
  });

  it('marks the selected tab and leaves other tabs unselected', () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(tabs[2]).toHaveAttribute('aria-selected', 'false');
  });

  it('renders accessible tabs connected to category panels', () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    expect(tabs).toHaveLength(5);
    tabs.forEach((tab) => {
      expect(tab.tagName).toBe('BUTTON');
      expect(tab.getAttribute('aria-controls')).toMatch(/^category-panel-/);
    });
  });

  it('handles keyboard navigation', async () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const generalTab = screen.getByText('General').closest('button')!;

    // Focus the button and click it
    generalTab.focus();
    expect(document.activeElement).toBe(generalTab);

    await user.click(generalTab);
    expect(mockOnChange).toHaveBeenCalledWith('general');
  });

  it('shows empty state when categories prop is empty', () => {
    render(
      <CategoryTabs
        categories={[]}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    // Should show empty state message (localized)
    expect(screen.getByText('No categories available')).toBeInTheDocument();
  });

  it('maintains consistent ordering of categories', () => {
    render(
      <CategoryTabs
        categories={mockCategories}
        activeTab="promoted"
        isLoading={false}
        onChange={mockOnChange}
      />,
    );

    const tabs = screen.getAllByRole('tab');
    const tabTexts = tabs.map((tab) => tab.textContent);

    // Check that promoted is first and all is second
    expect(tabTexts[0]).toBe('Top Picks');
    expect(tabTexts[1]).toBe('All');
    expect(tabTexts.length).toBe(5);
  });

  it('inserts non-tab filter content before the configured category', () => {
    const categories: t.TMarketplaceCategory[] = [
      { value: 'aftersales', label: 'After Sales', count: 1 },
      { value: 'all', label: 'All', count: 20 },
    ];
    render(
      <CategoryTabs
        categories={categories}
        activeTab="all"
        isLoading={false}
        onChange={mockOnChange}
        contentBeforeCategory={{
          category: 'all',
          content: <span data-testid="official-filter" />,
        }}
      />,
    );

    const afterSales = document.getElementById('category-tab-aftersales')!;
    const officialFilter = screen.getByTestId('official-filter');
    const allTab = document.getElementById('category-tab-all')!;
    expect(afterSales.compareDocumentPosition(officialFilter)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(officialFilter.compareDocumentPosition(allTab)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  describe('arrow key navigation', () => {
    beforeEach(() => {
      /** jsdom does not inherit `direction`, so resolve it from the nearest `dir` attribute. */
      const original = window.getComputedStyle.bind(window);
      jest.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = original(el, pseudo);
        const dir = el.closest('[dir]')?.getAttribute('dir') ?? 'ltr';
        return new Proxy(style, {
          get: (target, prop) =>
            prop === 'direction' ? dir : (Reflect.get(target, prop, target) as unknown),
        });
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const press = (dir: 'ltr' | 'rtl', key: string) => {
      const { container } = render(
        <div dir={dir} style={{ direction: dir }}>
          <CategoryTabs
            categories={mockCategories}
            activeTab="all"
            isLoading={false}
            onChange={mockOnChange}
          />
        </div>,
      );
      fireEvent.keyDown(container.querySelector('#category-tab-all') as HTMLElement, { key });
    };

    it('moves to the next tab on ArrowRight in LTR', () => {
      press('ltr', 'ArrowRight');
      expect(mockOnChange).toHaveBeenCalledWith('general');
    });

    it('moves to the previous tab on ArrowRight in RTL', () => {
      press('rtl', 'ArrowRight');
      expect(mockOnChange).toHaveBeenCalledWith('promoted');
    });

    it('moves to the next tab on ArrowLeft in RTL', () => {
      press('rtl', 'ArrowLeft');
      expect(mockOnChange).toHaveBeenCalledWith('general');
    });
  });

  describe('narrow viewport skeleton, truncation, and scroll affordances', () => {
    const mockMatchMedia = (smallScreen: boolean) => {
      jest.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
        matches: query === '(max-width: 768px)' ? smallScreen : false,
        media: query,
        onchange: null,
        addListener: jest.fn(),
        removeListener: jest.fn(),
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        dispatchEvent: jest.fn(),
      }));
    };

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('uses a single-row non-wrapping skeleton on small screens and wraps on desktop', () => {
      jest.useFakeTimers();
      mockMatchMedia(true);
      const mobile = render(
        <CategoryTabs
          categories={[]}
          activeTab="promoted"
          isLoading={true}
          onChange={mockOnChange}
        />,
      );
      expect(mobile.container.firstChild).toHaveClass('min-h-8');
      act(() => {
        jest.advanceTimersByTime(150);
      });
      const mobileSkeletonRow = mobile.container.querySelector('[aria-hidden="true"]');
      expect(mobileSkeletonRow).toHaveClass('overflow-hidden', 'min-h-8');
      expect(mobileSkeletonRow).not.toHaveClass('flex-wrap');
      mobile.unmount();

      mockMatchMedia(false);
      const desktop = render(
        <CategoryTabs
          categories={[]}
          activeTab="promoted"
          isLoading={true}
          onChange={mockOnChange}
        />,
      );
      act(() => {
        jest.advanceTimersByTime(150);
      });
      const desktopSkeletonRow = desktop.container.querySelector('[aria-hidden="true"]');
      expect(desktopSkeletonRow).toHaveClass('flex-wrap', 'min-h-8');
    });

    it('caps long category labels with truncation and a title tooltip', () => {
      mockMatchMedia(true);
      const longLabel =
        'customer-feedback-from-enterprise-onboarding-and-post-launch-retrospectives';
      render(
        <CategoryTabs
          categories={[{ value: 'long', label: longLabel, count: 2 }, ...mockCategories]}
          activeTab="long"
          isLoading={false}
          onChange={mockOnChange}
        />,
      );

      const longTab = screen.getByText(longLabel).closest('button');
      expect(longTab).toHaveAttribute('title', longLabel);
      expect(screen.getByText(longLabel)).toHaveClass('truncate');
    });

    it('shows scroll controls and updates scroll position in LTR and RTL when tabs overflow', async () => {
      mockMatchMedia(true);
      const originalGetComputedStyle = window.getComputedStyle.bind(window);
      let currentDir: 'ltr' | 'rtl' = 'ltr';
      jest.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = originalGetComputedStyle(el, pseudo);
        return new Proxy(style, {
          get: (target, prop) =>
            prop === 'direction' ? currentDir : (Reflect.get(target, prop, target) as unknown),
        });
      });

      const { rerender } = render(
        <div dir="ltr">
          <CategoryTabs
            categories={mockCategories}
            activeTab="promoted"
            isLoading={false}
            onChange={mockOnChange}
          />
        </div>,
      );

      const tablist = screen.getByRole('tablist');
      let scrollLeftValue = 0;
      Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 240 });
      Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 800 });
      Object.defineProperty(tablist, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeftValue,
        set: (value: number) => {
          scrollLeftValue = value;
        },
      });
      tablist.scrollBy = jest.fn(({ left = 0 }: ScrollToOptions) => {
        scrollLeftValue += left;
      }) as typeof tablist.scrollBy;

      fireEvent.scroll(tablist);
      const scrollRight = screen.getByRole('button', { name: 'Scroll right' });
      expect(screen.queryByRole('button', { name: 'Scroll left' })).not.toBeInTheDocument();

      fireEvent.click(scrollRight);
      expect(tablist.scrollBy).toHaveBeenCalledWith(
        expect.objectContaining({ left: expect.any(Number) }),
      );
      expect(scrollLeftValue).toBeGreaterThan(0);

      fireEvent.scroll(tablist);
      expect(screen.getByRole('button', { name: 'Scroll left' })).toBeInTheDocument();

      // Switch to RTL: negative scrollLeft moves toward inline-end (physically left).
      currentDir = 'rtl';
      scrollLeftValue = 0;
      rerender(
        <div dir="rtl">
          <CategoryTabs
            categories={[...mockCategories]}
            activeTab="promoted"
            isLoading={false}
            onChange={mockOnChange}
          />
        </div>,
      );
      fireEvent.scroll(tablist);
      const rtlScrollEnd = screen.getByRole('button', { name: 'Scroll left' });
      fireEvent.click(rtlScrollEnd);
      expect(scrollLeftValue).toBeLessThan(0);

      // Reaching the end while the scroll button has focus moves focus back to the active tab.
      rtlScrollEnd.focus();
      expect(document.activeElement).toBe(rtlScrollEnd);
      scrollLeftValue = -(800 - 240);
      fireEvent.scroll(tablist);
      expect(screen.queryByRole('button', { name: 'Scroll left' })).not.toBeInTheDocument();
      expect(document.activeElement).toBe(document.getElementById('category-tab-promoted'));
    });

    it('attaches scroll observers when categories load after SmartLoader displays the skeleton', () => {
      jest.useFakeTimers();
      mockMatchMedia(true);

      const observed: Element[] = [];
      let resizeCallback: ResizeObserverCallback | null = null;
      const originalResizeObserver = global.ResizeObserver;
      global.ResizeObserver = class MockResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }

        observe(target: Element) {
          observed.push(target);
        }

        unobserve() {}

        disconnect() {}
      } as unknown as typeof ResizeObserver;

      try {
        const { rerender } = render(
          <CategoryTabs
            categories={[]}
            activeTab="promoted"
            isLoading={true}
            onChange={mockOnChange}
          />,
        );

        // Wait past SmartLoader's 100ms delay so the skeleton replaces the tablist.
        act(() => {
          jest.advanceTimersByTime(150);
        });
        expect(screen.queryByRole('tablist')).not.toBeInTheDocument();

        // Data arrives while SmartLoader still displays the skeleton on the initial commit,
        // then SmartLoader's own state transition mounts the tablist.
        rerender(
          <CategoryTabs
            categories={mockCategories}
            activeTab="promoted"
            isLoading={false}
            onChange={mockOnChange}
          />,
        );

        const tablist = screen.getByRole('tablist');
        expect(observed).toContain(tablist);

        Object.defineProperty(tablist, 'clientWidth', { configurable: true, value: 240 });
        Object.defineProperty(tablist, 'scrollWidth', { configurable: true, value: 800 });
        Object.defineProperty(tablist, 'scrollLeft', { configurable: true, value: 0 });

        act(() => {
          resizeCallback?.([], {} as ResizeObserver);
        });
        expect(screen.getByRole('button', { name: 'Scroll right' })).toBeInTheDocument();
        expect(tablist).toHaveAttribute('data-category-tabs-fade', 'right');
      } finally {
        global.ResizeObserver = originalResizeObserver;
      }
    });
  });
});
