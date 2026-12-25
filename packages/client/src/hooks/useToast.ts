import { useRef, useEffect, useCallback } from 'react';
import { useSetAtom } from 'jotai';
import type { ToastOwner, ToastState } from '~/store';
import type { TShowToast } from '~/common';
import { NotificationSeverity } from '~/common';
import { toastsAtom } from '~/store';

type Toasts = readonly ToastState[];

const DEFAULT_DURATION = 3000;

/** Numbers every request in the page, so its caller can take it back. */
let calls = 0;
/** Numbers every toast as it appears, so toasts from different callers still have one order. */
let arrivals = 0;
/** Requests that have not appeared yet, page-wide so an update replaces one from any caller. */
const waiting = new Map<number, { id?: string; timer: number }>();

function cancel(call: number): boolean {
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
  const repeats = (toast: ToastState) =>
    toast.open && toast.message === next.message && toast.severity === next.severity;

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

export default function useToast(showDelay = 100): {
  showToast: (options: TShowToast) => (() => void) | undefined;
} {
  const setToasts = useSetAtom(toastsAtom);
  const requested = useRef(new Set<number>());

  useEffect(() => {
    const mine = requested.current;
    return () => mine.forEach(cancel);
  }, []);

  const showToast = useCallback(
    ({
      id,
      message,
      status,
      severity = NotificationSeverity.SUCCESS,
      showIcon = true,
      duration,
    }: TShowToast): (() => void) => {
      const nextSeverity = (status as NotificationSeverity) ?? severity;
      const wanted =
        duration ?? (nextSeverity === NotificationSeverity.LOADING ? Infinity : DEFAULT_DURATION);
      const call = ++calls;
      const owner = { call, id, duration: wanted > 0 ? wanted : Infinity };

      if (id != null) {
        waiting.forEach((request, earlier) => request.id === id && cancel(earlier));
      }

      const timer = window.setTimeout(() => {
        waiting.delete(call);
        requested.current.delete(call);
        const shown = ++arrivals;
        setToasts((toasts) =>
          present(toasts, owner, { shown, message, showIcon, severity: nextSeverity }),
        );
      }, showDelay);
      waiting.set(call, { id, timer });
      requested.current.add(call);

      return () => {
        if (!cancel(call)) {
          setToasts((toasts) => dismiss(toasts, call));
        }
      };
    },
    [setToasts, showDelay],
  );

  return { showToast };
}
