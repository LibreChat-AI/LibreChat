/** The browser tells of a focus that a key has moved right after the key. */
const TAB_MS = 500;
/** Somebody who typed this long ago is still writing. */
const TYPING_MS = 1_500;

/**
 * Tells when a frame has taken the focus without the person going there, and gives it back. A click
 * inside the frame is not seen here, but it needs the pointer over the frame, or on a touch screen
 * counts as an action of the person on this page as well.
 */
export function guardFocus(frame: HTMLIFrameElement, onTaken: () => void): () => void {
  let last = document.activeElement;
  let tabbedAt = -Infinity;
  let typedAt = -Infinity;
  let enteredAt = -Infinity;

  const noteFocus = ({ target }: FocusEvent) => {
    if (target instanceof HTMLElement && target !== frame) {
      last = target;
    }
  };
  const noteKey = ({ key }: KeyboardEvent) => {
    if (key === 'Tab') {
      tabbedAt = performance.now();
    } else {
      typedAt = performance.now();
    }
  };
  const enter = () => {
    enteredAt = performance.now();
  };
  const leave = () => {
    enteredAt = -Infinity;
  };
  const isWanted = (): boolean => {
    const now = performance.now();
    return (
      /** A pointer that came before the last key only rests there. */
      enteredAt > Math.max(tabbedAt, typedAt) ||
      now - tabbedAt < TAB_MS ||
      (now - typedAt > TYPING_MS && (navigator.userActivation?.isActive ?? true))
    );
  };
  const check = () => {
    if (document.activeElement !== frame || isWanted()) {
      return;
    }
    if (last instanceof HTMLElement && last.isConnected) {
      last.focus({ preventScroll: true });
    } else {
      frame.blur();
    }
    onTaken();
  };

  document.addEventListener('focusin', noteFocus, true);
  document.addEventListener('keydown', noteKey, true);
  frame.addEventListener('pointerenter', enter);
  frame.addEventListener('pointerleave', leave);
  window.addEventListener('blur', check);
  return () => {
    document.removeEventListener('focusin', noteFocus, true);
    document.removeEventListener('keydown', noteKey, true);
    frame.removeEventListener('pointerenter', enter);
    frame.removeEventListener('pointerleave', leave);
    window.removeEventListener('blur', check);
  };
}
