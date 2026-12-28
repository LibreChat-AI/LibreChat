import React from 'react';
import { render, act } from '@testing-library/react';
import useChipWidths from '../useChipWidths';

/** jsdom lays nothing out, so each chip reports the width it was given. */
const widthByLabel: Record<string, number> = {};
Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
  configurable: true,
  get(this: HTMLElement) {
    return widthByLabel[this.textContent ?? ''] ?? 0;
  },
});

interface Chip {
  key: string;
}

let measured: Record<string, number> = {};

function Harness({ items }: { items: Chip[] }) {
  const { rootRef, widths } = useChipWidths(items);
  measured = widths;
  return (
    <div ref={rootRef}>
      {items.map((item) => (
        <span key={item.key} role="listitem">
          {item.key}
        </span>
      ))}
    </div>
  );
}

const chips = (...keys: string[]): Chip[] => keys.map((key) => ({ key }));

describe('useChipWidths', () => {
  beforeEach(() => {
    for (const key of Object.keys(widthByLabel)) {
      delete widthByLabel[key];
    }
    measured = {};
  });

  it('measures each rendered chip width keyed by id', () => {
    Object.assign(widthByLabel, { a: 40, b: 120, c: 80 });
    render(<Harness items={chips('a', 'b', 'c')} />);
    expect(measured).toEqual({ a: 40, b: 120, c: 80 });
  });

  it('updates a chip width in place when its rendered size changes', () => {
    Object.assign(widthByLabel, { a: 40, b: 95 });
    const { rerender } = render(<Harness items={chips('a', 'b')} />);
    expect(measured).toEqual({ a: 40, b: 95 });

    widthByLabel.b = 185;
    act(() => {
      rerender(<Harness items={chips('a', 'b')} />);
    });
    expect(measured).toEqual({ a: 40, b: 185 });
  });

  it('prunes widths for chips that leave and omits unmeasured zero-width chips', () => {
    Object.assign(widthByLabel, { a: 40, b: 120 });
    const { rerender } = render(<Harness items={chips('a', 'b', 'c')} />);
    expect(measured).toEqual({ a: 40, b: 120 });

    act(() => {
      rerender(<Harness items={chips('a')} />);
    });
    expect(measured).toEqual({ a: 40 });
  });

  it('handles an empty list', () => {
    render(<Harness items={[]} />);
    expect(measured).toEqual({});
  });
});
