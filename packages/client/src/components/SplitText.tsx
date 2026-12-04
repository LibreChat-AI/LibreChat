import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnimationEvent, CSSProperties, FC } from 'react';
import useMediaQuery from '~/hooks/useMediaQuery';
import useRemScale from '~/hooks/useRemScale';
import './SplitText.css';

const TEXT_ALIGN: Record<NonNullable<SplitTextProps['textAlign']>, string> = {
  left: 'text-left',
  right: 'text-right',
  center: 'text-center',
  justify: 'text-justify',
  start: 'text-start',
  end: 'text-end',
};

/**
 * Scripts whose cursive shaping or bidirectional word ordering breaks if split
 * across separate `inline-block` spans. Kept as a single wrapping text node so
 * the browser resolves joining and bidi layout natively.
 */
const RTL_SCRIPT_PATTERN =
  /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;

const DEFAULT_FROM = { opacity: 0, transform: 'translate3d(0, 10px, 0)' };
const DEFAULT_TO = { opacity: 1, transform: 'translate3d(0, 0, 0)' };
const DEFAULT_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';
const DEFAULT_DURATION_MS = 200;
const MAX_WORD_STEP_MS = 25;
const MAX_TOTAL_STAGGER_MS = 80;
const FALLBACK_BUFFER_MS = 100;

interface SplitTextProps {
  text?: string;
  className?: string;
  delay?: number;
  duration?: number;
  animationFrom?: { opacity: number; transform: string };
  animationTo?: { opacity: number; transform: string };
  easing?: string | ((t: number) => number);
  threshold?: number;
  rootMargin?: string;
  textAlign?: 'left' | 'right' | 'center' | 'justify' | 'start' | 'end';
  onLetterAnimationComplete?: () => void;
  onLineCountChange?: (lineCount: number) => void;
}

const SplitText: FC<SplitTextProps> = ({
  text = '',
  className = '',
  delay = 25,
  duration = DEFAULT_DURATION_MS,
  animationFrom = DEFAULT_FROM,
  animationTo = DEFAULT_TO,
  easing = DEFAULT_EASING,
  threshold = 0.1,
  rootMargin = '-100px',
  textAlign = 'center',
  onLetterAnimationComplete,
  onLineCountChange,
}) => {
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const remScale = useRemScale();

  const containsRtl = useMemo(() => RTL_SCRIPT_PATTERN.test(text), [text]);
  const segments = useMemo(() => {
    if (!text.trim()) {
      return [];
    }
    if (containsRtl) {
      return [text];
    }
    return text.split(/\s+/).filter((word) => word.length > 0);
  }, [text, containsRtl]);

  const isStatic =
    prefersReducedMotion ||
    duration <= 0 ||
    (animationFrom.opacity === animationTo.opacity &&
      animationFrom.transform === animationTo.transform);

  const [inView, setInView] = useState(
    () => typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function',
  );
  const ref = useRef<HTMLParagraphElement>(null);
  const completedRef = useRef(false);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCompleteRef = useRef(onLetterAnimationComplete);
  onCompleteRef.current = onLetterAnimationComplete;

  const easingValue = typeof easing === 'string' && easing.trim() ? easing : DEFAULT_EASING;
  const maxDelayMs = useMemo(() => {
    if (segments.length <= 1 || delay <= 0) {
      return 0;
    }
    return Math.min(
      (segments.length - 1) * Math.min(delay, MAX_WORD_STEP_MS),
      MAX_TOTAL_STAGGER_MS,
    );
  }, [segments.length, delay]);

  const fireComplete = useCallback(() => {
    if (completedRef.current) {
      return;
    }
    completedRef.current = true;
    if (fallbackTimerRef.current != null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    onCompleteRef.current?.();
  }, []);

  useEffect(() => {
    completedRef.current = false;
  }, [text]);

  useEffect(() => {
    const element = ref.current;
    if (
      !element ||
      typeof window === 'undefined' ||
      typeof window.IntersectionObserver !== 'function'
    ) {
      setInView(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setInView(true);
          observer.unobserve(element);
        }
      },
      { threshold, rootMargin },
    );

    observer.observe(element);
    return () => observer.disconnect();
  }, [threshold, rootMargin]);

  useEffect(() => {
    if (!inView || segments.length === 0) {
      return;
    }

    if (isStatic) {
      if (typeof requestAnimationFrame === 'function') {
        const frame = requestAnimationFrame(fireComplete);
        return () => cancelAnimationFrame(frame);
      }
      fireComplete();
      return;
    }

    fallbackTimerRef.current = setTimeout(fireComplete, duration + maxDelayMs + FALLBACK_BUFFER_MS);
    return () => {
      if (fallbackTimerRef.current != null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, [inView, segments.length, isStatic, duration, maxDelayMs, fireComplete, text]);

  useEffect(() => {
    const element = ref.current;
    if (!element || !inView || !onLineCountChange) {
      return;
    }
    const timeout = setTimeout(() => {
      const style = getComputedStyle(element);
      const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
      onLineCountChange(Math.round(element.offsetHeight / lineHeight));
    }, 100);
    return () => clearTimeout(timeout);
  }, [inView, text, onLineCountChange, remScale]);

  const handleLastAnimationEnd = useCallback(
    (event: AnimationEvent<HTMLSpanElement>) => {
      if (event.target === event.currentTarget && event.animationName === 'lc-split-text-in') {
        fireComplete();
      }
    },
    [fireComplete],
  );

  const shouldAnimate = inView && !isStatic;
  let segmentState: 'static' | 'animated' | 'pending' = 'pending';
  if (isStatic) {
    segmentState = 'static';
  } else if (inView) {
    segmentState = 'animated';
  }

  return (
    <p
      ref={ref}
      dir="auto"
      style={
        {
          '--split-from-opacity': animationFrom.opacity,
          '--split-from-transform': animationFrom.transform,
          '--split-to-opacity': animationTo.opacity,
          '--split-to-transform': animationTo.transform,
          '--split-duration': `${duration}ms`,
          '--split-easing': easingValue,
        } as CSSProperties
      }
      /* Balanced: the heading is sized by its length, not the width it lands in, so an
         unbalanced wrap on a narrow screen can leave its last word alone on a line. */
      className={`split-parent block max-w-full min-w-0 text-balance wrap-anywhere whitespace-normal ${TEXT_ALIGN[textAlign]} ${className}`}
    >
      {/* The paragraph's auto direction ignores word boxes with their own dir. */}
      <span className="sr-only">{text}</span>
      {segments.map((segment, index) => {
        const segmentDelayMs =
          segments.length > 1 && maxDelayMs > 0
            ? Math.round((index / (segments.length - 1)) * maxDelayMs)
            : 0;
        const isLast = index === segments.length - 1;

        return (
          <Fragment key={`${index}-${segment}`}>
            <span
              dir="auto"
              aria-hidden="true"
              data-split-segment={segmentState}
              style={{ '--split-delay': `${segmentDelayMs}ms` } as CSSProperties}
              onAnimationEnd={isLast && shouldAnimate ? handleLastAnimationEnd : undefined}
              className="inline-block max-w-full wrap-anywhere whitespace-normal"
            >
              {segment}
            </span>
            {!isLast && ' '}
          </Fragment>
        );
      })}
    </p>
  );
};

export default SplitText;
