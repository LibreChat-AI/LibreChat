/** Whether what had the focus has gone or was switched off, so that the keyboard is nowhere. */
export function hasLostFocus(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || active.matches(':disabled');
}
