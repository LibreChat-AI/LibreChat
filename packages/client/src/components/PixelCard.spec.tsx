import { render, cleanup, waitFor, fireEvent, act } from '@testing-library/react';
import { useMediaQuery } from '~/hooks';
import PixelCard from './PixelCard';

const realUseMediaQuery = jest.requireActual('~/hooks/useMediaQuery')
  .default as typeof useMediaQuery;

function createMatchMedia(initial: boolean) {
  let matches = initial;
  const listeners = new Set<() => void>();
  const list = {
    get matches() {
      return matches;
    },
    media: '(prefers-reduced-motion: reduce)',
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn((event: string, listener: () => void) => {
      if (event === 'change') {
        listeners.add(listener);
      }
    }),
    removeEventListener: jest.fn((event: string, listener: () => void) => {
      if (event === 'change') {
        listeners.delete(listener);
      }
    }),
    dispatchEvent: jest.fn(() => true),
  } as unknown as MediaQueryList;

  return {
    list,
    /** The stubbed preference answers its own query; the screen is never printing. */
    query: (query: string) => (query === 'print' ? ({ matches: false } as MediaQueryList) : list),
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

/** The canvas draws with whatever the palette resolved to, so the test reads what the card
 *  asked the page for: which theme variables, and whether it asks again after a theme change. */
describe('PixelCard palette', () => {
  let fillStyles: string[];
  let channels: Record<string, string>;

  beforeEach(() => {
    fillStyles = [];
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return {
        clearRect: jest.fn(),
        fillRect: jest.fn(),
        set fillStyle(value: string) {
          fillStyles.push(value);
        },
      } as unknown as CanvasRenderingContext2D;
    });
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 10,
      height: 10,
    } as DOMRect);
    channels = {
      '--surface-primary-alt': '1 2 3',
      '--surface-tertiary': '1 2 3',
      '--border-medium': '1 2 3',
    };
    const computed = window.getComputedStyle.bind(window);
    jest.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = computed(element);
      return {
        ...style,
        getPropertyValue: (name: string) =>
          name.startsWith('--') ? (channels[name] ?? '') : style.getPropertyValue(name),
      } as CSSStyleDeclaration;
    });
  });

  afterEach(() => {
    cleanup();
    jest.restoreAllMocks();
    document.documentElement.className = '';
  });

  it('draws the default variant from theme variables', async () => {
    render(<PixelCard progress={1} />);

    await waitFor(() => expect(fillStyles).toContain('rgb(1 2 3)'));
    expect(fillStyles.every((style) => style === 'rgb(1 2 3)')).toBe(true);
  });

  it('draws each default slot from its own theme variable, and currentColor when one is unset', async () => {
    channels = { '--surface-primary-alt': '1 1 1', '--surface-tertiary': '2 2 2' };
    jest
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ width: 200, height: 200 } as DOMRect);
    let sample = 0;
    jest.spyOn(Math, 'random').mockImplementation(() => ((sample++ % 7) + 0.5) / 7);
    render(<PixelCard progress={1} />);

    await waitFor(() =>
      expect(new Set(fillStyles)).toEqual(new Set(['rgb(1 1 1)', 'rgb(2 2 2)', 'currentColor'])),
    );
  });

  it('keeps an explicit colors prop as given', async () => {
    render(<PixelCard progress={1} colors="#123456" />);

    await waitFor(() => expect(fillStyles).toContain('#123456'));
    expect(fillStyles.every((style) => style === '#123456')).toBe(true);
  });

  it('re-reads the palette when the theme changes', async () => {
    render(<PixelCard progress={1} />);
    await waitFor(() => expect(fillStyles).toContain('rgb(1 2 3)'));

    fillStyles = [];
    channels = {
      '--surface-primary-alt': '9 9 9',
      '--surface-tertiary': '9 9 9',
      '--border-medium': '9 9 9',
    };
    document.documentElement.classList.add('dark');

    await waitFor(() => expect(fillStyles).toContain('rgb(9 9 9)'));
  });

  it('keeps its pixels when an unrelated root variable changes', async () => {
    render(<PixelCard progress={1} />);
    await waitFor(() => expect(fillStyles).toContain('rgb(1 2 3)'));
    const measure = HTMLElement.prototype.getBoundingClientRect as jest.Mock;
    const layouts = measure.mock.calls.length;

    document.documentElement.style.setProperty('--message-scrollbar-gutter', '8px');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(measure.mock.calls.length).toBe(layouts);
    document.documentElement.style.removeProperty('--message-scrollbar-gutter');
  });
});

