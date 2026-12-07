import { memo, useRef, useMemo, useState, useEffect, useCallback } from 'react';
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
  /** Ref drives the gesture (pointermove fires before a state flush would land);
   *  the state only feeds styling. */
  const draggingRef = useRef(false);
  /** The pointer that owns the gesture, so a second finger or button cannot take it over. */
  const pointerIdRef = useRef<number | null>(null);
  /** One per stop, so an arrow key can move focus along with the selection. */
  const stopRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [dragging, setDragging] = useState(false);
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
  const activeUngradedValue =
    current != null && UNGRADED_VALUES.has(current) ? current : ungradedValue;
  const ungradedLabel =
    activeUngradedValue != null ? label(activeUngradedValue) : localize('com_ui_auto');

  /**
   * Nearest stop to a pointer position, so a sweep snaps rather than drifts.
   *
   * Writes are coalesced to one per frame: a burst of moves within a single
   * task would each write from the same stale conversation snapshot, and an
   * earlier value could land last. Only the newest index is ever committed.
   */
  const pendingRef = useRef<number | null>(null);
  const frameRef = useRef<number | null>(null);
  const selectFromPointer = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track || levels.length === 0) {
        return;
      }
      const rect = track.getBoundingClientRect();
      const usable = rect.width - THUMB;
      if (usable <= 0) {
        return;
      }
      const ratio = (clientX - rect.left - THUMB / 2) / usable;
      const index = Math.round(Math.min(1, Math.max(0, ratio)) * (levels.length - 1));
      pendingRef.current = index;
      /* The thumb leans toward the pointer from the stop it is on, stretching
         along the pull, and only moves stops once the pointer crosses halfway.
         Written straight to the track as custom properties: the thumb follows
         the pointer at frame rate without re-rendering anything. */
      if (!reducedMotion) {
        const stopX =
          rect.left + THUMB / 2 + (levels.length === 1 ? 1 : index / (levels.length - 1)) * usable;
        const lean = leanFor(clientX - stopX);
        const strength = Math.abs(lean) / MAX_LEAN;
        track.style.setProperty('--effort-lean', `${lean.toFixed(2)}px`);
        track.style.setProperty('--effort-stretch', (1 + LEAN_STRETCH * strength).toFixed(3));
        track.style.setProperty('--effort-squash', (1 - LEAN_SQUASH * strength).toFixed(3));
      }
      if (frameRef.current != null) {
        return;
      }
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;
        const index = pendingRef.current;
        pendingRef.current = null;
        if (index != null && levels[index] != null) {
          select(levels[index]);
        }
      });
    },
    [levels, select, reducedMotion],
  );

  /** Lets go of the lean; the thumb springs back onto its stop. */
  const settle = useCallback(() => {
    const track = trackRef.current;
    track?.style.removeProperty('--effort-lean');
    track?.style.removeProperty('--effort-stretch');
    track?.style.removeProperty('--effort-squash');
  }, []);

  useEffect(
    () => () => {
      if (frameRef.current != null) {
        cancelAnimationFrame(frameRef.current);
      }
    },
    [],
  );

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
  /* Ends at the thumb's centre, so the thumb covers the fill's end even while
     it leans toward the pointer (up to MAX_LEAN, well inside its radius), and
     the fill disappears entirely beneath it at the first stop. The two glide
     on the same curve, so that holds mid-animation as well. */
  const fillWidth = (index: number) =>
    `calc(${THUMB / 2}px + ${ratioOf(index)} * (100% - ${THUMB}px))`;

  /* `descriptionCode` is what says whether this is a translation key or the
     literal text an admin wrote. Translating it either way sent literal text
     through i18next, which reads anything before a colon as a namespace and
     silently drops it. */
  let descriptionText: string | undefined;
  if (setting.description != null && setting.description !== '') {
    descriptionText =
      setting.descriptionCode === true ? localize(setting.description) : setting.description;
  }
  const thumbSize = dragging ? THUMB_ACTIVE : THUMB;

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
          if (draggingRef.current && pointerIdRef.current !== e.pointerId) {
            return;
          }
          pointerIdRef.current = e.pointerId;
          /* Capture keeps the sweep alive past the track's edges. It throws for
             pointers the element never saw, which must not abort the gesture. */
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            /* no capture available: the drag still tracks via pointermove */
          }
          draggingRef.current = true;
          setDragging(true);
          selectFromPointer(e.clientX);
        }}
        onPointerMove={(e) => {
          if (draggingRef.current && pointerIdRef.current === e.pointerId) {
            selectFromPointer(e.clientX);
          }
        }}
        onPointerUp={(e) => {
          if (!draggingRef.current || pointerIdRef.current !== e.pointerId) {
            return;
          }
          try {
            e.currentTarget.releasePointerCapture(e.pointerId);
          } catch {
            /* nothing was captured */
          }
          draggingRef.current = false;
          setDragging(false);
          settle();
        }}
        onPointerCancel={(e) => {
          if (!draggingRef.current || pointerIdRef.current !== e.pointerId) {
            return;
          }
          /* A canceled gesture must not still commit the stop it was heading for. */
          if (frameRef.current != null) {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = null;
          }
          pendingRef.current = null;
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
            as a glitch. Width and opacity run on their own layers so they can
            keep their own clocks: the fill clears fast (nearest scale to
            90ms) so it is already gone before the thumb starts uncovering
            the rail. */}
        <span
          aria-hidden="true"
          style={{ height: TRACK_H, width: fillWidth(shownIndex) }}
          className="composer-effort-glide absolute top-1/2 left-0 -translate-y-1/2"
        >
          <span
            data-dragging={dragging || undefined}
            className={cn(
              'composer-effort-fill bg-accent-primary block h-full rounded-full',
              /* At the first stop the fill lies wholly under the thumb, and a
                 thumb leaning away from the rail's end would uncover its start. */
              isUngraded || shownIndex === 0 ? 'opacity-0' : 'opacity-100',
            )}
          />
        </span>

        {!isUngraded &&
          levels.map((value, index) => (
            <span
              key={`stop-${value}`}
              aria-hidden="true"
              style={{ left: centerOf(index) }}
              className={cn(
                'absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full opacity-50 transition-colors',
                index < activeIndex ? 'bg-surface-fixed' : 'bg-text-secondary',
              )}
            />
          ))}

        {/* The ungraded mode has no position on the track, so the rail names it
            outright rather than looking broken. */}
        {isUngraded && (
          <span
            aria-hidden="true"
            className="text-text-secondary pointer-events-none absolute inset-0 flex items-center justify-center text-xs font-medium tracking-wide uppercase"
          >
            {ungradedLabel}
          </span>
        )}

        {/* Always mounted: unmounting it on the way into the ungraded mode pulled
            the cover off the fill mid-fade. It holds still until the fill has
            gone, then fades itself: its own opacity leg (nearest scale to
            140ms) is delayed on the way in (nearest scale to the fill's
            90ms), so the cover does not lift before the rail underneath is
            clean. */}
        <span
          aria-hidden="true"
          style={{ left: centerOf(shownIndex), height: thumbSize, width: thumbSize }}
          className="composer-effort-glide absolute top-1/2 -translate-x-1/2 -translate-y-1/2"
        >
          <span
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
