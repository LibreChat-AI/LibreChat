import { atom, PrimitiveAtom } from 'jotai';
import type { ToastButton } from '~/common';
import { NotificationSeverity } from '~/common';

export const fontSizeAtom: PrimitiveAtom<string> & {
  init: string;
} = atom<string>('text-base');

export type ToastOwner = {
  call: number;
  /** The caller's name for the toast, which lets a later call update it in place. */
  id?: string;
  /** How long this call wants it up. The toast stays for the longest one still asking. */
  duration: number;
};

export type ToastState = {
  /** Identifies this toast for as long as it is mounted, closing included. */
  key: number;
  open: boolean;
  message: string;
  description?: string;
  action?: ToastButton;
  cancel?: ToastButton;
  severity: NotificationSeverity;
  showIcon: boolean;
  /** Milliseconds until the toast closes itself, or `Infinity` to require a dismissal. */
  duration: number;
  /** The latest call that showed, repeated or updated this toast. The newest is in front. */
  shown: number;
  /** Calls that still want it on screen. A dismissal from one leaves it up for the others. */
  owners: readonly ToastOwner[];
};

/** Every mounted toast in the order it appeared. One list feeds each window's `Toaster`. */
export const toastsAtom: PrimitiveAtom<readonly ToastState[]> & {
  init: readonly ToastState[];
} = atom<readonly ToastState[]>([]);

/** Windows where the reader is on a toast. Any entry stops the close timers in all of them. */
export const toastHoldsAtom: PrimitiveAtom<readonly string[]> & {
  init: readonly string[];
} = atom<readonly string[]>([]);
