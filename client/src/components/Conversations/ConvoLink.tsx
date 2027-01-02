import React, { useCallback, useEffect, useRef, useState } from 'react';
import { TooltipAnchor } from '@librechat/client';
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
  isWorking?: boolean;
  /** The run is paused waiting for an answer, so the label carries "Needs you". */
  isWaiting?: boolean;
  /** The chat's own address, so the row can be opened in a new tab. */
  href: string;
  title: string | null;
  subtitle?: string;
  /** Short context shown on the title's line, after it, such as where the chat came from. */
  caption?: React.ReactNode;
  /** Lays the link out as the body of a workspace page row. */
  tile?: boolean;
  /** Lays the link out for the page layout's menu, on the lines of its other entries. */
  compact?: boolean;
  /** What lies over the row's end while it is hovered, so a long title travels clear of it. */
  coverRef?: React.RefObject<HTMLElement>;
  /** Reserves a compact leading gutter when conversation icons are hidden so
   *  unread/generating status overlays never shift titles sideways. */
  reserveStatusGutter?: boolean;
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
const TITLE_REVEAL_MS = 800;
const OVERFLOW_TOLERANCE_PX = 1;

/** Legacy engines expose only `addListener` on MediaQueryList. */
const observeMediaQuery = (query: MediaQueryList, onChange: () => void) => {
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }

  query.addListener(onChange);
  return () => query.removeListener(onChange);
};

/** How much of a title's own end the row's actions lie over. */
const coveredEnd = (
  viewport: HTMLElement,
  cover: HTMLElement | null | undefined,
  isRtl: boolean,
) => {
  if (!cover) {
    return 0;
  }
  const title = viewport.getBoundingClientRect();
  const over = cover.getBoundingClientRect();
  if (isRtl) {
    return over.left <= title.left ? Math.max(0, over.right - title.left) : 0;
  }
  return over.right >= title.right ? Math.max(0, title.right - over.left) : 0;
};