describe('PixelCard reduced motion', () => {
  const originalMatchMedia = window.matchMedia;
  let clearRect: jest.Mock;
  let fillRect: jest.Mock;
  let rafSpy: jest.SpyInstance;
  let cafSpy: jest.SpyInstance;

  beforeEach(() => {
    (useMediaQuery as jest.Mock).mockImplementation(realUseMediaQuery);
    clearRect = jest.fn();
    fillRect = jest.fn();
    jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return {
        clearRect,
        fillRect,
        set fillStyle(_value: string) {},
      } as unknown as CanvasRenderingContext2D;
    });
    jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 20,
      height: 20,
    } as DOMRect);
    let nextId = 1;
    rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(() => nextId++);
    cafSpy = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    window.matchMedia = originalMatchMedia;
    (useMediaQuery as jest.Mock).mockImplementation(() => false);
    jest.restoreAllMocks();
  });

  it('draws a settled progress frame synchronously without scheduling requestAnimationFrame under reduced motion', () => {
    const media = createMatchMedia(true);
    window.matchMedia = jest.fn(media.query) as unknown as typeof window.matchMedia;

    const { container, rerender } = render(<PixelCard progress={0.5} colors="#123456" />);
    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    const card = canvas.parentElement as HTMLElement;

    expect(card).toHaveClass('motion-reduce:transition-none');
    expect(rafSpy).not.toHaveBeenCalled();
    const drawsAtHalf = fillRect.mock.calls.length;
    expect(drawsAtHalf).toBeGreaterThan(0);
    expect(canvas.style.opacity).toBe('1');

    fillRect.mockClear();
    rerender(<PixelCard progress={0.95} colors="#123456" />);

    expect(rafSpy).not.toHaveBeenCalled();
    expect(fillRect.mock.calls.length).toBeGreaterThanOrEqual(drawsAtHalf);
    expect(Number(canvas.style.opacity)).toBeCloseTo(0.5, 2);
  });

  it('renders and clears static artwork on hover and focus under reduced motion without rAF', () => {
    const media = createMatchMedia(true);
    window.matchMedia = jest.fn(media.query) as unknown as typeof window.matchMedia;

    const { container } = render(<PixelCard colors="#123456" />);
    const card = container.querySelector('canvas')?.parentElement as HTMLElement;

    expect(rafSpy).not.toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();

    fireEvent.mouseEnter(card);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(fillRect).toHaveBeenCalled();

    clearRect.mockClear();
    fillRect.mockClear();
    fireEvent.mouseLeave(card);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(clearRect).toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();

    fireEvent.focus(card);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(fillRect).toHaveBeenCalled();

    clearRect.mockClear();
    fillRect.mockClear();
    fireEvent.blur(card);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(clearRect).toHaveBeenCalled();
    expect(fillRect).not.toHaveBeenCalled();
  });

  it('cancels an active rAF loop when reduced motion turns on and resumes when it turns off', () => {
    const media = createMatchMedia(false);
    window.matchMedia = jest.fn(media.query) as unknown as typeof window.matchMedia;

    render(<PixelCard progress={0.6} colors="#123456" />);
    expect(rafSpy).toHaveBeenCalled();
    const rafBeforeSwitch = rafSpy.mock.calls.length;

    act(() => {
      media.setMatches(true);
    });

    expect(cafSpy).toHaveBeenCalled();
    expect(rafSpy.mock.calls.length).toBe(rafBeforeSwitch);
    expect(fillRect).toHaveBeenCalled();

    act(() => {
      media.setMatches(false);
    });

    expect(rafSpy.mock.calls.length).toBeGreaterThan(rafBeforeSwitch);
  });
});
