import type { RefObject } from 'react';

const isUsableTrigger = (element: HTMLElement | null | undefined): element is HTMLElement =>
  element != null &&
  element.isConnected &&
  element.closest('[hidden], [aria-hidden="true"], [data-leave], [role="menu"]:not([data-open])') ==
    null;

/** Restores focus on dialog close to the invoking trigger when still usable, falling back when
 *  its menu or action unmounted, or to the deletion fallback after a project is removed. */
export function restoreDialogFocus(
  event: Event,
  {
    deleted,
    triggerRef,
    fallbackTriggerRef,
    deletedFallbackRef,
  }: {
    deleted: boolean;
    triggerRef?: RefObject<HTMLElement | null>;
    fallbackTriggerRef?: RefObject<HTMLElement | null>;
    deletedFallbackRef?: RefObject<HTMLElement | null>;
  },
): void {
  if (deleted) {
    if (isUsableTrigger(deletedFallbackRef?.current)) {
      event.preventDefault();
      deletedFallbackRef.current.focus();
    }
    return;
  }
  let target: HTMLElement | null = null;
  if (isUsableTrigger(triggerRef?.current)) {
    target = triggerRef.current;
  } else if (isUsableTrigger(fallbackTriggerRef?.current)) {
    target = fallbackTriggerRef.current;
  }
  if (target) {
    event.preventDefault();
    target.focus();
  }
}
