import * as React from 'react';
import { createPortal } from 'react-dom';
import { useAtomValue, useSetAtom } from 'jotai';
import * as RadixToast from '@radix-ui/react-toast';
import { useDirection } from '@radix-ui/react-direction';
import { CircleCheck, Info, OctagonAlert, TriangleAlert, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ToastState } from '~/store';
import { toastHoldsAtom, toastsAtom } from '~/store';
import { useClearance, useLocalize } from '~/hooks';
import { NotificationSeverity } from '~/common';
import { Spinner } from '~/svgs';
import { cn } from '~/utils';

/** Toasts on screen at once. Older ones wait behind them, their time stopped, for room. */
const VISIBLE = 3;
/** Space between fanned out toasts, and how far each stacked one shows below the next. */
const GAP = 12;
/** The card's top and bottom border, which its measured content leaves out. */
const BORDER = 2;
/** Outlasts the closing animations in `client/src/style.css`. */
const EXIT_MS = 400;
/**
 * A dialog that closes with the toast returns focus at the end of its exit, and a screen reader
 * drops what it is saying when focus moves. The message waits for that.
 */
const ANNOUNCE_DELAY_MS = 250;
/** How long a message stays in the live region, long enough to be picked up. */
const ANNOUNCED_MS = 1000;

export const toastPositions = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
] as const;

/** Where toasts appear. Left and right are the sides of the screen in every language. */
export type ToastPosition = (typeof toastPositions)[number];

/** On a phone a toast is as wide as the screen, so only top and bottom make a difference. */
const placements: Record<ToastPosition, string> = {
  'top-left': 'sm:ml-0',
  'top-center': '',
  'top-right': 'sm:mr-0',
  'bottom-left': 'sm:ml-0',
  'bottom-center': '',
  'bottom-right': 'sm:mr-0',
};

const BOTTOM =
  'top-auto bottom-[max(calc(var(--toast-clearance,0px)_+_0.75rem),env(safe-area-inset-bottom))]';

/**
 * Shared by `Toaster` and by dialogs that keep a toast of their own inside them.
 */
export const ToastViewport: React.ForwardRefExoticComponent<
  RadixToast.ToastViewportProps & React.RefAttributes<HTMLOListElement>
> = React.forwardRef<
  React.ElementRef<typeof RadixToast.Viewport>,
  React.ComponentPropsWithoutRef<typeof RadixToast.Viewport>
>(({ className, ...props }, ref) => (
  <RadixToast.Viewport
    ref={ref}
    className={cn(
      'pointer-events-none fixed inset-x-4 top-3 z-[1000] mx-auto max-w-sm outline-hidden',
      className,
    )}
    {...props}
  />
));
ToastViewport.displayName = RadixToast.Viewport.displayName;

const icons: Record<
  Exclude<NotificationSeverity, NotificationSeverity.LOADING>,
  { Icon: LucideIcon; tone: string }
> = {
  [NotificationSeverity.INFO]: { Icon: Info, tone: 'text-status-info' },
  [NotificationSeverity.SUCCESS]: { Icon: CircleCheck, tone: 'text-status-success' },
  [NotificationSeverity.WARNING]: { Icon: TriangleAlert, tone: 'text-status-warning' },
  [NotificationSeverity.ERROR]: { Icon: OctagonAlert, tone: 'text-status-error' },
};

function ToastIcon({ severity }: { severity: NotificationSeverity }) {
  if (severity === NotificationSeverity.LOADING) {
    return <Spinner className="size-5" tone="secondary" />;
  }
  const { Icon, tone } = icons[severity] ?? icons[NotificationSeverity.INFO];
  return <Icon className={cn('size-5', tone)} aria-hidden="true" />;
}

type Announcement = { shown: number; message: string; assertive: boolean };

/**
 * Reads each toast out. The two regions are in the page before any message is, and every message
 * is a new element in one of them, so a repeated or updated toast is announced as well. Radix's
 * own announcer mounts its region together with the text, which screen readers often miss.
 */
