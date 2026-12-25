import { atom } from 'jotai';
import { toastPositions } from '@librechat/client';
import type { ToastPosition } from '@librechat/client';
import { createStorageAtom } from './jotai-utils';

const storedPosition = createStorageAtom<string>('notificationPosition', 'top-center');

/** Where toasts appear. Anything unrecognized in storage falls back to the top center. */
export const notificationPositionAtom = atom(
  (get): ToastPosition => {
    const stored = get(storedPosition);
    return toastPositions.find((position) => position === stored) ?? 'top-center';
  },
  (_get, set, position: ToastPosition) => set(storedPosition, position),
);