const ConvoLink: React.FC<ConvoLinkProps> = ({
  isActiveConvo,
  isPopoverActive,
  isHovered,
  isSharedBadgeVisible,
  isUnseen,
  isGenerating = false,
  isWorking = false,
  isWaiting = false,
  href,
  title,
  subtitle,
  caption,
  tile = false,
  compact = false,
  coverRef,
  reserveStatusGutter = false,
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
  const fadeRef = useRef<HTMLSpanElement>(null);
  const displayTitle = title?.trim() || localize('com_ui_untitled');

  const hasTitleOverflow = useCallback(() => {
    const viewport = titleRef.current;
    const text = textRef.current;
    if (!viewport || !text) {
      return false;
    }
    return (
      text.getBoundingClientRect().width - viewport.getBoundingClientRect().width >
      OVERFLOW_TOLERANCE_PX
    );
  }, []);

  useEffect(() => {
    const viewport = titleRef.current;
    const text = textRef.current;
    if (!viewport || !text) {
      return;
    }

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let textAnimation: Animation | undefined;
    let fadeAnimation: Animation | undefined;

    const start = () => {
      textAnimation?.cancel();
      fadeAnimation?.cancel();
      textAnimation = undefined;
      fadeAnimation = undefined;
      const overflow = text.getBoundingClientRect().width - viewport.getBoundingClientRect().width;
      const overflows = overflow > OVERFLOW_TOLERANCE_PX;
      setIsOverflowing(overflows);
      if (
        !isHovered ||
        subtitle ||
        isSmallScreen ||
        reducedMotion.matches ||
        !overflows ||
        typeof text.animate !== 'function'
      ) {
        return;
      }

      const isRtl = getComputedStyle(viewport).direction === 'rtl';
      const direction = isRtl ? 1 : -1;
      const travel = overflow + coveredEnd(viewport, coverRef?.current, isRtl);
      const travelDuration = (travel / TITLE_SPEED_PX_PER_SECOND) * 1000;
      const duration = travelDuration + TITLE_HOLD_MS;
      const end = `translateX(${direction * travel}px)`;
      const timing: KeyframeAnimationOptions = {
        duration,
        delay: TITLE_START_DELAY_MS,
        iterations: Infinity,
        easing: 'linear',
      };

      textAnimation = text.animate(
        [
          { transform: 'translateX(0)' },
          { transform: end, offset: travelDuration / duration },
          { transform: end },
        ],
        timing,
      );

      /** Retreat the trailing edge fade on the compositor in lockstep with the
       *  text travel so the last characters read clearly without any rAF loop,
       *  DOM attribute writes, or CSS mask-size repaints. */
      const fade = fadeRef.current;
      if (fade && typeof fade.animate === 'function') {
        const travelEnd = travelDuration / duration;
        const revealStart = Math.max(0, (travelDuration - TITLE_REVEAL_MS) / duration);
        const fadeKeyframes: Keyframe[] =
          revealStart > 0.001
            ? [
                { opacity: 1, offset: 0 },
                { opacity: 1, offset: revealStart },
                { opacity: 0, offset: travelEnd },
                { opacity: 0, offset: 0.999 },
                { opacity: 1, offset: 1 },
              ]
            : [
                { opacity: 1, offset: 0 },
                { opacity: 0, offset: travelEnd },
                { opacity: 0, offset: 0.999 },
                { opacity: 1, offset: 1 },
              ];
        fadeAnimation = fade.animate(fadeKeyframes, timing);
      }
    };

    const observer = new ResizeObserver(start);
    observer.observe(viewport);
    observer.observe(text);
    const unobserveMediaQuery = observeMediaQuery(reducedMotion, start);
    start();

    return () => {
      observer.disconnect();
      unobserveMediaQuery();
      textAnimation?.cancel();
      fadeAnimation?.cancel();
    };
  }, [isHovered, isSmallScreen, displayTitle, subtitle, coverRef]);

  const isSelected = isActiveConvo || isPopoverActive;
  let fadeSurfaceClass = isSelected
    ? 'from-surface-nav-selected'
    : 'from-surface-sidebar group-hover:from-surface-nav-hover';
  if (tile) {
    fadeSurfaceClass = isSelected
      ? 'from-surface-hover'
      : 'from-surface-primary-alt group-hover:from-surface-hover';
  }

  let spacingClass = tile ? 'gap-3 px-3' : 'gap-2 px-2';
  if (reserveStatusGutter) {
    spacingClass = tile ? 'gap-3 ps-3.5 pe-3' : 'gap-2 ps-3.5 pe-2';
  }
  if (compact) {
    spacingClass = reserveStatusGutter ? 'ps-10 pe-2' : 'gap-3 px-2';
  }

  return (
    <TooltipAnchor
      description={displayTitle}
      side="top"
      showOnHover={hasTitleOverflow}
      onFocusVisible={(event) => {
        if (!hasTitleOverflow()) {
          event.preventDefault();
        }
      }}
      render={
        <a
          href={href}
          /* The row is the drag source; a link would otherwise start its own drag. */
          draggable={false}
          data-conversation-link=""
          className={cn(
            /* The row draws the focus ring, around its marks and actions as well. */
            'relative flex w-full min-w-0 grow cursor-pointer self-stretch overflow-hidden text-start outline-hidden focus-visible:outline-hidden',
            'items-center rounded-lg',
            /* A project's chats are list items, where `li a` styles a link as inline text. */
            'text-text-primary font-normal no-underline',
            spacingClass,
            !tile && (isActiveConvo || isPopoverActive) ? 'bg-surface-nav-selected' : '',
          )}
          /* A click is left to the row, which navigates in place, with shift held too: over the
             sidebar that key reveals the quick actions. A ctrl or cmd click is the browser's: it
             opens a tab, and the row must not act on it as well. */
          onClick={(event) => {
            if (event.ctrlKey || event.metaKey) {
              event.stopPropagation();
              return;
            }
            event.preventDefault();
          }}
          aria-current={isActiveConvo ? 'page' : undefined}
          aria-keyshortcuts={keyShortcuts}
          aria-describedby={describedBy}
          aria-label={
            (isSharedBadgeVisible
              ? localize('com_ui_conversation_label_shared', {
                  title: displayTitle,
                })
              : localize('com_ui_conversation_label', {
                  title: displayTitle,
                })) +
            (isWaiting ? `, ${localize('com_ui_work_needs_you')}` : '') +
            (isGenerating && !isWaiting ? `, ${localize('com_ui_generating')}` : '') +
            (isWorking && !isGenerating && !isWaiting
              ? `, ${localize('com_ui_running_chats')}`
              : '') +
            (isUnseen && !isGenerating && !isWaiting ? `, ${localize('com_ui_unread')}` : '')
          }
        >
          {children}
          <span className={cn('min-w-0 flex-1', caption != null && 'flex items-center gap-2')}>
            <span
              ref={titleRef}
              /* A title is cut at its own end, whatever the app's direction, and starts on the
                 list's line all the same. */
              dir="auto"
              className={cn(
                (isWaiting || (isUnseen && !isGenerating)) && 'font-semibold',
                tile && 'text-sm',
                'relative block min-w-0 overflow-hidden text-left whitespace-nowrap [[dir=rtl]_&]:text-right',
                caption == null && 'flex-1',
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
              <span
                ref={fadeRef}
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute inset-y-0 inset-e-0 w-6 bg-gradient-to-l to-transparent [&:dir(ltr)]:bg-gradient-to-l [&:dir(rtl)]:bg-gradient-to-r',
                  fadeSurfaceClass,
                  !isOverflowing && 'hidden',
                )}
              />
            </span>
            {caption}
            {subtitle && (
              <span className="text-text-secondary mt-1 block truncate text-xs font-normal">
                {subtitle}
              </span>
            )}
          </span>
        </a>
      }
    />
  );
};

export default ConvoLink;