function Announcer({ toasts }: { toasts: readonly ToastState[] }) {
  const localize = useLocalize();
  const [spoken, setSpoken] = React.useState<readonly Announcement[]>([]);
  /** A window that opens later does not repeat what the first one already said. */
  const seen = React.useRef(Math.max(0, ...toasts.map(({ shown }) => shown)));
  const waiting = React.useRef(new Map<number, number>());
  const clearing = React.useRef(new Set<number>());

  React.useEffect(() => {
    for (const { key, open, shown, message, severity } of toasts) {
      if (!open) {
        window.clearTimeout(waiting.current.get(key));
        waiting.current.delete(key);
        continue;
      }
      if (shown <= seen.current) {
        continue;
      }
      window.clearTimeout(waiting.current.get(key));
      const assertive = severity === NotificationSeverity.ERROR;
      const announce = () => {
        waiting.current.delete(key);
        setSpoken((prev) => [...prev, { shown, message, assertive }]);
        const timer = window.setTimeout(() => {
          clearing.current.delete(timer);
          setSpoken((prev) => prev.filter((entry) => entry.shown !== shown));
        }, ANNOUNCED_MS);
        clearing.current.add(timer);
      };
      waiting.current.set(key, window.setTimeout(announce, ANNOUNCE_DELAY_MS));
    }
    seen.current = Math.max(seen.current, ...toasts.map(({ shown }) => shown));
  }, [toasts]);

  React.useEffect(() => {
    const timers = [waiting.current, clearing.current];
    return () => timers.forEach((group) => group.forEach((timer) => window.clearTimeout(timer)));
  }, []);

  const read = (assertive: boolean) =>
    spoken
      .filter((entry) => entry.assertive === assertive)
      .map(({ shown, message }) => (
        <div key={shown}>
          {localize('com_ui_notification')} {message}
        </div>
      ));

  return (
    <div className="sr-only">
      <div aria-live="polite">{read(false)}</div>
      <div aria-live="assertive">{read(true)}</div>
    </div>
  );
}

/** The card's content, which reports its own height so the stack can be laid out. */
function ToastBody({
  toast,
  onMeasure,
}: {
  toast: ToastState;
  onMeasure: (key: number, height: number | null) => void;
}) {
  const localize = useLocalize();
  const ref = React.useRef<HTMLDivElement>(null);
  const { key, severity } = toast;
  const persistent = toast.duration === Infinity;

  React.useLayoutEffect(() => {
    const node = ref.current;
    if (node == null) {
      return;
    }
    const measure = () => onMeasure(key, node.offsetHeight);
    measure();
    /** An undocked window delivers resizes through its own observer. */
    const Observer = node.ownerDocument.defaultView?.ResizeObserver ?? ResizeObserver;
    const observer = new Observer(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      onMeasure(key, null);
    };
  }, [key, onMeasure]);

  return (
    <div ref={ref} data-toast="content" className="flex items-start gap-3 px-4 py-3">
      {toast.showIcon && (
        <span key={severity} data-toast="icon" className="flex shrink-0">
          <ToastIcon severity={severity} />
        </span>
      )}
      <RadixToast.Description
        tabIndex={persistent ? 0 : undefined}
        data-toast="message"
        className="min-w-0 flex-1 overflow-y-auto overscroll-contain text-start text-sm wrap-anywhere whitespace-pre-wrap"
      >
        {toast.message}
      </RadixToast.Description>
      {persistent && (
        <RadixToast.Close
          aria-label={localize('com_ui_close')}
          /** A click leaves focus where the reader was working. */
          onMouseDown={(event) => event.preventDefault()}
          className="text-text-secondary hover:bg-surface-hover hover:text-text-primary focus-visible:ring-text-primary -my-0.5 -me-1.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:ring-2 focus-visible:outline-hidden motion-reduce:transition-none"
        >
          <X className="size-4" aria-hidden="true" />
        </RadixToast.Close>
      )}
    </div>
  );
}

type Place = { index: number; y: number; height?: number; fanned: boolean };

