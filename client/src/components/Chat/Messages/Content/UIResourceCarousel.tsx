import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button, useMediaQuery } from '@librechat/client';
import { NAV_CLEARANCE } from '@librechat/chat/components';
import type { UIResource } from 'librechat-data-provider';
import UIResourceRenderer, { isSupportedUIResource } from '~/components/MCPUIResource/Renderer';
import { useMessagePartsHost } from '~/Providers/MessagePartsHostContext';
import { useMCPAppsPolicy } from '~/Providers/MCPAppsPolicyContext';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface UIResourceCarouselProps {
  uiResources: UIResource[];
}

type RtlScrollType = 'negative' | 'reverse' | 'default';

const CARD_HEIGHT = 360;
const CARD_WIDTH = 230;
const SCROLL_LEFT_TOLERANCE = 1;
const SCROLL_RIGHT_TOLERANCE = 10;

const EDGE_FADE_BASE_CLASS =
  'from-surface-primary pointer-events-none absolute top-0 z-10 h-full w-12 to-transparent transition-opacity duration-theme-fast ease-out motion-reduce:transition-none sm:w-24';

const NAV_BUTTON_BASE_CLASS = 'absolute top-1/2 z-20 -translate-y-1/2';

let cachedRtlScrollType: RtlScrollType | null = null;

/**
 * Detects how the current browser encodes `scrollLeft` in RTL containers:
 * - `negative` (modern spec: 0 at right start, `-maxScroll` at left end)
 * - `reverse` (legacy Edge/IE: 0 at right start, `+maxScroll` at left end)
 * - `default` (legacy WebKit: `+maxScroll` at right start, 0 at left end)
 */
export function detectRtlScrollType(): RtlScrollType {
  if (cachedRtlScrollType != null) {
    return cachedRtlScrollType;
  }
  if (typeof document === 'undefined' || !document.body) {
    return 'negative';
  }
  const probe = document.createElement('div');
  probe.dir = 'rtl';
  probe.style.cssText =
    'width:4px;height:1px;overflow:scroll;position:fixed;top:-9999px;visibility:hidden;';
  const content = document.createElement('div');
  content.style.cssText = 'width:8px;height:1px;';
  probe.appendChild(content);
  document.body.appendChild(probe);

  let type: RtlScrollType = 'negative';
  try {
    if (probe.scrollWidth > probe.clientWidth) {
      if (probe.scrollLeft > 0) {
        type = 'default';
      } else {
        probe.scrollLeft = 1;
        type = probe.scrollLeft === 0 ? 'negative' : 'reverse';
      }
      cachedRtlScrollType = type;
    }
  } catch {
    type = 'negative';
  } finally {
    probe.remove();
  }
  return type;
}

/** Normalizes horizontal scroll position to physical distance from the left edge (`[0, maxScroll]`). */
function getDistanceFromLeft(
  container: HTMLElement,
  maxScroll: number,
  isRtl: boolean,
  rtlType: RtlScrollType,
): number {
  const { scrollLeft } = container;
  let raw: number;
  if (!isRtl) {
    raw = scrollLeft;
  } else if (scrollLeft < 0) {
    raw = maxScroll + scrollLeft;
  } else if (rtlType === 'reverse') {
    raw = maxScroll - scrollLeft;
  } else if (rtlType === 'default' || scrollLeft > SCROLL_LEFT_TOLERANCE) {
    raw = scrollLeft;
  } else {
    raw = maxScroll + scrollLeft;
  }
  return Math.max(0, Math.min(maxScroll, raw));
}

