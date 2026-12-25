import { useLayoutEffect, useRef } from 'react';

/** What a message box carries, so that toasts at the bottom of the screen stay clear of it. */
const MESSAGE_BOX = '[data-toast-clear]';

export type ClearanceSize = {
  /** What the toasts take up now. They stay on screen, even when that leaves no room. */
  current: number;
  /** What they can grow to. They only sit below a message box when all of it fits there. */
  full: number;
};

function measure(
  node: HTMLElement,
  { current, full }: ClearanceSize,
  within: HTMLElement | null,
): number {
  const view = node.ownerDocument.defaultView;
  const { left, right, bottom } = node.getBoundingClientRect();
  const floor = bottom + (parseFloat(view?.getComputedStyle(node).bottom ?? '') || 0);
  const screen = view?.visualViewport;
  /** iOS lays its keyboard over the page. Zooming in shrinks the same area, but covers nothing. */
  const keyboard = screen != null && Math.abs(screen.scale - 1) < 0.01;
  const base = keyboard ? Math.min(floor, screen.offsetTop + screen.height) : floor;
  let top = base;
  (within ?? node.ownerDocument).querySelectorAll(MESSAGE_BOX).forEach((box) => {
    const rect = box.getBoundingClientRect();
    const beside = rect.right <= left || rect.left >= right;
    const outside = rect.height === 0 || rect.top >= base || rect.bottom <= 0;
    if (!beside && !outside && base - rect.bottom < full) {
      top = Math.min(top, rect.top);
    }
  });
  const ceiling = within?.getBoundingClientRect().top ?? 0;
  return Math.round(floor - Math.min(base, Math.max(top, ceiling + current)));
}

/**
 * Keeps `--toast-clearance` on a bottom-anchored element at the space that the message box and the
 * phone keyboard take below it. A message box moves with the draft, the route, the sidebar and the
 * keyboard, and no single event covers those, so it is read once a frame while `active`. `within`
 * is the panel the element belongs to, where that is not the whole window. `size` is a function
 * where the element can grow without a render, such as text that wraps in a narrower panel.
 */
export default function useClearance(
  node: HTMLElement | null,
  active: boolean,
  size: ClearanceSize | (() => ClearanceSize),
  within: HTMLElement | null = null,
): void {
  const latest = useRef(size);
  latest.current = size;

  useLayoutEffect(() => {
    const view = node?.ownerDocument.defaultView;
    if (node == null || view == null || !active) {
      return;
    }
    let frame = 0;
    let last: number | undefined;
    const update = () => {
      const held = latest.current;
      const next = measure(node, typeof held === 'function' ? held() : held, within);
      if (next !== last) {
        last = next;
        node.style.setProperty('--toast-clearance', `${next}px`);
      }
      frame = view.requestAnimationFrame(update);
    };
    update();
    return () => view.cancelAnimationFrame(frame);
  }, [node, active, within]);
}
