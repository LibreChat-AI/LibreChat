import React, { useEffect, useRef, useState } from 'react';
import type { TOptions } from 'i18next';
import type { TranslationKeys } from '~/hooks/useLocalize';
import { cn } from '~/utils';

interface ConvoLinkProps {
  isActiveConvo: boolean;
  isPopoverActive: boolean;
  isHovered: boolean;
  isSharedBadgeVisible: boolean;
  isUnseen: boolean;
  /** The avatar's ring is decorative, so the label carries the running state. */
  isGenerating?: boolean;
  title: string | null;
  subtitle?: string;
  /** A line under the subtitle, such as the date, on a page tile. */
  meta?: React.ReactNode;
  /** Lays the link out as the body of a workspace page tile. */
  tile?: boolean;
  onRename: () => void;
  isSmallScreen: boolean;
  localize: (key: TranslationKeys, options?: TOptions) => string;
  /** Shortcuts the row responds to, declared on the element that takes focus so
   *  assistive tech announces them when the user arrives here. */
  keyShortcuts?: string;
  /** Id of text that adds context the title does not carry, such as the chat's project. */
  describedBy?: string;
  children: React.ReactNode;
}

const TITLE_SPEED_PX_PER_SECOND = 30;
const TITLE_START_DELAY_MS = 600;
const TITLE_HOLD_MS = 2000;

/** Legacy engines expose only `addListener` on MediaQueryList. */
const observeMediaQuery = (query: MediaQueryList, onChange: () => void) => {
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }

  query.addListener(onChange);
  return () => query.removeListener(onChange);
};

const ConvoLink: React.FC<ConvoLinkProps> = ({
  isActiveConvo,
  isPopoverActive,
  isHovered,
  isSharedBadgeVisible,
  isUnseen,
  isGenerating = false,
  title,
  subtitle,
  meta,
  tile = false,
  onRename,
  isSmallScreen,
  localize,
  keyShortcuts,
  describedBy,
  children,
}) => {
  const [isOverflowing, setIsOverflowing] = useState(false);
  const titleRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const displayTitle = title || localize('com_ui_untitled');

  useEffect(() => {
    const viewport = titleRef.current;
    const text = textRef.current;
    if (!viewport || !text) {
      return;
    }

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let animation: Animation | undefined;
    let frame = 0;

    const start = () => {
      animation?.cancel();
      cancelAnimationFrame(frame);
      delete viewport.dataset.titleRevealed;
      const overflow = text.getBoundingClientRect().width - viewport.getBoundingClientRect().width;
      setIsOverflowing(overflow > 0);
      if (!isHovered || subtitle || isSmallScreen || reducedMotion.matches || overflow <= 0) {
        return;
      }

      const style = getComputedStyle(viewport);
      const direction = style.direction === 'rtl' ? 1 : -1;
      const revealDuration = parseFloat(style.getPropertyValue('--convo-title-reveal-duration'));
      const travelDuration = (overflow / TITLE_SPEED_PX_PER_SECOND) * 1000;
      const duration = travelDuration + TITLE_HOLD_MS;
      const end = `translateX(${direction * overflow}px)`;

      animation = text.animate(
        [
          { transform: 'translateX(0)' },
          { transform: end, offset: travelDuration / duration },
          { transform: end },
        ],
        {
          duration,
          delay: TITLE_START_DELAY_MS,
          iterations: Infinity,
          easing: 'linear',
        },
      );

      /** The fade retreats as the ending arrives, so the last characters read
       * clearly without the text overscrolling past the available width. CSS owns
       * the mask because Web Animations cannot carry the `-webkit-` fallback that
       * older WebKit needs. */
      const revealFrom = Math.max(0, travelDuration - revealDuration);
      const tick = () => {
        const currentTime = typeof animation?.currentTime === 'number' ? animation.currentTime : 0;
        const elapsed = currentTime - TITLE_START_DELAY_MS;
        viewport.dataset.titleRevealed = String(elapsed > 0 && elapsed % duration >= revealFrom);
        frame = requestAnimationFrame(tick);
      };

      tick();
    };

    const observer = new ResizeObserver(start);
    observer.observe(viewport);
    observer.observe(text);
    const unobserveMediaQuery = observeMediaQuery(reducedMotion, start);
    start();

    return () => {
      observer.disconnect();
      unobserveMediaQuery();
      animation?.cancel();
      cancelAnimationFrame(frame);
      delete viewport.dataset.titleRevealed;
    };
  }, [isHovered, isSmallScreen, displayTitle, subtitle]);

  return (
    <button
      type="button"
      data-conversation-link=""
      className={cn(
        'focus-visible:ring-text-primary flex w-full min-w-0 grow cursor-pointer self-stretch overflow-hidden text-start outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
        tile ? 'items-start gap-3 rounded-2xl px-3.5 py-3' : 'items-center gap-2 rounded-lg px-2',
        !tile && (isActiveConvo || isPopoverActive) ? 'bg-surface-nav-selected' : '',
      )}
      aria-current={isActiveConvo ? 'page' : undefined}
      aria-keyshortcuts={keyShortcuts}
      aria-describedby={describedBy}
      aria-label={
        (isSharedBadgeVisible
          ? localize('com_ui_conversation_label_shared', {
              title: title || localize('com_ui_untitled'),
            })
          : localize('com_ui_conversation_label', {
              title: title || localize('com_ui_untitled'),
            })) +
        (isGenerating ? `, ${localize('com_ui_generating')}` : '') +
        (isUnseen && !isGenerating ? `, ${localize('com_ui_unread')}` : '')
      }
    >
      {children}
      <span className="min-w-0 flex-1">
        <span
          ref={titleRef}
          className={cn(
            isUnseen && !isGenerating && 'font-semibold',
            tile && 'text-sm font-medium',
            'block min-w-0 flex-1 overflow-hidden [mask-size:100%_100%] [mask-position:left] [mask-repeat:no-repeat] [text-align:start] whitespace-nowrap [transition-property:mask-size] duration-0 ease-linear [--convo-title-fade-width:24px] [--convo-title-reveal-duration:800ms] [&:dir(rtl)]:[mask-position:right]',
            isOverflowing &&
              '[mask-image:linear-gradient(to_right,currentColor_calc(100%_-_var(--convo-title-fade-width)),transparent)] [&:dir(rtl)]:[mask-image:linear-gradient(to_left,currentColor_calc(100%_-_var(--convo-title-fade-width)),transparent)]',
            'data-[title-revealed=true]:[mask-size:calc(100%_+_var(--convo-title-fade-width))_100%] data-[title-revealed=true]:duration-(--convo-title-reveal-duration)',
          )}
          onDoubleClick={(e) => {
            if (isSmallScreen) {
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            onRename();
          }}
        >
          <span ref={textRef} className="inline-block">
            {displayTitle}
          </span>
        </span>
        {subtitle && (
          <span className="text-text-secondary mt-1 block truncate text-xs font-normal">
            {subtitle}
          </span>
        )}
        {meta != null && (
          <span className="text-text-tertiary mt-1 block text-xs font-normal">{meta}</span>
        )}
      </span>
    </button>
  );
};

export default ConvoLink;
