import React, { useRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import OverflowTooltip, { isElementOverflowing } from '../OverflowTooltip';

function setDimensions(element: HTMLElement, width: { client: number; scroll: number }) {
  Object.defineProperty(element, 'clientWidth', { value: width.client, configurable: true });
  Object.defineProperty(element, 'scrollWidth', { value: width.scroll, configurable: true });
}

describe('isElementOverflowing', () => {
  it('returns false for null or unclipped elements including 1px zoom rounding', () => {
    expect(isElementOverflowing(null)).toBe(false);
    const span = document.createElement('span');
    setDimensions(span, { client: 120, scroll: 120 });
    expect(isElementOverflowing(span)).toBe(false);
    setDimensions(span, { client: 120, scroll: 121 });
    expect(isElementOverflowing(span)).toBe(false);
  });

  it('returns true when element or marked descendant exceeds container beyond 1px tolerance', () => {
    const wrapper = document.createElement('div');
    const child = document.createElement('span');
    child.setAttribute('data-overflow-target', '');
    wrapper.appendChild(child);

    setDimensions(wrapper, { client: 200, scroll: 200 });
    setDimensions(child, { client: 120, scroll: 120 });
    expect(isElementOverflowing(wrapper)).toBe(false);

    setDimensions(child, { client: 120, scroll: 165 });
    expect(isElementOverflowing(wrapper)).toBe(true);
  });
});

describe('OverflowTooltip', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('shows tooltip on hover and keyboard focus only when targetRef overflows', async () => {
    const settle = (ms: number) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      });

    function Harness({ label }: { label: string }) {
      const textRef = useRef<HTMLSpanElement>(null);
      return (
        <OverflowTooltip
          description={label}
          targetRef={textRef}
          render={
            <button type="button">
              <span ref={textRef}>{label}</span>
            </button>
          }
        />
      );
    }

    const label = 'Long Enterprise Label';
    render(<Harness label={label} />);
    const button = screen.getByRole('button', { name: label });
    const text = screen.getByText(label);

    setDimensions(text, { client: 180, scroll: 180 });
    fireEvent.mouseEnter(button);
    fireEvent.mouseMove(button, { screenX: 10, screenY: 10 });
    await settle(600);
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      button.focus();
    });
    await settle(100);
    expect(screen.queryByRole('tooltip')).toBeNull();
    act(() => {
      button.blur();
    });

    setDimensions(text, { client: 100, scroll: 260 });
    fireEvent.mouseLeave(button);
    fireEvent.mouseEnter(button);
    fireEvent.mouseMove(button, { screenX: 25, screenY: 10 });
    await settle(600);
    expect(screen.getByRole('tooltip')).toHaveTextContent(label);

    fireEvent.mouseLeave(button);
    fireEvent.keyDown(document.body, { key: 'Tab' });
    act(() => {
      button.focus();
    });
    await settle(100);
    expect(screen.getByRole('tooltip')).toHaveTextContent(label);
  });

  it('adds tabIndex=0 only when focusableWhenOverflowing detects truncation', () => {
    const originalRO = global.ResizeObserver;
    let resizeCallback: ResizeObserverCallback | undefined;
    global.ResizeObserver = class {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }

      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;

    try {
      const label = 'Read-only truncated title';
      render(
        <OverflowTooltip
          description={label}
          focusableWhenOverflowing={true}
          render={<span className="truncate">{label}</span>}
        />,
      );
      const span = screen.getByText(label);
      expect(span).not.toHaveAttribute('tabindex');

      setDimensions(span, { client: 90, scroll: 240 });
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(span).toHaveAttribute('tabindex', '0');

      setDimensions(span, { client: 240, scroll: 240 });
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
      });
      expect(span).not.toHaveAttribute('tabindex');
    } finally {
      global.ResizeObserver = originalRO;
    }
  });
});
