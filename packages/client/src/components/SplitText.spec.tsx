import { act, fireEvent, render } from '@testing-library/react';
import SplitText from './SplitText';

let mockRemScale = 1;
let mockReducedMotion = false;

jest.mock('~/hooks/useRemScale', () => ({
  __esModule: true,
  default: () => mockRemScale,
}));

jest.mock('~/hooks/useMediaQuery', () => ({
  __esModule: true,
  default: (query: string) =>
    query === '(prefers-reduced-motion: reduce)' ? mockReducedMotion : false,
}));

const mockIntersectingObserver = () =>
  jest.spyOn(window, 'IntersectionObserver').mockImplementation((callback) => {
    const observer: IntersectionObserver = {
      root: null,
      rootMargin: '',
      thresholds: [0],
      observe(target) {
        callback(
          [
            {
              target,
              isIntersecting: true,
              intersectionRatio: 1,
              time: 0,
              boundingClientRect: target.getBoundingClientRect(),
              intersectionRect: target.getBoundingClientRect(),
              rootBounds: null,
            },
          ],
          observer,
        );
      },
      unobserve() {},
      disconnect() {},
      takeRecords: () => [],
    };
    return observer;
  });

beforeEach(() => {
  mockRemScale = 1;
  mockReducedMotion = false;
});

