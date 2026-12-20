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

describe('AnimatedTabs', () => {
  const originalResizeObserver = global.ResizeObserver;
  const originalRaf = window.requestAnimationFrame;
  const originalCancelRaf = window.cancelAnimationFrame;

  afterEach(() => {
    global.ResizeObserver = originalResizeObserver;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
  });

  it('positions a dedicated compositor indicator without writing parent CSS variables', async () => {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    global.ResizeObserver = class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    const rafCallbacks: FrameRequestCallback[] = [];
    window.requestAnimationFrame = jest.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    window.cancelAnimationFrame = jest.fn();

    const { container } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="all" />);
    const tabList = screen.getByRole('tablist');
    const [allTab, newsTab, imagesTab] = screen.getAllByRole('tab');
    mockTabMetrics(allTab, 0, 72);
    mockTabMetrics(newsTab, 72, 91);
    mockTabMetrics(imagesTab, 163, 103);

    // Simulate browser layout completing via ResizeObserver and flush Ariakit's collection rAF
    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
    });

    expect(tabList.style.getPropertyValue('--tab-left')).toBe('');
    expect(tabList.style.getPropertyValue('--tab-width')).toBe('');

    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement | null;
    expect(indicator).not.toBeNull();
    expect(indicator).toHaveAttribute('aria-hidden', 'true');
    expect(indicator?.style.transform).toBe('translate3d(0px, 0, 0) scaleX(72)');
    expect(indicator?.style.opacity).toBe('1');
    expect(allTab).toHaveAttribute('data-state', 'active');
    expect(imagesTab).toHaveAttribute('data-state', 'inactive');

    // Flush mount rAF so transitions activate for subsequent switches
    act(() => {
      rafCallbacks.splice(0).forEach((cb) => cb(16));
    });
    expect(indicator).toHaveAttribute('data-ready', 'true');

    fireEvent.click(imagesTab);
    expect(imagesTab).toHaveAttribute('data-state', 'active');
    expect(allTab).toHaveAttribute('data-state', 'inactive');
    expect(indicator?.style.transform).toBe('translate3d(163px, 0, 0) scaleX(103)');
    expect(tabList.style.getPropertyValue('--tab-left')).toBe('');
    expect(tabList.style.getPropertyValue('--tab-width')).toBe('');
  });

  it('updates active indicator on keyboard ArrowRight and ResizeObserver label changes', async () => {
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

    const rafCallbacks: FrameRequestCallback[] = [];
    window.requestAnimationFrame = jest.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    window.cancelAnimationFrame = jest.fn();

    const { container } = render(<AnimatedTabs tabs={TABS} defaultSelectedId="all" />);
    const [allTab, newsTab, imagesTab] = screen.getAllByRole('tab');
    mockTabMetrics(allTab, 0, 72);
    mockTabMetrics(newsTab, 72, 91);
    mockTabMetrics(imagesTab, 163, 103);

    // Tab list plus all rendered tabs are observed so sibling label/font resizes realign
    expect(observed).toContain(screen.getByRole('tablist'));
    expect(observed).toContain(allTab);
    expect(observed).toContain(newsTab);
    expect(observed).toContain(imagesTab);

    // Flush Ariakit's collection microtask and mount rAFs so tabs register and transitions activate
    await act(async () => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
      await Promise.resolve();
      rafCallbacks.splice(0).forEach((cb) => cb(16));
      await Promise.resolve();
      rafCallbacks.splice(0).forEach((cb) => cb(24));
    });

    await user.click(allTab);
    await user.keyboard('{ArrowRight}');
    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement;
    expect(newsTab).toHaveAttribute('data-state', 'active');
    expect(indicator.style.transform).toBe('translate3d(72px, 0, 0) scaleX(91)');

    // Simulate dynamic label growth shifting the active News tab right
    mockTabMetrics(newsTab, 240, 110);
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });
    expect(indicator.style.transition).toBe('none');
    expect(indicator.style.transform).toBe('translate3d(240px, 0, 0) scaleX(110)');

    // Next rAF restores CSS transition for future tab switches
    act(() => {
      rafCallbacks.splice(0).forEach((cb) => cb(32));
    });
    expect(indicator.style.transition).toBe('');

    // Switching tabs before a pending resize snap rAF clears transition immediately
    mockTabMetrics(newsTab, 250, 110);
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });
    expect(indicator.style.transition).toBe('none');
    fireEvent.click(imagesTab);
    expect(indicator.style.transition).toBe('');
    expect(indicator.style.transform).toBe('translate3d(163px, 0, 0) scaleX(103)');
  });

  it('hides the indicator safely when tabs is empty', () => {
    const { container } = render(<AnimatedTabs tabs={[]} />);
    const indicator = container.querySelector('[data-tab-indicator]') as HTMLElement | null;
    expect(indicator).not.toBeNull();
    expect(indicator?.style.opacity).toBe('0');
  });

  it('transitions only transform in AnimatedTabs.css and disables indicator motion under reduced motion', () => {
    const css = fs.readFileSync(path.resolve(__dirname, 'AnimatedTabs.css'), 'utf8');
    expect(css).not.toContain('transition: all');
    expect(css).not.toContain('--tab-left');
    expect(css).not.toContain('--tab-width');
    expect(css).toContain('transform-origin: 0 0');
    expect(css).toContain('transition-property: transform');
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
