import React, { useState, useRef, useLayoutEffect, useEffect, useCallback, memo } from 'react';
import { ListX } from 'lucide-react';
import { disabledInkClasses, resolveArrowKey } from '~/utils';
import EmptyState from './EmptyState';
import { useLocalize } from '~/hooks';

/** Matches the `inset-y-1` the single-row indicator uses. */
const INDICATOR_INSET = 4;
const PILL_DURATION_MS = 200;
const PILL_EASING = 'cubic-bezier(0.23, 1, 0.32, 1)';

interface PillRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function applyStaticRect(indicator: HTMLDivElement, rect: PillRect, wrap: boolean): void {
  indicator.style.width = `${rect.width}px`;
  if (wrap) {
    indicator.style.height = `${rect.height}px`;
    indicator.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    return;
  }
  indicator.style.height = '';
  indicator.style.transform = `translate3d(${rect.left}px, 0, 0)`;
}

function readInFlightRect(
  container: HTMLDivElement,
  indicator: HTMLDivElement,
  wrap: boolean,
): PillRect | null {
  const containerRect = container.getBoundingClientRect();
  const indRect = indicator.getBoundingClientRect();
  if (containerRect.width <= 0 || indRect.width <= 0) {
    return null;
  }
  const scaleX = container.offsetWidth > 0 ? containerRect.width / container.offsetWidth : 1;
  const scaleY = container.offsetHeight > 0 ? containerRect.height / container.offsetHeight : 1;
  return {
    left: (indRect.left - containerRect.left) / scaleX - container.clientLeft,
    top: wrap ? (indRect.top - containerRect.top) / scaleY - container.clientTop : 0,
    width: indRect.width / scaleX,
    height: wrap ? indRect.height / scaleY : indicator.offsetHeight,
  };
}

interface Option {
  value: string;
  label: string;
  icon?: React.ReactNode;
}

interface RadioProps {
  options: Option[];
  value?: string;
  onChange?: (value: string) => void;
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  fullWidth?: boolean;
  /** Lets the segments flow onto a second row instead of overflowing their
   *  container. A `whitespace-nowrap` label plus `px-4` gives every segment a hard
   *  minimum width, so five of them (translated labels are longer still) push past a
   *  dialog's width on a phone and the choices past the edge become unreachable.
   *  The moving indicator follows across rows; the single-row default is untouched. */
  wrap?: boolean;
  /** `sm` fits a section header row beside its label; `lg` gives each segment a 40px touch
   *  target, for a control a phone reaches with a thumb. */
  size?: 'default' | 'sm' | 'lg';
  /** `raised` lightens the track one step and the selected pill with it, for a group on a raised
   *  surface such as a popover, where the default track would blend into the surface behind it. */
  tone?: 'default' | 'raised';
  'aria-label'?: string;
  'aria-labelledby'?: string;
}

/** The track and the selected segment's pill, as a pair that always contrast with each other. */
const toneClasses = {
  default: { track: 'bg-surface-secondary', pill: 'bg-surface-primary' },
  raised: { track: 'bg-surface-tertiary', pill: 'bg-surface-primary-alt' },
} as const;

const segmentSizeClasses = {
  default: 'h-[2.125rem] px-4 text-sm',
  sm: 'h-7 px-2.5 text-xs',
  lg: 'h-10 px-4 text-sm',
} as const;

