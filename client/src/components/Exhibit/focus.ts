import type { MouseEvent } from 'react';

/** Whether what had the focus has gone or was switched off, so that the keyboard is nowhere. */
export function hasLostFocus(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || active.matches(':disabled');
}

/**
 * Safari does not focus a button that is clicked, but the area around it. The button takes the
 * focus here, as it has it in other browsers, so that both know where a person was once it goes
 * away. A focus that is anywhere else stays there.
 */
export function focusPressed({ target }: MouseEvent): void {
  const button = target instanceof Element ? target.closest('button') : null;
  const active = document.activeElement;
  if (!button || !active || active === document.body || active === button) {
    return;
  }
  if (active.contains(button)) {
    button.focus({ preventScroll: true });
  }
}
