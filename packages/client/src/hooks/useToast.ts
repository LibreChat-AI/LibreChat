import { useRef, useEffect, useCallback } from 'react';
import { useSetAtom } from 'jotai';
import type { TShowToast } from '~/common';
import type { ToastState } from '~/store';
import { NotificationSeverity } from '~/common';
import { toastsAtom } from '~/store';

type Toasts = readonly ToastState[];

const DEFAULT_DURATION = 3000;

/** Counts every call in the page, so toasts from different callers still have one order. */
let calls = 0;

/**
 * Puts a toast in the list. It updates the open toast with the same id, or else the one that
 * already says the same thing, so a message is never on screen twice.
 */
function present(toasts: Toasts, next: Omit<ToastState, 'key' | 'open' | 'owners'>): Toasts {
  const repeats = (toast: ToastState) =>
    toast.open && toast.message === next.message && toast.severity === next.severity;
  const named = toasts.find((toast) => toast.open && next.id != null && toast.id === next.id);
  const current = named ?? toasts.find(repeats);

  if (current == null) {
    return [...toasts, { ...next, key: next.shown, open: true, owners: [next.shown] }];
  }

  const updated: ToastState = {
    ...current,
    ...next,
    id: next.id ?? current.id,
    duration: named ? next.duration : Math.max(current.duration, next.duration),
    owners: named ? [next.shown] : [...current.owners, next.shown],
  };
  return toasts
    .filter((toast) => toast === current || !repeats(toast))
    .map((toast) => (toast === current ? updated : toast));
}

function dismiss(toasts: Toasts, call: number): Toasts {
  return toasts.map((toast) => {
    if (!toast.owners.includes(call)) {
      return toast;
    }
    const owners = toast.owners.filter((owner) => owner !== call);
    return { ...toast, owners, open: toast.open && owners.length > 0 };
  });
}

export default function useToast(showDelay = 100): {
  showToast: (options: TShowToast) => (() => void) | undefined;
} {
  const setToasts = useSetAtom(toastsAtom);
  const pendingRef = useRef(new Map<number, { id?: string; timer: number }>());

  useEffect(() => {
    const pending = pendingRef.current;
    return () => {
      pending.forEach(({ timer }) => window.clearTimeout(timer));
      pending.clear();
    };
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
      const pending = pendingRef.current;
      const nextSeverity = (status as NotificationSeverity) ?? severity;
      const wanted =
        duration ?? (nextSeverity === NotificationSeverity.LOADING ? Infinity : DEFAULT_DURATION);
      const shown = ++calls;

      const cancel = (call: number) => {
        window.clearTimeout(pending.get(call)?.timer);
        pending.delete(call);
      };

      if (id != null) {
        pending.forEach((waiting, call) => waiting.id === id && cancel(call));
      }

      const timer = window.setTimeout(() => {
        pending.delete(shown);
        setToasts((toasts) =>
          present(toasts, {
            id,
            shown,
            message,
            showIcon,
            severity: nextSeverity,
            duration: Number.isFinite(wanted) && wanted > 0 ? wanted : Infinity,
          }),
        );
      }, showDelay);
      pending.set(shown, { id, timer });

      return () => {
        if (pending.has(shown)) {
          cancel(shown);
          return;
        }
        setToasts((toasts) => dismiss(toasts, shown));
      };
    },
    [setToasts, showDelay],
  );

  return { showToast };
}
