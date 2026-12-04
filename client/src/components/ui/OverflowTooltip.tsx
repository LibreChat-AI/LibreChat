import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { TooltipAnchor } from '@librechat/client';
import type { ComponentProps, FocusEvent, MouseEvent, RefObject } from 'react';
import { cn } from '~/utils';

/**
 * True when an element or any marked truncation target inside it overflows its box.
 * The 1px tolerance avoids false-positive tooltips from fractional CSS pixel rounding at zoom.
 */
export function isElementOverflowing(element: HTMLElement | null): boolean {
  if (!element) {
    return false;
  }
  const targets = element.querySelectorAll<HTMLElement>('[data-overflow-target]');
  if (targets.length > 0) {
    for (const target of targets) {
      if (
        target.scrollWidth > target.clientWidth + 1 ||
        target.scrollHeight > target.clientHeight + 1
      ) {
        return true;
      }
    }
    return false;
  }
  return (
    element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1
  );
}

type TooltipAnchorProps = ComponentProps<typeof TooltipAnchor>;

export interface OverflowTooltipProps extends Omit<TooltipAnchorProps, 'showOnHover'> {
  /**
   * Element to measure for truncation instead of the anchor itself (for example,
   * the truncated title span inside a card or row button).
   */
  targetRef?: RefObject<HTMLElement | null>;
  /**
   * For non-interactive labels (such as read-only tiles), becomes keyboard-focusable
   * only while the label is actually truncated so unclipped items add no extra tab stops.
   */
  focusableWhenOverflowing?: boolean;
}

export default function OverflowTooltip({
  description,
  targetRef,
  focusableWhenOverflowing = false,
  focusable,
  tabIndex,
  className,
  onFocusVisible,
  ...props
}: OverflowTooltipProps) {
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const [overflows, setOverflows] = useState(false);

  const checkOverflow = useCallback(
    (fallback?: HTMLElement | null) => {
      if (!description) {
        return false;
      }
      return isElementOverflowing(targetRef?.current ?? fallback ?? anchorRef.current);
    },
    [description, targetRef],
  );

  useLayoutEffect(() => {
    if (!focusableWhenOverflowing) {
      return;
    }
    const element = targetRef?.current ?? anchorRef.current;
    if (!element || !description) {
      setOverflows(false);
      return;
    }
    const update = () => {
      setOverflows(isElementOverflowing(element));
    };
    update();

    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) {
        update();
      }
    });

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        cancelled = true;
      };
    }

    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [description, focusableWhenOverflowing, targetRef]);

  const handleShowOnHover = useCallback(
    (event: MouseEvent<HTMLElement>) => checkOverflow(event.currentTarget),
    [checkOverflow],
  );

  const handleFocusVisible = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      onFocusVisible?.(event);
      if (event.defaultPrevented) {
        return;
      }
      if (event.target !== event.currentTarget || !checkOverflow(event.currentTarget)) {
        event.preventDefault();
      }
    },
    [checkOverflow, onFocusVisible],
  );

  const resolvedFocusable = focusableWhenOverflowing ? overflows : focusable;
  let resolvedTabIndex = tabIndex;
  if (focusableWhenOverflowing) {
    resolvedTabIndex = overflows ? 0 : undefined;
  }

  return (
    <TooltipAnchor
      {...props}
      ref={anchorRef}
      description={description}
      focusable={resolvedFocusable}
      tabIndex={resolvedTabIndex}
      showOnHover={handleShowOnHover}
      onFocusVisible={handleFocusVisible}
      className={cn(focusableWhenOverflowing && 'cursor-default', className)}
    />
  );
}
