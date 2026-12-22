import '@testing-library/jest-dom';
import { useEffect } from 'react';
import fs from 'fs';
import path from 'path';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AnimatedTabs } from './AnimatedTabs';

const TABS = [
  { id: 'all', label: 'All', content: <div>All results</div> },
  { id: 'news', label: 'News', content: <div>News results</div> },
  { id: 'images', label: 'Images', content: <div>Image results</div> },
];

function mockTabMetrics(tab: HTMLElement, left: number, width: number) {
  Object.defineProperty(tab, 'offsetLeft', { configurable: true, value: left });
  Object.defineProperty(tab, 'offsetWidth', { configurable: true, value: width });
}

function mockRect(el: HTMLElement, left: number, width: number) {
  el.getBoundingClientRect = () =>
    ({
      left,
      right: left + width,
      width,
      top: 0,
      bottom: 32,
      height: 32,
      x: left,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

describe('AnimatedTabs', () => {
  const originalResizeObserver = global.ResizeObserver;
  const originalMatchMedia = window.matchMedia;
  const originalAnimate = HTMLElement.prototype.animate;

  afterEach(() => {
    global.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
    HTMLElement.prototype.animate = originalAnimate;
  });

  it('positions the indicator with exact width and translate3d without scaling a 1px leaf', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { container } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="all" />);
    const tabList = screen.getByRole('tablist');
    const [allTab, newsTab, imagesTab] = screen.getAllByRole('tab');
    mockTabMetrics(allTab, 0, 72);
    mockTabMetrics(newsTab, 72, 91);
    mockTabMetrics(imagesTab, 163, 103);

    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
    });

    expect(tabList.style.getPropertyValue('--tab-left')).toBe('');
    expect(tabList.style.getPropertyValue('--tab-width')).toBe('');

    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement | null;
    expect(indicator).not.toBeNull();
    expect(indicator).toHaveAttribute('aria-hidden', 'true');
    expect(indicator?.style.width).toBe('72px');
    expect(indicator?.style.transform).toBe('translate3d(0px, 0, 0)');
    expect(indicator?.style.opacity).toBe('1');
    expect(allTab).toHaveAttribute('data-state', 'active');
    expect(imagesTab).toHaveAttribute('data-state', 'inactive');

    fireEvent.click(imagesTab);
    expect(imagesTab).toHaveAttribute('data-state', 'active');
    expect(allTab).toHaveAttribute('data-state', 'inactive');
    expect(indicator?.style.width).toBe('103px');
    expect(indicator?.style.transform).toBe('translate3d(163px, 0, 0)');
  });

  it('animates tab switches with WAAPI FLIP, interrupts cleanly, and snaps under reduced motion', async () => {
    const animateCalls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    const cancelSpies: jest.Mock[] = [];
    let reducedMotion = false;
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('prefers-reduced-motion') ? reducedMotion : false,
      media: query,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      addListener: jest.fn(),
      removeListener: jest.fn(),
    }));
    HTMLElement.prototype.animate = jest.fn((keyframes, options) => {
      const cancel = jest.fn();
      cancelSpies.push(cancel);
      animateCalls.push({
        keyframes: keyframes as Keyframe[],
        options: options as KeyframeAnimationOptions,
      });
      return {
        playState: 'running',
        cancel,
        onfinish: null,
        oncancel: null,
      } as unknown as Animation;
    }) as typeof HTMLElement.prototype.animate;

    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { container } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="all" />);
    const [allTab, newsTab, imagesTab] = screen.getAllByRole('tab');
    mockTabMetrics(allTab, 0, 50);
    mockTabMetrics(newsTab, 70, 100);
    mockTabMetrics(imagesTab, 190, 80);

    // Initial measurement snaps without animating
    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
    });
    expect(animateCalls).toHaveLength(0);

    // Switching All -> News runs a compositor FLIP from (0, scaleX 0.5) to (70, scaleX 1)
    fireEvent.click(newsTab);
    expect(animateCalls).toHaveLength(1);
    expect(animateCalls[0].keyframes).toEqual([
      { transform: 'translate3d(0px, 0, 0) scaleX(0.5)' },
      { transform: 'translate3d(70px, 0, 0) scaleX(1)' },
    ]);

    // Rapid switch mid-flight cancels the first animation before starting the next
    fireEvent.click(imagesTab);
    expect(cancelSpies[0]).toHaveBeenCalledTimes(1);
    expect(animateCalls).toHaveLength(2);
    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement;
    expect(indicator.style.width).toBe('80px');
    expect(indicator.style.transform).toBe('translate3d(190px, 0, 0)');

    // Under reduced motion, switching snaps without invoking animate()
    reducedMotion = true;
    fireEvent.click(allTab);
    expect(animateCalls).toHaveLength(2);
    expect(indicator.style.width).toBe('50px');
    expect(indicator.style.transform).toBe('translate3d(0px, 0, 0)');
  });

  it('tracks subpixel rects across horizontal scroll, RTL, keyboard navigation, and label/locale changes', async () => {
    const user = userEvent.setup();
    const resizeCallbacks: ResizeObserverCallback[] = [];
    const observed: Element[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe(target: Element) {
        observed.push(target);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { container, rerender } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="all" />);
    const tabList = screen.getByRole('tablist');
    const [allTab, newsTab, imagesTab] = screen.getAllByRole('tab');
    expect(observed).toContain(tabList);
    expect(observed).toContain(allTab);
    expect(observed).toContain(newsTab);
    expect(observed).toContain(imagesTab);

    // Simulate a scrolled container (scrollLeft = 40) with subpixel tab widths
    Object.defineProperty(tabList, 'offsetWidth', { configurable: true, value: 200 });
    Object.defineProperty(tabList, 'clientLeft', { configurable: true, value: 0 });
    Object.defineProperty(tabList, 'scrollLeft', { configurable: true, value: 40 });
    mockRect(tabList, 100, 200);
    mockRect(allTab, 60, 42.5);
    mockRect(newsTab, 126.5, 68.25);
    mockRect(imagesTab, 218.75, 81.5);

    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
    });

    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement;
    expect(indicator.style.width).toBe('42.5px');
    expect(indicator.style.transform).toBe('translate3d(0px, 0, 0)');

    await user.click(allTab);
    await user.keyboard('{ArrowRight}');
    expect(newsTab).toHaveAttribute('data-state', 'active');
    expect(indicator.style.width).toBe('68.25px');
    expect(indicator.style.transform).toBe('translate3d(66.5px, 0, 0)');

    // Locale change updates label text and widths without changing tab IDs
    mockRect(newsTab, 140, 112.5);
    rerender(
      <AnimatedTabs
        tabs={[
          { id: 'all', label: 'Alle', content: <div>All results</div> },
          { id: 'news', label: 'Nachrichten', content: <div>News results</div> },
          { id: 'images', label: 'Bilder', content: <div>Image results</div> },
        ]}
        defaultSelectedId="all"
      />,
    );
    expect(indicator.style.width).toBe('112.5px');
    expect(indicator.style.transform).toBe('translate3d(80px, 0, 0)');
  });

  it('recovers cleanly from hidden (zero width) to visible without animating from zero', async () => {
    const animateMock = jest.fn();
    HTMLElement.prototype.animate = animateMock as typeof HTMLElement.prototype.animate;
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const { container } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="news" />);
    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement;
    const [, newsTab] = screen.getAllByRole('tab');

    // Initially hidden (width 0) -> indicator stays hidden
    expect(indicator.style.opacity).toBe('0');

    // Container becomes visible -> snaps directly to News without animating
    mockTabMetrics(newsTab, 72, 91);
    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
    });
    expect(indicator.style.opacity).toBe('1');
    expect(indicator.style.width).toBe('91px');
    expect(indicator.style.transform).toBe('translate3d(72px, 0, 0)');
    expect(animateMock).not.toHaveBeenCalled();
  });

  it('hides the indicator safely when tabs is empty', () => {
    const { container } = render(<AnimatedTabs tabs={[]} />);
    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement | null;
    expect(indicator).not.toBeNull();
    expect(indicator?.style.opacity).toBe('0');
  });

  it('does not scale a 1px indicator in AnimatedTabs.css and respects reduced motion', () => {
    const css = fs.readFileSync(path.resolve(__dirname, 'AnimatedTabs.css'), 'utf8');
    expect(css).not.toContain('transition: all');
    expect(css).not.toContain('width: 1px');
    expect(css).not.toContain('--tab-left');
    expect(css).not.toContain('--tab-width');
    expect(css).toContain('transform-origin: 0 0');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\[data-tab-indicator\]/);
  });

  it('keeps one shared panel mounted while controlled tabs report the choice', async () => {
    const onSelectedIdChange = jest.fn();
    const mounts = jest.fn();
    function List() {
      useEffect(() => mounts(), []);
      return <div>Shared list</div>;
    }
    const tabs = [
      { id: 'all', label: 'All' },
      { id: 'pinned', label: 'Pinned' },
    ];
    const { rerender } = render(
      <AnimatedTabs tabs={tabs} selectedId="all" onSelectedIdChange={onSelectedIdChange}>
        <List />
      </AnimatedTabs>,
    );

    await userEvent.click(screen.getByRole('tab', { name: 'Pinned' }));
    expect(onSelectedIdChange).toHaveBeenCalledWith('pinned');
    rerender(
      <AnimatedTabs tabs={tabs} selectedId="pinned" onSelectedIdChange={onSelectedIdChange}>
        <List />
      </AnimatedTabs>,
    );

    expect(screen.getByRole('tab', { name: 'Pinned' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Shared list');
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    expect(mounts).toHaveBeenCalledTimes(1);
  });
});