describe('SplitText', () => {
  it('renders ZWJ emojis intact without splitting grapheme clusters', () => {
    const emojis = ['🚧', '❤️‍🔥', '💜', '🦎', '❌', '✅', '⚠️'];
    const originalText = emojis.join('');

    const { container } = render(<SplitText text={originalText} />);
    const segments = container.querySelectorAll('p > span[data-split-segment]');

    expect(segments).toHaveLength(1);
    expect(segments[0].textContent).toBe(originalText);
    expect(container.querySelector('.sr-only')).toHaveTextContent(originalText);
  });

  it.each(['سلام', 'می‌توانید', 'مرحبا', 'שלום'])(
    'keeps the RTL word %s in one unbroken segment so cursive shaping stays intact',
    (word) => {
      const { container } = render(<SplitText text={word} />);
      const segments = container.querySelectorAll('p > span[data-split-segment]');

      expect(segments).toHaveLength(1);
      expect(segments[0]).toHaveTextContent(word);
      expect(container.querySelector('p')).toHaveAttribute('dir', 'auto');
    },
  );

  it.each(['سلام OpenAI 123!', 'سلام John Smith', 'Hello שלום עולם', 'مرحبا بكم'])(
    'keeps mixed-script RTL greeting %s in one wrapping text run for bidi ordering',
    (text) => {
      const { container } = render(<SplitText text={text} />);
      const segments = container.querySelectorAll('p > span[data-split-segment]');

      expect(segments).toHaveLength(1);
      expect(segments[0].childNodes).toHaveLength(1);
      expect(segments[0].firstChild?.nodeType).toBe(Node.TEXT_NODE);
      expect(segments[0].textContent).toBe(text);
      expect(segments[0]).toHaveClass('whitespace-normal', 'wrap-anywhere', 'max-w-full');
      expect(container.querySelector('.sr-only')).toHaveTextContent(text);
    },
  );

  it('uses word-level compositor segments without permanent will-change or transition-opacity', () => {
    const observerSpy = mockIntersectingObserver();
    try {
      const { container } = render(<SplitText text="Good morning, Daniel Xavier" />);
      const segments = container.querySelectorAll<HTMLElement>('p > span[data-split-segment]');

      expect(Array.from(segments).map((s) => s.textContent)).toEqual([
        'Good',
        'morning,',
        'Daniel',
        'Xavier',
      ]);
      for (const segment of segments) {
        expect(segment).toHaveAttribute('data-split-segment', 'animated');
        expect(segment).toHaveClass('max-w-full', 'wrap-anywhere');
        expect(segment).not.toHaveClass('whitespace-nowrap');
        expect(segment).not.toHaveClass('will-change-transform');
        expect(segment).not.toHaveClass('transition-opacity');
      }
      // Total stagger across words stays capped so overall entrance remains <= 300ms.
      const lastDelay = parseInt(
        segments[segments.length - 1].style.getPropertyValue('--split-delay'),
        10,
      );
      expect(lastDelay).toBeLessThanOrEqual(80);
    } finally {
      observerSpy.mockRestore();
    }
  });

  it('allows long unbreakable words to wrap instead of forcing whitespace-nowrap clipping', () => {
    const { container } = render(<SplitText text="Benachrichtigungseinstellungen" />);
    const paragraph = container.querySelector('p');
    const segment = container.querySelector('p > span[data-split-segment]');

    expect(paragraph).toHaveClass('max-w-full', 'min-w-0', 'wrap-anywhere', 'whitespace-normal');
    expect(segment).toHaveClass('max-w-full', 'wrap-anywhere', 'whitespace-normal');
    expect(segment).not.toHaveClass('whitespace-nowrap');
  });

  it('renders immediately static under prefers-reduced-motion and still notifies completion', () => {
    mockReducedMotion = true;
    const observerSpy = mockIntersectingObserver();
    const rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    const onComplete = jest.fn();

    try {
      const { container } = render(
        <SplitText text="Still up, Ada?" onLetterAnimationComplete={onComplete} />,
      );
      const segments = container.querySelectorAll('p > span[data-split-segment]');

      expect(segments).toHaveLength(3);
      for (const segment of segments) {
        expect(segment).toHaveAttribute('data-split-segment', 'static');
        expect((segment as HTMLElement).style.opacity).toBe('');
        expect((segment as HTMLElement).style.transform).toBe('');
      }
      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      rafSpy.mockRestore();
      observerSpy.mockRestore();
    }
  });

  it('fires onLetterAnimationComplete once when the last segment animation ends', () => {
    const observerSpy = mockIntersectingObserver();
    const onComplete = jest.fn();

    try {
      const { container } = render(
        <SplitText text="Hello world" onLetterAnimationComplete={onComplete} />,
      );
      const segments = container.querySelectorAll('p > span[data-split-segment]');
      const last = segments[segments.length - 1];

      const event = new Event('animationend', { bubbles: true });
      Object.defineProperty(event, 'animationName', { value: 'lc-split-text-in' });
      fireEvent(last, event);
      fireEvent(last, event);

      expect(onComplete).toHaveBeenCalledTimes(1);
    } finally {
      observerSpy.mockRestore();
    }
  });

  it('does not fire onLetterAnimationComplete for empty text', () => {
    mockReducedMotion = true;
    const observerSpy = mockIntersectingObserver();
    const onComplete = jest.fn();

    try {
      const { container } = render(<SplitText text="" onLetterAnimationComplete={onComplete} />);
      expect(container.querySelectorAll('p > span[data-split-segment]')).toHaveLength(0);
      expect(onComplete).not.toHaveBeenCalled();
    } finally {
      observerSpy.mockRestore();
    }
  });

  it.each([
    ['rtl', 'Welcome to reeva::chat', ['Welcome', 'to', 'reeva::chat']],
    ['ltr', 'שלום עולם', ['שלום עולם']],
  ])('uses the accessible copy to resolve %s-document greeting %s', (dir, text, expectedWords) => {
    const previousDir = document.documentElement.dir;
    document.documentElement.dir = dir;
    try {
      const { container } = render(<SplitText text={text} />);
      const paragraph = container.querySelector('p');
      expect(paragraph).toHaveAttribute('dir', 'auto');

      const accessibleCopy = paragraph?.querySelector('.sr-only');
      expect(paragraph?.firstElementChild).toBe(accessibleCopy);
      expect(accessibleCopy).toHaveTextContent(text);
      expect(accessibleCopy?.closest('[aria-hidden="true"]')).toBeNull();

      const wordBoxes = container.querySelectorAll('p > span[dir="auto"]');
      expect(wordBoxes).toHaveLength(expectedWords.length);
      for (const [index, box] of Array.from(wordBoxes).entries()) {
        expect(box).toHaveAttribute('aria-hidden', 'true');
        expect(box.textContent).toBe(expectedWords[index]);
      }
    } finally {
      document.documentElement.dir = previousDir;
    }
  });

  it('reports new wrapping after scale changes without changing the text', () => {
    jest.useFakeTimers();
    const observerSpy = mockIntersectingObserver();
    const onLineCountChange = jest.fn();
    const animation = { opacity: 1, transform: 'none' };
    const props = {
      text: 'A stable greeting',
      delay: 0,
      animationFrom: animation,
      animationTo: animation,
      onLineCountChange,
    };
    const view = render(<SplitText {...props} />);
    const paragraph = view.container.querySelector('p')!;
    let height = 20;
    Object.defineProperty(paragraph, 'offsetHeight', { get: () => height });
    try {
      paragraph.style.lineHeight = '20px';
      act(() => jest.advanceTimersByTime(100));
      expect(onLineCountChange).toHaveBeenLastCalledWith(1);

      mockRemScale = 1.5;
      height = 60;
      paragraph.style.lineHeight = '30px';
      view.rerender(<SplitText {...props} />);
      act(() => jest.advanceTimersByTime(100));
      expect(onLineCountChange).toHaveBeenLastCalledWith(2);
    } finally {
      view.unmount();
      observerSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