function ToastCard({
  toast,
  place,
  side,
  paused,
  onClose,
  onEscape,
  onRemove,
  onMeasure,
}: {
  toast: ToastState;
  /** Absent once the toast is closing, when it leaves from where it was. */
  place?: Place;
  /** The edge of the screen it comes from and leaves to. */
  side: 'top' | 'bottom';
  paused: boolean;
  onClose: (key: number) => void;
  /** Answers an Escape for the toast in front, and says whether it did. */
  onEscape: (event: KeyboardEvent) => boolean;
  onRemove: (key: number) => void;
  onMeasure: (key: number, height: number | null) => void;
}) {
  const { key, open, shown, duration } = toast;
  const remaining = React.useRef(duration);
  const rerouted = React.useRef(false);
  const lastPlace = React.useRef<Place>({ index: 0, y: 0, fanned: false });
  if (place != null) {
    lastPlace.current = place;
  }
  const { index, y, height, fanned } = lastPlace.current;
  const hidden = index >= VISIBLE;

  React.useEffect(() => {
    remaining.current = duration;
  }, [shown, duration]);

  React.useEffect(() => {
    if (!open || paused || hidden || duration === Infinity) {
      return;
    }
    const started = Date.now();
    const timer = window.setTimeout(() => onClose(key), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= Date.now() - started;
    };
  }, [key, open, paused, hidden, shown, duration, onClose]);

  React.useEffect(() => {
    if (open) {
      return;
    }
    const timer = window.setTimeout(() => onRemove(key), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [key, open, onRemove]);

  const style = {
    '--toast-index': index,
    '--toast-y': `${y}px`,
    '--toast-scale': fanned ? 1 : 1 - index * 0.05,
    '--toast-gap': `${GAP}px`,
    '--toast-height': height == null ? 'auto' : `${height + BORDER}px`,
  } as React.CSSProperties;

  return (
    <RadixToast.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !rerouted.current) {
          onClose(key);
        }
        rerouted.current = false;
      }}
      onEscapeKeyDown={(event) => {
        rerouted.current = !(open && index === 0) && onEscape(event);
      }}
      /** Timed here instead, so every window counts down, pauses and updates together. */
      duration={Infinity}
      className="toast-root rounded-theme-popover focus-visible:ring-text-primary focus-visible:ring-2 focus-visible:outline-hidden"
      data-side={side}
      data-front={index === 0}
      data-fanned={fanned}
      data-hidden={hidden}
      style={style}
    >
      <div className="alert-root border-border-medium bg-surface-popover text-text-primary rounded-theme-popover overflow-hidden border">
        <ToastBody toast={toast} onMeasure={onMeasure} />
      </div>
    </RadixToast.Root>
  );
}

/**
 * Tracks whether the reader is on the toasts in this window, by pointer or keyboard, and whether
 * they left the app. Focus that a closing toast leaves behind goes back to where it came from.
 */
function useAttention(viewport: HTMLOListElement | null, toasts: readonly ToastState[]) {
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const [pressed, setPressed] = React.useState(false);
  const [away, setAway] = React.useState(false);
  const origin = React.useRef<HTMLElement | null>(null);
  const empty = !toasts.some(({ open }) => open);

  React.useEffect(() => {
    /** Radix wraps the list with the tab stops that lead into it. */
    const region = viewport?.parentElement;
    const host = region?.ownerDocument.defaultView;
    if (region == null || host == null) {
      return;
    }
    const inside = (target: EventTarget | null) => region.contains(target as Node | null);
    const onFocusIn = (event: FocusEvent) => {
      if (!inside(event.relatedTarget)) {
        origin.current = event.relatedTarget as HTMLElement | null;
      }
      setFocused(true);
    };
    const onFocusOut = (event: FocusEvent) => setFocused(inside(event.relatedTarget));
    const onMove = (event: PointerEvent) => event.pointerType !== 'touch' && setHovered(true);
    const onLeave = () => setHovered(false);
    const onDown = () => setPressed(true);
    const onUp = () => setPressed(false);
    /** Focus moving into an embedded frame blurs the window too, but the reader is still here. */
    const onBlur = () => setAway(!host.document.hasFocus());
    const onReturn = () => setAway(false);

    region.addEventListener('focusin', onFocusIn);
    region.addEventListener('focusout', onFocusOut);
    region.addEventListener('pointermove', onMove);
    region.addEventListener('pointerleave', onLeave);
    region.addEventListener('pointerdown', onDown);
    host.addEventListener('pointerup', onUp);
    host.addEventListener('pointercancel', onUp);
    host.addEventListener('blur', onBlur);
    host.addEventListener('focus', onReturn);
    return () => {
      region.removeEventListener('focusin', onFocusIn);
      region.removeEventListener('focusout', onFocusOut);
      region.removeEventListener('pointermove', onMove);
      region.removeEventListener('pointerleave', onLeave);
      region.removeEventListener('pointerdown', onDown);
      host.removeEventListener('pointerup', onUp);
      host.removeEventListener('pointercancel', onUp);
      host.removeEventListener('blur', onBlur);
      host.removeEventListener('focus', onReturn);
    };
  }, [viewport]);

  /** A removed element reports neither a blur nor a leave, so both are settled here. */
  React.useEffect(() => {
    const region = viewport?.parentElement;
    const active = region?.ownerDocument.activeElement;
    const within = active != null && region?.contains(active) === true;
    if (!empty) {
      setFocused(within);
      return;
    }
    setHovered(false);
    setPressed(false);
    setFocused(false);
    if (within) {
      if (origin.current?.isConnected) {
        origin.current.focus();
      } else {
        (active as HTMLElement).blur();
      }
    }
    origin.current = null;
  }, [empty, toasts, viewport]);

  return { fanned: hovered || focused, held: !empty && (hovered || focused || pressed), away };
}

