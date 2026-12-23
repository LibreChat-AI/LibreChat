import type { SyntheticEvent } from 'react';
import { isOverflowing, showTooltipOnOverflow, suppressUnclippedFocusTooltip } from './overflow';

function mockBox(
  element: HTMLElement,
  {
    scrollWidth,
    clientWidth,
    scrollHeight = 16,
    clientHeight = 16,
  }: {
    scrollWidth: number;
    clientWidth: number;
    scrollHeight?: number;
    clientHeight?: number;
  },
) {
  Object.defineProperty(element, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: clientWidth });
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: clientHeight });
}

describe('overflow tooltip helpers', () => {
  it('checks the element itself when there are no .truncate descendants', () => {
    const el = document.createElement('span');
    mockBox(el, { scrollWidth: 200, clientWidth: 100 });
    expect(isOverflowing(el)).toBe(true);

    mockBox(el, { scrollWidth: 100, clientWidth: 100 });
    expect(isOverflowing(el)).toBe(false);
  });

  it('checks .truncate descendants inside a flex anchor wrapper', () => {
    const anchor = document.createElement('a');
    const stem = document.createElement('span');
    stem.className = 'truncate';
    const ext = document.createElement('span');
    ext.className = 'truncate';
    anchor.append(stem, ext);

    mockBox(anchor, { scrollWidth: 120, clientWidth: 120 });
    mockBox(stem, { scrollWidth: 90, clientWidth: 90 });
    mockBox(ext, { scrollWidth: 30, clientWidth: 30 });
    expect(isOverflowing(anchor)).toBe(false);

    mockBox(stem, { scrollWidth: 240, clientWidth: 90 });
    expect(isOverflowing(anchor)).toBe(true);

    mockBox(stem, { scrollWidth: 90, clientWidth: 90 });
    mockBox(ext, { scrollWidth: 60, clientWidth: 30 });
    expect(isOverflowing(anchor)).toBe(true);
  });

  it('gates hover and focus tooltips strictly on actual overflow', () => {
    const anchor = document.createElement('div');
    const text = document.createElement('span');
    text.className = 'truncate';
    anchor.append(text);

    mockBox(text, { scrollWidth: 80, clientWidth: 120 });
    const preventDefault = jest.fn();
    const unclippedEvent = {
      currentTarget: anchor,
      preventDefault,
    } as unknown as SyntheticEvent<HTMLElement>;

    expect(showTooltipOnOverflow(unclippedEvent)).toBe(false);
    suppressUnclippedFocusTooltip(unclippedEvent);
    expect(preventDefault).toHaveBeenCalledTimes(1);

    mockBox(text, { scrollWidth: 220, clientWidth: 120 });
    preventDefault.mockClear();
    expect(showTooltipOnOverflow(unclippedEvent)).toBe(true);
    suppressUnclippedFocusTooltip(unclippedEvent);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
