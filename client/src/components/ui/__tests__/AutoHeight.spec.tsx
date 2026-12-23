import React from 'react';
import { act, render, screen } from '@testing-library/react';
import AutoHeight from '../AutoHeight';

function stubReducedMotion(reduce: boolean) {
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: query.includes('prefers-reduced-motion') ? reduce : false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

describe('AutoHeight', () => {
  const originalMatchMedia = window.matchMedia;

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    jest.restoreAllMocks();
  });

  it('keeps caller class overrides when the shared component merges classes', () => {
    render(
      <AutoHeight className="overflow-visible duration-150">
        <p>{'Override layout'}</p>
      </AutoHeight>,
    );
    const clip = screen.getByText('Override layout').parentElement?.parentElement;
    expect(clip).toHaveClass('overflow-visible', 'duration-150');
    expect(clip).not.toHaveClass('overflow-hidden', 'duration-200');
  });

  it('sizes the clip box to the measured content with an explicit height transition', () => {
    jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ height: 87.5 } as DOMRect);

    render(
      <AutoHeight>
        <p>{'Which time window?'}</p>
      </AutoHeight>,
    );

    const content = screen.getByText('Which time window?').parentElement as HTMLElement;
    const clip = content.parentElement as HTMLElement;
    expect(clip.style.height).toBe('87.5px');
    expect(clip).toHaveClass(
      'overflow-hidden',
      'transition-height',
      'duration-200',
      'motion-reduce:transition-none',
    );
    expect(clip).not.toHaveClass('transition-all');
  });

  it('uses the layout size, not a rect scaled by an opening dialog zoom (#20131 clipped row)', () => {
    jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ height: 95 } as DOMRect);
    let report: ResizeObserverCallback = () => undefined;
    const original = window.ResizeObserver;
    window.ResizeObserver = jest.fn().mockImplementation((callback: ResizeObserverCallback) => {
      report = callback;
      return { observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn() };
    }) as unknown as typeof ResizeObserver;

    render(
      <AutoHeight>
        <p>{'Add another Discord app'}</p>
      </AutoHeight>,
    );
    act(() =>
      report(
        [{ borderBoxSize: [{ blockSize: 100 }] } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      ),
    );
    window.ResizeObserver = original;

    const clip = screen.getByText('Add another Discord app').parentElement?.parentElement;
    expect(clip?.style.height).toBe('100px');
  });

  it('skips height measurement and inline pinning under prefers-reduced-motion', () => {
    stubReducedMotion(true);
    const rectSpy = jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ height: 140 } as DOMRect);

    render(
      <AutoHeight>
        <p>{'Reduced motion step'}</p>
      </AutoHeight>,
    );

    const content = screen.getByText('Reduced motion step').parentElement as HTMLElement;
    const clip = content.parentElement as HTMLElement;
    expect(clip.style.height).toBe('');
    expect(rectSpy).not.toHaveBeenCalled();
  });
});