/** Lays the open toasts out, newest in front. */
function arrange(
  toasts: readonly ToastState[],
  heights: Readonly<Record<number, number>>,
  fanned: boolean,
): Map<number, Place> {
  const ranked = toasts.filter(({ open }) => open).sort((a, b) => b.shown - a.shown);
  const front = ranked.length > 0 ? heights[ranked[0].key] : undefined;
  const places = new Map<number, Place>();
  let offset = 0;
  ranked.forEach(({ key }, index) => {
    places.set(key, {
      index,
      fanned,
      y: fanned ? offset : Math.min(index, VISIBLE) * GAP,
      height: fanned ? heights[key] : front,
    });
    offset += (heights[key] ?? 0) + BORDER + GAP;
  });
  return places;
}

/** How tall the stack is as it stands, and fanned out, with the space around it. */
function extent(places: Map<number, Place>, heights: Readonly<Record<number, number>>) {
  const shown = [...places.keys()].slice(0, VISIBLE).map((key) => (heights[key] ?? 0) + BORDER);
  const full = shown.reduce((sum, height) => sum + height + GAP, GAP);
  const [first = 0] = shown;
  const fanned = [...places.values()].some((place) => place.fanned);
  return { full, current: fanned ? full : first + (shown.length + 1) * GAP };
}

/**
 * Shows every toast raised through `showToast`. One is mounted per window: the app has one, and an
 * undocked window has its own because the reader is not looking at the app while it is in use.
 */
export function Toaster({
  container,
  position = 'top-center',
}: {
  position?: ToastPosition;
  /** Where to render, for a host whose surroundings a dialog can make inert. */
  container?: HTMLElement;
}): React.ReactElement {
  const localize = useLocalize();
  const direction = useDirection();
  const host = React.useId();
  const toasts = useAtomValue(toastsAtom);
  const holds = useAtomValue(toastHoldsAtom);
  const setToasts = useSetAtom(toastsAtom);
  const setHolds = useSetAtom(toastHoldsAtom);
  const [viewport, setViewport] = React.useState<HTMLOListElement | null>(null);
  /** Radix cannot turn its announcer off, so it writes to an element that is never in the page. */
  const [silent] = React.useState(() => document.createElement('div'));
  const [heights, setHeights] = React.useState<Readonly<Record<number, number>>>({});
  const { fanned, held, away } = useAttention(viewport, toasts);

  React.useEffect(() => {
    if (!held) {
      return;
    }
    setHolds((prev) => [...prev, host]);
    return () => setHolds((prev) => prev.filter((entry) => entry !== host));
  }, [held, host, setHolds]);

  const close = React.useCallback(
    (key: number) =>
      setToasts((prev) =>
        prev.map((toast) => (toast.key === key ? { ...toast, open: false } : toast)),
      ),
    [setToasts],
  );

  const remove = React.useCallback(
    (key: number) => setToasts((prev) => prev.filter((toast) => toast.key !== key)),
    [setToasts],
  );

  const measure = React.useCallback((key: number, height: number | null) => {
    setHeights((prev) => {
      if (height == null) {
        const rest = { ...prev };
        delete rest[key];
        return rest;
      }
      return prev[key] === height ? prev : { ...prev, [key]: height };
    });
  }, []);

  const places = arrange(toasts, heights, fanned);
  const [front] = places.keys();
  const side = position.startsWith('bottom') ? 'bottom' : 'top';
  useClearance(viewport, side === 'bottom' && toasts.length > 0, extent(places, heights));

  const centerSwipe = direction === 'rtl' ? 'left' : 'right';
  const swipe = position.endsWith('left') ? 'left' : 'right';

  /**
   * Radix hands Escape to the toast that was mounted last, which may be on its way out already or
   * sit behind one that was updated since. The reader means the one in front. The event is left
   * unanswered, because an open dialog closes on the same key.
   */
  const escape = (event: KeyboardEvent) => {
    const focused = (event.target as Element | null)?.closest?.('.toast-root') != null;
    if (front == null || focused) {
      return false;
    }
    close(front);
    return true;
  };

  const content = (
    <RadixToast.Provider
      announcerContainer={silent}
      swipeDirection={position.endsWith('center') ? centerSwipe : swipe}
    >
      <Announcer toasts={toasts} />
      {toasts.map((toast) => (
        <ToastCard
          key={toast.key}
          toast={toast}
          place={places.get(toast.key)}
          side={side}
          paused={away || holds.length > 0}
          onClose={close}
          onEscape={escape}
          onRemove={remove}
          onMeasure={measure}
        />
      ))}
      <ToastViewport
        ref={setViewport}
        className={cn(placements[position], side === 'bottom' && BOTTOM)}
        label={`${localize('com_ui_notifications')} ({hotkey})`}
      />
    </RadixToast.Provider>
  );

  return container == null ? content : createPortal(content, container);
}
