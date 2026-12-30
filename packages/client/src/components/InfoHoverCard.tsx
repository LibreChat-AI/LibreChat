import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { CircleHelpIcon, InfoIcon } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import type { JSX } from 'react/jsx-runtime';
import { HoverCard, HoverCardTrigger, HoverCardPortal, HoverCardContent } from './HoverCard';
/* Relative: client/tsconfig.json also compiles this file, where `~` is the app's own src. */
import { resolveSide } from '../utils/direction';
import { disabledInkClasses } from '../utils/theme';
import { ESide } from '~/common';
import { cn } from '~/utils';

type InfoHoverCardContentProps =
  | {
      /** Plain text hint. Also used as the trigger's accessible name unless `label` is given. */
      text: string;
      /** Rich hint content (e.g. multiple paragraphs). */
      content?: ReactNode;
      /** Accessible name for the trigger button; defaults to `text`. */
      label?: string;
    }
  | {
      text?: undefined;
      /** Rich hint content (e.g. multiple paragraphs). */
      content: ReactNode;
      /** Accessible name for the trigger button. */
      label: string;
    };

export type InfoHoverCardProps = InfoHoverCardContentProps &
  Pick<
    ComponentProps<typeof HoverCardContent>,
    'align' | 'collisionBoundary' | 'collisionPadding'
  > & {
    side?: ESide;
    /** Match the focus ring to a custom avatar or app tile. */
    shape?: 'circle' | 'tile';
    compact?: boolean;
    icon?: 'help' | 'info';
    disabled?: boolean;
    onOpenChange?: (open: boolean) => void;
    className?: string;
    contentClassName?: string;
    /** Custom trigger content replacing the stock icon (e.g. a status glyph);
     *  the hover text (or `label`) stays the trigger's accessible name either way. */
    children?: ReactNode;
  };

const InfoHoverCard = ({
  side,
  text,
  content,
  label,
  icon = 'info',
  shape,
  compact,
  disabled = false,
  onOpenChange,
  className,
  contentClassName,
  children,
  align,
  collisionBoundary,
  collisionPadding,
}: InfoHoverCardProps): JSX.Element => {
  const [isOpen, setIsOpen] = useState(false);
  const contentId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const dismissedWhileFocusedRef = useRef(false);
  const pointerDownRef = useRef<{ wasOpen: boolean; pointerType: string } | null>(null);
  const touchTapRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    wasOpen: boolean;
    handled: boolean;
  } | null>(null);
  const Icon = icon === 'info' ? InfoIcon : CircleHelpIcon;
  const open = !disabled && isOpen;
  const accessibleName = label ?? text;
  const hasSeparateDescription = content != null || (label != null && label !== text);

  const setOpenState = useCallback(
    (next: boolean) => {
      setIsOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || contentRef.current?.contains(target)) {
        return;
      }
      setOpenState(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      dismissedWhileFocusedRef.current = true;
      setOpenState(false);
    };
    document.addEventListener('pointerdown', handleOutsidePointerDown, true);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', handleOutsidePointerDown, true);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open, setOpenState]);

  return (
    <HoverCard
      openDelay={50}
      open={open}
      onOpenChange={(next) => {
        if (disabled) {
          return;
        }
        if (next && dismissedWhileFocusedRef.current) {
          return;
        }
        setOpenState(next);
      }}
    >
      <HoverCardTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          className={cn(
            'ring-offset-surface-primary focus-visible:ring-focus-control cursor-help focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-50',
            disabledInkClasses,
            /* The 24px hit area is offset by a negative block margin so the trigger's margin box is
             * one line tall: a row with a hint measures the same as one without. */
            children == null
              ? 'text-text-tertiary hover:bg-surface-hover hover:text-text-primary data-[state=open]:bg-surface-hover data-[state=open]:text-text-primary duration-theme-fast relative my-[calc((1lh_-_1.5rem)/2)] flex size-6 shrink-0 items-center justify-center rounded-md transition-colors motion-reduce:transition-none any-pointer-coarse:after:absolute any-pointer-coarse:after:-inset-1.5'
              : 'inline-flex items-center justify-center rounded-sm',
            shape === 'circle' && 'rounded-full',
            shape === 'tile' && 'rounded-lg',
            className,
          )}
          onPointerEnter={() => {
            dismissedWhileFocusedRef.current = false;
          }}
          onFocus={() => {
            dismissedWhileFocusedRef.current = false;
            if (!disabled) {
              setOpenState(true);
            }
          }}
          onBlur={(event) => {
            dismissedWhileFocusedRef.current = false;
            pointerDownRef.current = null;
            touchTapRef.current = null;
            if (!contentRef.current?.contains(event.relatedTarget as Node | null)) {
              setOpenState(false);
            }
          }}
          onPointerDown={(event) => {
            dismissedWhileFocusedRef.current = false;
            if (event.pointerType === 'touch' || event.pointerType === 'pen') {
              /* Radix HoverCardTrigger calls preventDefault() on touchstart, which suppresses
               * synthesized click events on real touch browsers; handle taps on pointerup. */
              touchTapRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                wasOpen: open,
                handled: false,
              };
              pointerDownRef.current = null;
              return;
            }
            touchTapRef.current = null;
            pointerDownRef.current = { wasOpen: open, pointerType: event.pointerType };
          }}
          onPointerUp={(event) => {
            const tap = touchTapRef.current;
            if (disabled || !tap || tap.pointerId !== event.pointerId) {
              return;
            }
            const moved = Math.hypot(event.clientX - tap.startX, event.clientY - tap.startY);
            if (moved < 10) {
              tap.handled = true;
              setOpenState(!tap.wasOpen);
            } else {
              touchTapRef.current = null;
            }
          }}
          onPointerCancel={() => {
            pointerDownRef.current = null;
            touchTapRef.current = null;
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              pointerDownRef.current = null;
              touchTapRef.current = null;
            }
          }}
          onClick={() => {
            if (disabled) {
              return;
            }
            dismissedWhileFocusedRef.current = false;
            if (touchTapRef.current?.handled) {
              touchTapRef.current = null;
              return;
            }
            touchTapRef.current = null;
            const down = pointerDownRef.current;
            pointerDownRef.current = null;
            setOpenState(down ? true : !open);
          }}
          aria-label={accessibleName}
          aria-describedby={open && hasSeparateDescription ? contentId : undefined}
        >
          {children ?? <Icon className="h-4 w-4" aria-hidden="true" />}
        </button>
      </HoverCardTrigger>
      <HoverCardPortal>
        <HoverCardContent
          ref={contentRef}
          id={contentId}
          side={side && resolveSide(side, triggerRef.current)}
          align={align}
          collisionBoundary={collisionBoundary}
          collisionPadding={collisionPadding}
          onPointerDownOutside={(event) => {
            if (triggerRef.current?.contains(event.target as Node)) {
              event.preventDefault();
            }
          }}
          onEscapeKeyDown={(event) => {
            event.stopPropagation();
          }}
          className={cn('z-[999] w-80', compact && 'w-fit px-3 py-2', contentClassName)}
        >
          <div
            className={cn(
              'text-text-secondary max-h-[80vh] space-y-2 overflow-y-auto leading-relaxed',
              compact ? 'text-xs' : 'text-sm',
            )}
          >
            {content ?? <p>{text}</p>}
          </div>
        </HoverCardContent>
      </HoverCardPortal>
    </HoverCard>
  );
};

export default InfoHoverCard;
