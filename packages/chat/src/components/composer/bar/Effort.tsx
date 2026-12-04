import { memo, useRef, useMemo, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { CircleHelp } from 'lucide-react';
import { Constants, reasoningOverrideSchema } from 'librechat-data-provider';
import {
  Button,
  HoverCard,
  IconButton,
  HoverCardTrigger,
  HoverCardContent,
  HoverCardPortal,
  useLocalize,
  cn,
} from '@librechat/client';
import type { SettingDefinition, TConversation, TReasoningOverride } from 'librechat-data-provider';
import type { CSSProperties, NamedExoticComponent } from 'react';
import useReducedMotion from '../../../react/motion';

/** Values represented outside the graded track. Their provider mapping names
 *  the separate mode, which can be Auto, Off, or another provider label, while
 *  the slider itself only expresses "how much".
 *
 *  `none` is deliberately NOT here: it is a real setting meaning "do not reason
 *  at all", and swallowing it hid the track's own first stop. */
/** Translates a key. Declared as a method so a host's localize, typed with its own narrower key
 *  union, still fits: the keys passed here come from setting definitions, not from that union. */
type Localize = {
  translate(phraseKey: string, options?: Record<string, string | number>): string;
}['translate'];

const UNGRADED_VALUES = new Set(['unset', 'auto', '']);

const TRACK_H = 24;
/** The thumb overhangs the rail slightly at rest and grows while held, so the
 *  row is sized to the largest it can get and the rail is banded inside it. */
const THUMB = 28;
const THUMB_ACTIVE = 32;
/** How far, in px, the held thumb can lean toward the pointer before the
 *  gesture commits to the next stop. The lean approaches this and never
 *  reaches it, so pulling harder only ever tightens. */
const MAX_LEAN = 10;
/** How quickly the lean stiffens; the constant iOS uses for rubber banding. */
const LEAN_STIFFNESS = 0.55;
/** Stretch along the pull and the matching squash across it, at full lean. */
const LEAN_STRETCH = 0.16;
const LEAN_SQUASH = 0.08;

/** Cached geometry for an active drag, captured once on pointerdown so moves never force layout. */
type TrackBounds = {
  left: number;
  width: number;
  scale: number;
};
/** Which way each arrow key moves along the track. */
const ARROW_STEP: Record<string, number | undefined> = {
  ArrowLeft: -1,
  ArrowUp: -1,
  ArrowRight: 1,
  ArrowDown: 1,
};

/**
 * `enumMappings` maps a raw value to a translation KEY, not to display text:
 * rendering it directly is what leaks `com_ui_medium` into the UI. Shared with
 * the trigger button, which is the only place the level is named.
 */
/**
 * Where a value sits on the effort scale, for telling whether a change went up
 * or down. The separate mode ranks below every level.
 */
export function effortRank(setting: SettingDefinition, value: string | undefined): number {
  if (value == null || UNGRADED_VALUES.has(value)) {
    return -1;
  }
  return (setting.options ?? [])
    .map(String)
    .filter((option) => !UNGRADED_VALUES.has(option))
    .indexOf(value);
}

/** Rubber-band resistance: tracks the pointer closely at first and stiffens
 *  toward `MAX_LEAN`, the curve iOS uses at the end of a scroll view. */
export function leanFor(distance: number): number {
  const magnitude = MAX_LEAN * (1 - 1 / ((Math.abs(distance) * LEAN_STIFFNESS) / MAX_LEAN + 1));
  return Math.sign(distance) * magnitude;
}

export function resolveEffortLabel(
  setting: SettingDefinition,
  value: string,
  localize: Localize,
): string {
  const mapped = setting.enumMappings?.[value];
  if (mapped != null) {
    const key = String(mapped);
    const translated = localize(key);
    if (translated !== '' && translated !== key) {
      return translated;
    }
  }
  if (UNGRADED_VALUES.has(value)) {
    return localize('com_ui_auto');
  }
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export interface EffortProps {
  setting: SettingDefinition;
  conversation: TConversation | null;
  value?: TReasoningOverride;
  onChange: (value: TReasoningOverride) => void;
}

/**
 * Reasoning effort as a filled track running from faster to smarter.
 *
 * The stops are named choices, not a continuum, so the interactive layer is a
 * radiogroup of segment hit-targets, giving correct arrow-key and screen-reader
 * behaviour for free, with pointer drag layered on top so the thumb can also
 * be swept the way a touch control behaves.
 *
 * The level is deliberately not named in here: the button that opens this owns
 * that, so the value never appears in two places at once.
 */
function Effort({ setting, conversation, value, onChange }: EffortProps): React.JSX.Element | null {
  const localize = useLocalize();
  const trackRef = useRef<HTMLDivElement>(null);
  const fillLeafRef = useRef<HTMLSpanElement>(null);
  const thumbLeafRef = useRef<HTMLSpanElement>(null);
  /** Refs drive the gesture (pointermove fires before a state flush would land);
   *  the state only feeds styling. */
  const draggingRef = useRef(false);
  const activePointerIdRef = useRef<number | null>(null);
  const trackBoundsRef = useRef<TrackBounds | null>(null);
  const pendingClientXRef = useRef<number | null>(null);
  const lastCommittedIndexRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  /** One per stop, so an arrow key can move focus along with the selection. */
  const stopRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [dragging, setDragging] = useState(false);
  const [trackWidth, setTrackWidth] = useState(0);
  const reducedMotion = useReducedMotion();

  const { levels, ungradedValue } = useMemo(() => {
    const options = (setting.options ?? []).map(String);
    return {
      levels: options.filter((option) => !UNGRADED_VALUES.has(option)),
      ungradedValue: options.find((option) => UNGRADED_VALUES.has(option)),
    };
  }, [setting.options]);

  /* Same resolution as the trigger: an untouched conversation falls back to
     the setting's possibly admin-overridden default, not to the separate mode. */
  const raw =
    value?.key === setting.key
      ? value.value
      : (conversation?.[setting.key as keyof TConversation] ?? setting.default);
  const current = raw == null ? undefined : String(raw);
  const isUngraded = current == null || UNGRADED_VALUES.has(current);
  const activeIndex = isUngraded ? -1 : levels.indexOf(current);

  /* The graded level the separate mode was turned on from. Two jobs: that mode
     has no position on the rail, so the fill and thumb hold this one while they
     fade (without it the thumb unmounted instantly and left the fill briefly
     naked, which flashed green), and switching the separate mode off returns here
     instead of dumping the user on the lowest level.

     Held as a value rather than an index, and scoped to the conversation it was
     seen in: the option list differs per model, so an index carried across a
     model switch would point at a different level or none at all. Anything that
     no longer resolves falls back to the first level. */
  const conversationKey = conversation?.conversationId ?? '';
  const settingKey = `${setting.key}\u0000${conversation?.endpoint ?? ''}\u0000${conversation?.model ?? ''}\u0000${conversation?.spec ?? ''}`;
  const [remembered, setRemembered] = useState<{
    conversationKey: string;
    settingKey: string;
    value: string;
  } | null>(null);
  if (
    activeIndex >= 0 &&
    current != null &&
    (remembered?.value !== current ||
      remembered.conversationKey !== conversationKey ||
      remembered.settingKey !== settingKey)
  ) {
    setRemembered({ conversationKey, settingKey, value: current });
  } else if (
    remembered != null &&
    remembered.settingKey === settingKey &&
    remembered.conversationKey !== conversationKey &&
    (remembered.conversationKey === '' || remembered.conversationKey === Constants.NEW_CONVO)
  ) {
    /* A new chat carries a placeholder id until its first message lands. The
       level chosen before sending is still the same user in the same thread, so
       it follows the conversation into its real id rather than being dropped. */
    setRemembered({ conversationKey, settingKey, value: remembered.value });
  }
  const rememberedIndex =
    remembered != null &&
    remembered.conversationKey === conversationKey &&
    remembered.settingKey === settingKey
      ? levels.indexOf(remembered.value)
      : -1;
  const restoreIndex = rememberedIndex >= 0 ? rememberedIndex : 0;
  const shownIndex = activeIndex >= 0 ? activeIndex : restoreIndex;
  /* Where the popover's own autofocus lands on open. In the separate mode no
     level is checked, so it starts on the pressed toggle that names that mode
     rather than on an unchecked, unlabelled stop. */
  const initialFocus = useRef({ index: shownIndex, ungraded: isUngraded && ungradedValue != null });

  const select = useCallback(
    (nextValue: string) => {
      const parsed = reasoningOverrideSchema.safeParse({ key: setting.key, value: nextValue });
      if (parsed.success) {
        onChange(parsed.data);
      }
    },
    [onChange, setting.key],
  );
  const label = useCallback(
    (value: string) => resolveEffortLabel(setting, value, localize),
    [setting, localize],
  );
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) {
      return;
    }
    const updateWidth = (next: number) => {
      if (next > 0) {
        setTrackWidth((prev) => (prev === next ? prev : next));
      }
    };
    updateWidth(track.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? track.clientWidth;
      updateWidth(width);
    });
    observer.observe(track);
    return () => observer.disconnect();
  }, [levels.length]);

  const computePointer = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || levels.length === 0) {
        return null;
      }
      let bounds = trackBoundsRef.current;
      if (!bounds) {
        const rect = track.getBoundingClientRect();
        const layoutWidth = track.clientWidth;
        bounds = {
          left: rect.left,
          width: rect.width,
          scale: layoutWidth > 0 && rect.width > 0 ? rect.width / layoutWidth : 1,
        };
      }
      const scaledThumb = THUMB * bounds.scale;
      const usable = bounds.width - scaledThumb;
      if (usable <= 0) {
        return null;
      }
      const ratio = (clientX - bounds.left - scaledThumb / 2) / usable;
      const index = Math.round(Math.min(1, Math.max(0, ratio)) * (levels.length - 1));
      const stopClientX =
        bounds.left +
        scaledThumb / 2 +
        (levels.length === 1 ? 1 : index / (levels.length - 1)) * usable;
      const distance = (clientX - stopClientX) / (bounds.scale || 1);
      const lean = leanFor(distance);
      const strength = Math.abs(lean) / MAX_LEAN;
      return {
        index,
        lean,
        stretch: 1 + LEAN_STRETCH * strength,
        squash: 1 - LEAN_SQUASH * strength,
      };
    },
    [levels.length],
  );

  /**
   * Nearest stop to a pointer position, so a sweep snaps rather than drifts.
   *
   * Both leaf transform updates and stop commits are coalesced to one animation
   * frame: moves only store the latest `clientX` against cached pointerdown
   * bounds, avoiding per-event layout reads and inherited style recalculations.
   */
  const flushPointer = useCallback(
    (commitOnly: boolean) => {
      const clientX = pendingClientXRef.current;
      pendingClientXRef.current = null;
      if (clientX == null) {
        return;
      }
      const next = computePointer(clientX);
      if (!next) {
        return;
      }
      if (!commitOnly && !reducedMotion) {
        const leanPx = `${next.lean.toFixed(2)}px`;
        if (thumbLeafRef.current) {
          thumbLeafRef.current.style.transform = `translate3d(${leanPx}, 0, 0) scale(${next.stretch.toFixed(3)}, ${next.squash.toFixed(3)})`;
        }
        if (fillLeafRef.current) {
          fillLeafRef.current.style.transform = `translate3d(${leanPx}, 0, 0)`;
        }
      }
      if (levels[next.index] != null && next.index !== lastCommittedIndexRef.current) {
        lastCommittedIndexRef.current = next.index;
        select(levels[next.index]);
      }
    },
    [computePointer, levels, reducedMotion, select],
  );

  const schedulePointer = useCallback(
    (clientX: number) => {
      pendingClientXRef.current = clientX;
      if (frameRef.current != null) {
        return;
      }
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        flushPointer(false);
      });
    },
    [flushPointer],
  );

  const cancelPendingFrame = useCallback(() => {
    if (frameRef.current != null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
  }, []);

  /** Lets go of the lean; the thumb and fill settle back onto the active stop. */
  const settle = useCallback(() => {
    thumbLeafRef.current?.style.removeProperty('transform');
    fillLeafRef.current?.style.removeProperty('transform');
    trackBoundsRef.current = null;
    pendingClientXRef.current = null;
    lastCommittedIndexRef.current = null;
  }, []);

  useEffect(() => () => cancelPendingFrame(), [cancelPendingFrame]);

  if (levels.length === 0) {
    return null;
  }

  const ratioOf = (index: number) => (levels.length === 1 ? 1 : index / (levels.length - 1));
  const offset = (ratio: number, fromRight = false) => {
    const percent = (fromRight ? 1 - ratio : ratio) * 100;
    const pixels = THUMB * (fromRight ? ratio - 0.5 : 0.5 - ratio);
    const roundedPercent = Number(percent.toFixed(6));
    const roundedPixels = Number(Math.abs(pixels).toFixed(6));
    return `calc(${roundedPercent}% ${pixels < 0 ? '-' : '+'} ${roundedPixels}px)`;
  };
  const hitArea = (index: number): CSSProperties => {
    const previousBoundary = ratioOf(index - 0.5);
    const nextBoundary = ratioOf(index + 0.5);
    return {
      left: index === 0 ? 0 : offset(previousBoundary),
      right: index === levels.length - 1 ? 0 : offset(nextBoundary, true),
    };
  };
  /* Anchored on the resting thumb size so its edge is flush with the rail at
     either end; while held it grows a couple of pixels past, which reads as the
     thumb lifting rather than as a misaligned track. */
  const centerOf = (index: number) =>
    `calc(${THUMB / 2}px + ${ratioOf(index)} * (100% - ${THUMB}px))`;
  /* Ends at the thumb's centre via transform inside the rounded rail clip so
     the fill never animates layout width, and stays covered by the thumb even
     at max lean (MAX_LEAN < THUMB / 2). */
  const fillTransform = (index: number) => {
    const remainder = 1 - ratioOf(index);
    const percent = Number((-remainder * 100).toFixed(6));
    const pixels = Number((remainder * THUMB - THUMB / 2).toFixed(6));
    return `translate3d(calc(${percent}% ${pixels < 0 ? '-' : '+'} ${Math.abs(pixels)}px), 0, 0)`;
  };
  const thumbGlideStyle: CSSProperties =
    trackWidth > 0
      ? {
          width: THUMB_ACTIVE,
          height: THUMB_ACTIVE,
          transform: `translate3d(${(THUMB / 2 + ratioOf(shownIndex) * (trackWidth - THUMB) - THUMB_ACTIVE / 2).toFixed(3)}px, 0, 0)`,
        }
      : {
          width: THUMB_ACTIVE,
          height: THUMB_ACTIVE,
          left: centerOf(shownIndex),
          transform: 'translate3d(-50%, 0, 0)',
        };

  /* `descriptionCode` is what says whether this is a translation key or the
     literal text an admin wrote. Translating it either way sent literal text
     through i18next, which reads anything before a colon as a namespace and
     silently drops it. */
  let descriptionText: string | undefined;
  if (setting.description != null && setting.description !== '') {
    descriptionText =
      setting.descriptionCode === true ? localize(setting.description) : setting.description;
  }

  return (
    <div className="w-[268px] p-3">
      <div
        ref={trackRef}
        role="radiogroup"
        aria-label={localize('com_ui_composer_thinking')}
        /* The rail is built on physical left offsets and clientX math, so the
           axis is explicitly LTR; the hint row below carries the same dir so
           "Faster" stays over the low end in RTL locales too. */
        dir="ltr"
        style={{ height: THUMB_ACTIVE }}
        onPointerDown={(e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) {
            return;
          }
          if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
            return;
          }
          cancelPendingFrame();
          activePointerIdRef.current = e.pointerId;
          /* Capture keeps the sweep alive past the track's edges. It throws for
             pointers the element never saw, which must not abort the gesture. */
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* no capture available: the drag still tracks via pointermove */
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const layoutWidth = e.currentTarget.clientWidth;
          trackBoundsRef.current = {
            left: rect.left,
            width: rect.width,
            scale: layoutWidth > 0 && rect.width > 0 ? rect.width / layoutWidth : 1,
          };
          if (layoutWidth > 0 && trackWidth !== layoutWidth) {
            setTrackWidth(layoutWidth);
          }
          lastCommittedIndexRef.current = null;
          draggingRef.current = true;
          setDragging(true);
          schedulePointer(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current && activePointerIdRef.current === e.pointerId) {
            schedulePointer(e.clientX);
          }
        }}
        onPointerUp={(e) => {
          if (activePointerIdRef.current !== e.pointerId) {
            return;
          }
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            /* nothing was captured */
          }
          cancelPendingFrame();
          flushPointer(true);
          activePointerIdRef.current = null;
          draggingRef.current = false;
          setDragging(false);
          settle();
        }}
        onPointerCancel={(e) => {
          if (activePointerIdRef.current !== e.pointerId) {
            return;
          }
          cancelPendingFrame();
          activePointerIdRef.current = null;
          draggingRef.current = false;
          setDragging(false);
          settle();
        }}
        onLostPointerCapture={(e) => {
          if (activePointerIdRef.current !== e.pointerId) {
            return;
          }
          cancelPendingFrame();
          activePointerIdRef.current = null;
          draggingRef.current = false;
          setDragging(false);
          settle();
        }}
        className={cn(
          'relative w-full touch-none transition-opacity duration-200 select-none',
          dragging ? 'cursor-grabbing' : 'cursor-pointer',
          /* Muted while the provider is deciding, so it reads as "not set by
             you" instead of "set to the lowest". Touching it takes over. */
          isUngraded && 'opacity-60',
        )}
      >
        <span
          aria-hidden="true"
          style={{ height: TRACK_H }}
          className={cn(
            'absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-full transition-colors',
            /* The border is always present and only its colour changes. Adding
               the border class on the way into the separate mode flipped its width 0 -> 1px
               with the colour animating up from `currentColor`, which flashed
               white, and the extra pixel nudged the centred label. */
            'border border-dashed',
            /* Not `surface-tertiary`: the popover itself is that colour now,
               and the rail would vanish into it. */
            isUngraded
              ? 'border-border-heavy bg-transparent'
              : 'bg-border-medium border-transparent',
          )}
        />
        {/* The semantic accent keeps the track intentional in every theme.
            Always mounted: unmounting it at the first stop made the fill snap
            out of existence on the way down instead of shrinking, which reads
            as a glitch. Position and opacity run on compositor layers inside
            the rounded rail clip so neither layout width nor border radius
            distorts while gliding or leaning. */}
        <span
          aria-hidden="true"
          style={{ height: TRACK_H }}
          className="pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden rounded-full"
        >
          <span
            style={{ transform: fillTransform(shownIndex) }}
            className="composer-effort-glide block h-full w-full"
          >
            <span
              ref={fillLeafRef}
              data-dragging={dragging || undefined}
              className={cn(
                'composer-effort-fill bg-accent-primary block h-full w-full',
                /* At the first stop the fill lies wholly under the thumb, and a
                   thumb leaning away from the rail's end would uncover its start. */
                isUngraded || shownIndex === 0 ? 'opacity-0' : 'opacity-100',
              )}
            />
          </span>
        </span>

        {/* Drawn in the ungraded mode too: they show the rail has positions to
            pick, so it does not read as an empty bar. */}
        {levels.map((value, index) => (
          <span
            key={`stop-${value}`}
            aria-hidden="true"
            data-testid="composer-thinking-stop"
            style={{ left: centerOf(index) }}
            className={cn(
              'absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full opacity-50 transition-colors',
              index < activeIndex ? 'bg-surface-fixed' : 'bg-text-secondary',
            )}
          />
        ))}

        {/* Always mounted: unmounting it on the way into the ungraded mode pulled
            the cover off the fill mid-fade. It holds still until the fill has
            gone, then fades itself: its own opacity leg (nearest scale to
            140ms) is delayed on the way in (nearest scale to the fill's
            90ms), so the cover does not lift before the rail underneath is
            clean. Fixed at THUMB_ACTIVE and scaled down to THUMB at rest so
            holding and gliding stay 100% compositor-driven. */}
        <span
          aria-hidden="true"
          style={thumbGlideStyle}
          className="composer-effort-glide pointer-events-none absolute top-0 left-0"
        >
          <span
            ref={thumbLeafRef}
            data-dragging={dragging || undefined}
            className="composer-effort-thumb block h-full w-full"
          >
            <span
              className={cn(
                'bg-surface-fixed block h-full w-full rounded-full shadow-md transition-opacity duration-150 ease-out motion-reduce:delay-0 motion-reduce:duration-0',
                isUngraded ? 'opacity-0 delay-100' : 'opacity-100 delay-0',
              )}
            />
          </span>
        </span>

        {levels.map((value, index) => {
          /* Spread as a literal rather than passed through: an object built by
             a helper call cannot be checked property-by-property, so it is
             destructured here where `left`/`right` are visibly the only keys. */
          const { left, right } = hitArea(index);
          return (
            <Button
              key={value}
              variant="hit-area"
              role="radio"
              aria-checked={!isUngraded && index === activeIndex}
              aria-label={label(value)}
              /* One stop for the whole group, as a radiogroup is meant to have:
                 Tab reaches the current level and leaves, and the arrow keys move
                 between them. In the ungraded mode no level is checked, so the one that
                 would be restored takes the tab stop. */
              tabIndex={index === shownIndex ? 0 : -1}
              data-autofocus={
                !initialFocus.current.ungraded && index === initialFocus.current.index
                  ? true
                  : undefined
              }
              onKeyDown={(event) => {
                const step = ARROW_STEP[event.key];
                if (step === undefined) {
                  return;
                }
                event.preventDefault();
                const next = Math.min(Math.max(index + step, 0), levels.length - 1);
                select(levels[next]);
                stopRefs.current[next]?.focus();
              }}
              ref={(node) => {
                stopRefs.current[index] = node;
              }}
              onClick={() => select(value)}
              style={{ left, right }}
              className="absolute inset-y-0"
            />
          );
        })}
      </div>

      {/* One slot holding both footers: the axis hints belong to the gesture and
          the Thinking row to the resting state, so they crossfade in place
          rather than stacking. Grid keeps the height of the taller of the two. */}
      <div className="mt-1.5 grid">
        <div
          aria-hidden="true"
          dir="ltr"
          className={cn(
            'text-text-secondary col-start-1 row-start-1 flex items-center justify-between text-xs transition-opacity duration-150',
            dragging ? 'opacity-100' : 'pointer-events-none opacity-0',
          )}
        >
          <span>{localize('com_ui_composer_effort_faster')}</span>
          <span>{localize('com_ui_composer_effort_smarter')}</span>
        </div>

        <div
          className={cn(
            'col-start-1 row-start-1 flex items-center justify-between gap-2 transition-opacity duration-150',
            dragging ? 'pointer-events-none opacity-0' : 'opacity-100',
          )}
        >
          <span className="text-text-secondary text-sm">
            {localize('com_ui_composer_thinking')}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {/* Always present so the separate mode reads as something the user
                can turn on and off rather than as a one-way escape hatch. */}
            {ungradedValue != null && (
              <Button
                variant="pill-toggle"
                data-autofocus={initialFocus.current.ungraded ? true : undefined}
                aria-pressed={isUngraded}
                onClick={() => select(isUngraded ? levels[restoreIndex] : ungradedValue)}
              >
                {label(ungradedValue)}
              </Button>
            )}
            {descriptionText != null && descriptionText !== '' && (
              <HoverCard openDelay={200}>
                <HoverCardTrigger asChild>
                  {/* A button rather than a bare span: this is the only place
                      the provider's own explanation of the parameter appears,
                      and hovering was the only way to reach it. */}
                  <IconButton label={localize('com_ui_more_info')} size="xs">
                    <CircleHelp className="text-text-secondary h-3.5 w-3.5" aria-hidden="true" />
                  </IconButton>
                </HoverCardTrigger>
                <HoverCardPortal>
                  <HoverCardContent side="top" className="w-72">
                    <span className="text-sm">{descriptionText}</span>
                  </HoverCardContent>
                </HoverCardPortal>
              </HoverCard>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

const MemoEffort: NamedExoticComponent<EffortProps> = memo(Effort);

export default MemoEffort;