const Radio: React.NamedExoticComponent<RadioProps> = memo(function Radio({
  options,
  value,
  onChange,
  disabled = false,
  className = '',
  buttonClassName = '',
  fullWidth = false,
  wrap = false,
  size = 'default',
  tone = 'default',
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
}: RadioProps) {
  const localize = useLocalize();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const prevRectRef = useRef<PillRect | null>(null);
  const prevValueRef = useRef<string | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const [currentValue, setCurrentValue] = useState<string>(value ?? '');

  const handleChange = (newValue: string) => {
    setCurrentValue(newValue);
    onChange?.(newValue);
  };

  /** A radiogroup is a single tab stop: the roving `tabIndex` puts focus on the
   *  checked segment and the arrows move the selection, per WAI-ARIA. Without
   *  this every segment was its own tab stop and keyboard users could focus a
   *  segment but never reach the others' selection behavior. */
  const handleKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (disabled || options.length < 2) {
      return;
    }
    const moves: Record<string, number> = {
      ArrowRight: index + 1,
      ArrowDown: index + 1,
      ArrowLeft: index - 1,
      ArrowUp: index - 1,
      Home: 0,
      End: options.length - 1,
    };
    const target = moves[resolveArrowKey(event.key, event.currentTarget)];
    if (target == null) {
      return;
    }
    event.preventDefault();
    // Wraps, so holding ArrowRight from the last segment returns to the first.
    const next = (target + options.length) % options.length;
    const nextValue = options[next].value;
    // Focus follows the key unconditionally; the selection only changes when it
    // actually moves. Home on the first segment and End on the last land where
    // they started, and firing `onChange` there would dirty a form for a
    // selection that never changed.
    buttonRefs.current[next]?.focus();
    if (nextValue === currentValue) {
      return;
    }
    handleChange(nextValue);
  };

  const selectedIndex = options.findIndex((opt) => opt.value === currentValue);
  const selectedValue = selectedIndex >= 0 ? options[selectedIndex].value : null;
  const optionKeys = options.map((opt) => opt.value).join('\0');
  buttonRefs.current.length = options.length;

  const syncIndicator = useCallback(
    (animate: boolean) => {
      const container = containerRef.current;
      const indicator = indicatorRef.current;
      const selectedButton = selectedIndex >= 0 ? buttonRefs.current[selectedIndex] : null;
      if (!container || !indicator || !selectedButton) {
        animationRef.current?.cancel();
        animationRef.current = null;
        prevRectRef.current = null;
        prevValueRef.current = null;
        return;
      }

      // offsetWidth/offsetLeft are layout metrics: unlike getBoundingClientRect they
      // are not distorted by the dialog's open transform (scale), and they resolve to
      // whole pixels, so the indicator matches its segment and keeps crisp borders.
      let nextRect: PillRect;
      if (!wrap) {
        nextRect = {
          left: selectedButton.offsetLeft,
          top: 0,
          width: selectedButton.offsetWidth,
          height: indicator.offsetHeight,
        };
      } else {
        // Wrapped, the indicator also has to move vertically, so it carries its own
        // height rather than stretching between the container's insets, and it has to
        // reproduce what `inset-y-1` produces for a row that still fits.
        //
        // That geometry depends on the container's own vertical padding, because the
        // insets resolve against its padding box: a group styled `px-1` gets a pill
        // inset inside its segment, while one styled `p-1` gets a pill that covers the
        // segment exactly. The first row's `offsetTop` is that padding, so measuring it
        // keeps both cases identical when a group turns `wrap` on; assuming zero shrank
        // a padded group's pill by 8px and left it floating inside the segment.
        const rowInset = buttonRefs.current[0]?.offsetTop ?? 0;
        nextRect = {
          left: selectedButton.offsetLeft,
          top: selectedButton.offsetTop - rowInset + INDICATOR_INSET,
          width: selectedButton.offsetWidth,
          height: Math.max(0, selectedButton.offsetHeight + rowInset * 2 - INDICATOR_INSET * 2),
        };
      }

      const running = animationRef.current;
      const prevRect =
        running && running.playState === 'running'
          ? (readInFlightRect(container, indicator, wrap) ?? prevRectRef.current)
          : prevRectRef.current;

      if (running) {
        running.cancel();
        animationRef.current = null;
      }

      applyStaticRect(indicator, nextRect, wrap);

      if (
        animate &&
        prevRect != null &&
        nextRect.width > 0 &&
        prevRect.width > 0 &&
        !prefersReducedMotion() &&
        typeof indicator.animate === 'function'
      ) {
        const sx = prevRect.width / nextRect.width;
        const sy =
          wrap && nextRect.height > 0 && prevRect.height > 0
            ? prevRect.height / nextRect.height
            : 1;
        const hasDelta =
          Math.abs(prevRect.left - nextRect.left) > 0.5 ||
          (wrap && Math.abs(prevRect.top - nextRect.top) > 0.5) ||
          Math.abs(sx - 1) > 0.005 ||
          (wrap && Math.abs(sy - 1) > 0.005);

        if (hasDelta) {
          const fromTransform = wrap
            ? `translate3d(${prevRect.left}px, ${prevRect.top}px, 0) scale(${sx}, ${sy})`
            : `translate3d(${prevRect.left}px, 0, 0) scaleX(${sx})`;
          const toTransform = wrap
            ? `translate3d(${nextRect.left}px, ${nextRect.top}px, 0) scale(1, 1)`
            : `translate3d(${nextRect.left}px, 0, 0) scaleX(1)`;
          const anim = indicator.animate(
            [{ transform: fromTransform }, { transform: toTransform }],
            { duration: PILL_DURATION_MS, easing: PILL_EASING },
          );
          animationRef.current = anim;
          const clear = () => {
            if (animationRef.current === anim) {
              animationRef.current = null;
            }
          };
          anim.onfinish = clear;
          anim.oncancel = clear;
        }
      }

      prevRectRef.current = nextRect;
      prevValueRef.current = selectedValue;
    },
    [selectedIndex, selectedValue, wrap],
  );

  const syncRef = useRef(syncIndicator);
  syncRef.current = syncIndicator;

  // Measure before paint; animate only when switching between two valid selections.
  useLayoutEffect(() => {
    const shouldAnimate =
      prevValueRef.current != null &&
      selectedValue != null &&
      prevValueRef.current !== selectedValue;
    syncIndicator(shouldAnimate);
  }, [syncIndicator, selectedValue, optionKeys]);

  // Keep a single ResizeObserver across selections so resizes, zoom, dynamic labels,
  // and dialog open transitions snap the pill cleanly without tearing down per click.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => syncRef.current(false));
      observer.observe(container);
      for (let i = 0; i < options.length; i++) {
        const button = buttonRefs.current[i];
        if (button) {
          observer.observe(button);
        }
      }
    }

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) {
        syncRef.current(false);
      }
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [optionKeys, options.length]);

  useEffect(() => {
    return () => {
      animationRef.current?.cancel();
      animationRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    if (value !== undefined) {
      setCurrentValue(value);
    }
  }, [value]);

  if (options.length === 0) {
    return (
      <div
        className={`${toneClasses[tone].track} relative inline-flex items-center rounded-lg p-1 opacity-50`}
        role="radiogroup"
        aria-labelledby={ariaLabelledBy}
      >
        <EmptyState icon={ListX} title={localize('com_ui_no_options')} />
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`relative ${fullWidth ? 'flex' : 'inline-flex'} ${
        wrap ? 'flex-wrap' : ''
      } ${toneClasses[tone].track} items-center rounded-lg px-0.75 ${className}`}
      role="radiogroup"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
    >
      {selectedIndex >= 0 && (
        <div
          ref={indicatorRef}
          aria-hidden="true"
          className={`${toneClasses[tone].pill} pointer-events-none absolute left-0 origin-top-left rounded-md shadow-xs ${
            wrap ? 'top-0' : 'inset-y-0.75'
          }`}
        />
      )}
      {options.map((option, index) => (
        <button
          key={option.value}
          ref={(el) => {
            buttonRefs.current[index] = el;
          }}
          type="button"
          role="radio"
          aria-checked={currentValue === option.value}
          tabIndex={selectedIndex === index || (selectedIndex < 0 && index === 0) ? 0 : -1}
          onClick={() => handleChange(option.value)}
          onKeyDown={(event) => handleKeyDown(event, index)}
          disabled={disabled}
          className={`focus-visible:ring-focus-control relative z-10 flex items-center justify-center gap-2 rounded-md font-medium ${segmentSizeClasses[size]} transition-colors duration-150 focus-visible:ring-2 focus-visible:outline-hidden motion-reduce:transition-none ${
            currentValue === option.value ? 'text-text-primary' : 'text-text-secondary'
          } ${disabled ? 'cursor-not-allowed opacity-50' : ''} ${disabledInkClasses} ${fullWidth ? 'flex-1' : ''} ${buttonClassName}`}
        >
          {option.icon && (
            <span className="shrink-0" aria-hidden="true">
              {option.icon}
            </span>
          )}
          <span className="whitespace-nowrap">{option.label}</span>
        </button>
      ))}
    </div>
  );
});

export default Radio;
