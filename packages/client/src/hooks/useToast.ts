import { useRef, useEffect, useCallback } from 'react';
import { useSetAtom } from 'jotai';
import type { ToastOwner, ToastState } from '~/store';
import type { TShowToast } from '~/common';
import { NotificationSeverity } from '~/common';
import { toastsAtom } from '~/store';

type Toasts = readonly ToastState[];

const DEFAULT_DURATION = 3000;

/** Counts every call in the page, so toasts from different callers still have one order. */
let calls = 0;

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
  { id, ...next }: Omit<ToastState, 'key' | 'open' | 'owners'> & { id?: string },
): Toasts {
  const owner: ToastOwner = { call: next.shown, id, duration: next.duration };
  const others = ({ owners }: ToastState) =>
    id == null ? owners : owners.filter((entry) => entry.id !== id);
  const repeats = (toast: ToastState) =>
    toast.open && toast.message === next.message && toast.severity === next.severity;

  const named = toasts.find((toast) => toast.open && others(toast).length < toast.owners.length);
  /** A caller with a longer delay can arrive after the update that replaced it. */
  if (named?.owners.some((entry) => entry.id === id && entry.call > next.shown)) {
    return toasts;
  }
  const renamed = named != null && others(named).length === 0 ? named : undefined;
  const current = renamed ?? toasts.find(repeats);
  const merged = toasts.filter((toast) => repeats(toast) && toast !== renamed);

  const shown = own({ ...next, key: current?.key ?? next.shown, open: true, owners: [] }, [
    ...merged.flatMap(others),
    owner,
  ]);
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