const UIResourceCarousel: React.FC<UIResourceCarouselProps> = React.memo(({ uiResources }) => {
  const localize = useLocalize();
  const { legacyHtmlEnabled } = useMCPAppsPolicy();
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const [showLeftArrow, setShowLeftArrow] = useState(false);
  const [showRightArrow, setShowRightArrow] = useState(true);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const leftButtonRef = useRef<HTMLButtonElement>(null);
  const rightButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<'left' | 'right' | null>(null);
  const ask = useMessagePartsHost().useMessagesAsk();
  const supportedUIResources = useMemo(
    () => uiResources.filter(isSupportedUIResource),
    [uiResources],
  );

  const handleScroll = useCallback(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    const { scrollWidth, clientWidth } = container;
    const maxScroll = Math.max(0, scrollWidth - clientWidth);
    const isRtl = getComputedStyle(container).direction === 'rtl';
    const rtlType = isRtl ? detectRtlScrollType() : 'negative';
    const fromLeft = getDistanceFromLeft(container, maxScroll, isRtl, rtlType);

    const hasOverflow = maxScroll > SCROLL_LEFT_TOLERANCE;
    const nextShowLeft = hasOverflow && fromLeft > SCROLL_LEFT_TOLERANCE;
    const nextShowRight = hasOverflow && fromLeft < maxScroll - SCROLL_RIGHT_TOLERANCE;

    if (!nextShowLeft && document.activeElement === leftButtonRef.current) {
      pendingFocusRef.current = 'right';
    } else if (!nextShowRight && document.activeElement === rightButtonRef.current) {
      pendingFocusRef.current = 'left';
    }

    setShowLeftArrow(nextShowLeft);
    setShowRightArrow(nextShowRight);
  }, []);

  useEffect(() => {
    const target = pendingFocusRef.current;
    if (target == null) {
      return;
    }
    pendingFocusRef.current = null;
    const button = target === 'left' ? leftButtonRef.current : rightButtonRef.current;
    if (button) {
      button.focus({ preventScroll: true });
      return;
    }
    const fallback = target === 'left' ? rightButtonRef.current : leftButtonRef.current;
    if (fallback) {
      fallback.focus({ preventScroll: true });
      return;
    }
    scrollContainerRef.current?.focus({ preventScroll: true });
  }, [showLeftArrow, showRightArrow]);

  const scroll = useCallback(
    (direction: 'left' | 'right') => {
      const container = scrollContainerRef.current;
      if (!container) {
        return;
      }

      const viewportWidth = container.clientWidth;
      const scrollAmount = Math.floor(viewportWidth * 0.9);
      const currentScroll = container.scrollLeft;
      const isRtl = getComputedStyle(container).direction === 'rtl';
      const isReverseRtl = isRtl && detectRtlScrollType() === 'reverse';
      const delta = direction === 'left' ? -scrollAmount : scrollAmount;
      const newScroll = isReverseRtl ? currentScroll - delta : currentScroll + delta;

      container.scrollTo({
        left: newScroll,
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
      });
    },
    [prefersReducedMotion],
  );

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) {
      return;
    }

    container.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(handleScroll);
      observer.observe(container);
    } else {
      window.addEventListener('resize', handleScroll);
    }

    return () => {
      container.removeEventListener('scroll', handleScroll);
      if (observer) {
        observer.disconnect();
      } else {
        window.removeEventListener('resize', handleScroll);
      }
    };
  }, [handleScroll, legacyHtmlEnabled, supportedUIResources.length]);

  if (!legacyHtmlEnabled || supportedUIResources.length === 0) {
    return null;
  }

  if (supportedUIResources.length === 1) {
    return (
      <UIResourceRenderer
        resource={supportedUIResources[0]}
        onSubmit={ask}
        htmlProps={{
          autoResizeIframe: { width: true, height: true },
        }}
      />
    );
  }

  const isScrollable = showLeftArrow || showRightArrow;

  return (
    <div className={cn('group/carousel relative mb-4 pt-3', NAV_CLEARANCE.edge)}>
      <div
        aria-hidden="true"
        className={cn(
          EDGE_FADE_BASE_CLASS,
          'left-0 bg-gradient-to-r',
          showLeftArrow ? 'opacity-100' : 'opacity-0',
        )}
      />

      <div
        aria-hidden="true"
        className={cn(
          EDGE_FADE_BASE_CLASS,
          'right-0 bg-gradient-to-l',
          showRightArrow ? 'opacity-100' : 'opacity-0',
        )}
      />

      {showLeftArrow && (
        <Button
          ref={leftButtonRef}
          type="button"
          variant="carousel-nav"
          onClick={() => scroll('left')}
          className={cn(NAV_BUTTON_BASE_CLASS, 'left-2')}
          aria-label={localize('com_ui_scroll_left')}
        >
          <ChevronLeft className="h-5 w-5" />
        </Button>
      )}

      <div
        ref={scrollContainerRef}
        tabIndex={isScrollable ? 0 : undefined}
        className="hide-scrollbar focus-visible:ring-text-primary flex gap-4 overflow-x-auto rounded-lg focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden motion-safe:scroll-smooth"
      >
        {supportedUIResources.map((uiResource, index) => (
          <div
            key={`${uiResource.resourceId ?? uiResource.uri ?? 'resource'}-${index}`}
            className="shrink-0"
            style={{
              width: `${CARD_WIDTH}px`,
              minHeight: `${CARD_HEIGHT}px`,
            }}
          >
            <div className="flex h-full flex-col">
              <UIResourceRenderer
                resource={uiResource}
                onSubmit={ask}
                htmlProps={{
                  autoResizeIframe: { width: true, height: true },
                }}
              />
            </div>
          </div>
        ))}
      </div>

      {showRightArrow && (
        <Button
          ref={rightButtonRef}
          type="button"
          variant="carousel-nav"
          onClick={() => scroll('right')}
          className={cn(NAV_BUTTON_BASE_CLASS, 'right-2')}
          aria-label={localize('com_ui_scroll_right')}
        >
          <ChevronRight className="h-5 w-5" />
        </Button>
      )}
    </div>
  );
});

export default UIResourceCarousel;
