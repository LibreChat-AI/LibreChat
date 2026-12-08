/**
 * @jest-environment jsdom
 */
import React from 'react';
import { act, render } from '@testing-library/react';
import Waveform from '../Waveform';

let mockLevel = 0.5;
let mockReducedMotion = false;
let mockSize = { width: 120, height: 32 };

jest.mock('../../../../react/levels', () => ({
  __esModule: true,
  default: (active: boolean) => () => (active ? mockLevel : null),
}));

jest.mock('../../../../react/motion', () => ({
  __esModule: true,
  default: () => mockReducedMotion,
}));

jest.mock('../../../../react/size', () => ({
  __esModule: true,
  default: () => ({ ref: jest.fn(), ...mockSize }),
}));

function makeFakeContext() {
  return {
    fillStyle: '',
    setTransform: jest.fn(),
    clearRect: jest.fn(),
    beginPath: jest.fn(),
    roundRect: jest.fn(),
    fill: jest.fn(),
  };
}

describe('Waveform dictation canvas', () => {
  let ctx: ReturnType<typeof makeFakeContext>;
  let computedColor: string;
  let colorReadCount: number;
  let frames: FrameRequestCallback[];
  let now: number;

  beforeEach(() => {
    jest.useFakeTimers();
    mockLevel = 0.6;
    mockReducedMotion = false;
    mockSize = { width: 120, height: 32 };
    ctx = makeFakeContext();
    computedColor = 'rgb(33, 33, 33)';
    colorReadCount = 0;
    frames = [];
    now = 1000;

    jest.spyOn(performance, 'now').mockImplementation(() => now);
    jest
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    jest.spyOn(window, 'getComputedStyle').mockImplementation(
      () =>
        ({
          get color() {
            colorReadCount += 1;
            return computedColor;
          },
        }) as CSSStyleDeclaration,
    );
    jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      frames.length = 0;
    });
  });

  afterEach(() => {
    document.documentElement.className = '';
    document.documentElement.removeAttribute('data-theme');
    document.documentElement.removeAttribute('style');
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const stepFrame = (deltaMs: number) => {
    now += deltaMs;
    const pending = frames.splice(0);
    pending.forEach((cb) => cb(now));
  };

  it('caches computed color across animation frames and refreshes on theme or scale mutation', async () => {
    const { unmount } = render(<Waveform active />);
    expect(colorReadCount).toBe(1);

    /* 25 animation frames across >400ms (exercising ring-buffer wraparound) read color zero times. */
    for (let i = 0; i < 25; i++) {
      mockLevel = (i % 5) / 4;
      stepFrame(16);
    }
    expect(colorReadCount).toBe(1);
    expect(ctx.fill).toHaveBeenCalledTimes(25);
    expect(ctx.fillStyle).toBe('rgb(33, 33, 33)');

    /* Theme switch on <html> invalidates the cached color and updates on the next frame. */
    computedColor = 'rgb(236, 236, 236)';
    document.documentElement.classList.add('dark');
    await Promise.resolve();

    stepFrame(16);
    expect(colorReadCount).toBe(2);
    expect(ctx.fillStyle).toBe('rgb(236, 236, 236)');

    /* Inline UI-scale / custom-theme style mutation on <html> also invalidates color. */
    computedColor = 'rgb(250, 200, 100)';
    document.documentElement.style.setProperty('--ui-scale', '1.2');
    await Promise.resolve();

    stepFrame(16);
    expect(colorReadCount).toBe(3);
    expect(ctx.fillStyle).toBe('rgb(250, 200, 100)');

    unmount();
    expect(window.cancelAnimationFrame).toHaveBeenCalled();
  });

  it('throttles redraws to sample cadence under reduced motion and repaints immediately on theme change', async () => {
    mockReducedMotion = true;
    const { rerender, unmount } = render(<Waveform active />);

    /* Initial frame draws immediately without scheduling a 60Hz rAF loop. */
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    expect(ctx.fill).toHaveBeenCalledTimes(1);
    expect(colorReadCount).toBe(1);

    /* Advancing 165ms (3 x 55ms samples) triggers 3 stepped draws, not ~10 60Hz frames. */
    act(() => {
      now += 55;
      jest.advanceTimersByTime(55);
      now += 55;
      jest.advanceTimersByTime(55);
      now += 55;
      jest.advanceTimersByTime(55);
    });
    expect(ctx.fill).toHaveBeenCalledTimes(4);
    expect(colorReadCount).toBe(1);

    /* Mid-dictation theme switch repaints immediately under reduced motion. */
    computedColor = 'rgb(240, 240, 240)';
    document.documentElement.setAttribute('data-theme', 'clickhouse');
    await Promise.resolve();
    expect(colorReadCount).toBe(2);
    expect(ctx.fillStyle).toBe('rgb(240, 240, 240)');
    expect(ctx.fill).toHaveBeenCalledTimes(5);

    /* Stopping dictation clears canvas and cancels scheduled timers so advancing time draws nothing. */
    rerender(<Waveform active={false} />);
    const fillsAfterStop = ctx.fill.mock.calls.length;
    act(() => {
      now += 220;
      jest.advanceTimersByTime(220);
    });
    expect(ctx.fill).toHaveBeenCalledTimes(fillsAfterStop);

    unmount();
  });
});
