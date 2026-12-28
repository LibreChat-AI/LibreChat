import { useRef, useEffect, useCallback } from 'react';
import { useSetAtom } from 'jotai';
import type { ToastOwner, ToastState } from '~/store';
import type { TShowToast } from '~/common';
import { NotificationSeverity } from '~/common';
import { toastsAtom } from '~/store';

type Toasts = readonly ToastState[];

const DEFAULT_DURATION = 3000;
/** An error says what went wrong, so it is read more closely than a confirmation. */
const ERROR_DURATION = 6000;
/** A button needs time to be read, reached and pressed. */
const BUTTON_DURATION = 10000;

/** Numbers every request in the page, so its caller can take it back. */
let calls = 0;
/** Numbers every toast as it appears, so toasts from different callers still have one order. */
let arrivals = 0;
/** Requests that have not appeared yet, page-wide so an update replaces one from any caller. */
const waiting = new Map<number, { id?: string; timer: number }>();

function withdraw(call: number): boolean {
  window.clearTimeout(waiting.get(call)?.timer);
  return waiting.delete(call);
}

function own(toast: ToastState, owners: ToastState['owners']): ToastState {
  if (owners.length === 0) {
    return { ...toast, owners, open: false };
  }
  return { ...toast, owners, duration: Math.max(...owners.map(({ duration }) => duration)) };
}

/**
 * Puts a toast in the list. It updates the open toast with the same id, or else the one that
 * already says the same thing, so a message is never on screen twice. Work under different ids can
 * share a card while its message is the same, and leaves it for a card of its own once it differs.
 */
function present(
  toasts: Toasts,
  owner: ToastOwner,
  next: Omit<ToastState, 'key' | 'open' | 'owners' | 'duration'>,
): Toasts {
  const { id, duration } = owner;
  const others = ({ owners }: ToastState) =>
    id == null ? owners : owners.filter((entry) => entry.id !== id);
  /** Buttons belong to one call: two chats archived in a row each keep their own Undo. */
  const plain = (toast: Pick<ToastState, 'action' | 'cancel'>) =>
    toast.action == null && toast.cancel == null;
  const repeats = (toast: ToastState) =>
    toast.open &&
    plain(toast) &&
    plain(next) &&
    toast.message === next.message &&
    toast.description === next.description &&
    toast.severity === next.severity;

  const named = toasts.find((toast) => toast.open && others(toast).length < toast.owners.length);
  const renamed = named != null && others(named).length === 0 ? named : undefined;
  const current = renamed ?? toasts.find(repeats);
  const merged = toasts.filter((toast) => repeats(toast) && toast !== renamed);

  const shown = own(
    { ...next, duration, key: current?.key ?? next.shown, open: true, owners: [] },
    [...merged.flatMap(others), owner],
  );
  const rest = toasts
    .filter((toast) => toast === current || !merged.includes(toast))
    .map((toast) => {
      if (toast === current) {
        return shown;
      }
      return toast === named ? own(toast, others(toast)) : toast;
    });
  return current == null ? [...rest, shown] : rest;
}

function dismiss(toasts: Toasts, call: number): Toasts {
  return toasts.map((toast) => {
    const owners = toast.owners.filter((owner) => owner.call !== call);
    return owners.length === toast.owners.length ? toast : own(toast, owners);
  });
}

function lasts({ duration, action, cancel }: TShowToast, severity: NotificationSeverity): number {
  if (duration != null) {
    return duration > 0 ? duration : Infinity;
  }
  if (severity === NotificationSeverity.LOADING) {
    return Infinity;
  }
  if (action != null || cancel != null) {
    return BUTTON_DURATION;
  }
  return severity === NotificationSeverity.ERROR ? ERROR_DURATION : DEFAULT_DURATION;
}

export default function useToast(showDelay = 100): {
  showToast: (options: TShowToast) => (() => void) | undefined;
} {
  const setToasts = useSetAtom(toastsAtom);
  const requested = useRef(new Set<number>());

  useEffect(() => {
    const mine = requested.current;
    return () => mine.forEach(withdraw);
  }, []);

  const showToast = useCallback(
    (toast: TShowToast): (() => void) => {
      const { id, message, description, action, cancel, showIcon = true } = toast;
      const severity =
        (toast.status as NotificationSeverity) ?? toast.severity ?? NotificationSeverity.SUCCESS;
      const call = ++calls;
      const owner = { call, id, duration: lasts(toast, severity) };

      if (id != null) {
        waiting.forEach((request, earlier) => request.id === id && withdraw(earlier));
      }

      const timer = window.setTimeout(() => {
        waiting.delete(call);
        requested.current.delete(call);
        const shown = ++arrivals;
        setToasts((toasts) =>
          present(toasts, owner, {
            shown,
            message,
            description,
            action,
            cancel,
            showIcon,
            severity,
          }),
        );
      }, showDelay);
      waiting.set(call, { id, timer });
      requested.current.add(call);

      return () => {
        if (!withdraw(call)) {
          setToasts((toasts) => dismiss(toasts, call));
        }
      };
    },
    [setToasts, showDelay],
  );

  return { showToast };
}
