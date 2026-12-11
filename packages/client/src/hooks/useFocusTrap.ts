import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A popup open inside the container, or the trigger of one. It answers Escape on its own, so the
 * first Escape closes it and the container stays open (WCAG 2.1.1), as `OGDialog` does. An
 * expanded disclosure declares no popup, so the container still closes on Escape from one.
 */
const POPUP_SELECTOR =
  '[role="menu"], [role="listbox"], [role="combobox"][aria-expanded="true"], [aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]';

/**
 * Whether this Escape belongs to a popup rather than the container. Ariakit hides a popover from a
 * capture listener on the document, and React may re-render before this listener runs, so the
 * popup can already be gone from the page. The target keeps its own ancestors, so it is read
 * rather than whatever is open now.
 */
const belongsToPopup = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest(POPUP_SELECTOR) != null;

export default function useFocusTrap(
  containerRef: RefObject<HTMLElement | null>,
  active: boolean,
  onEscape?: () => void,
): void {
  const onEscapeRef = useRef(onEscape);
  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) {
      return;
    }

    const container = containerRef.current;
    if (!container) {
      return;
    }

    const getFocusableElements = () =>
      Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => !el.closest('[aria-hidden="true"]'),
      );

    // Focus first focusable element on open
    const focusableElements = getFocusableElements();
    if (focusableElements.length > 0) {
      focusableElements[0].focus();
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        /** Only consume Escape when this trap actually acts on it. This
         *  listener is native and sits on the container, so it runs before
         *  every React handler rendered inside it — a trap that swallowed the
         *  key without answering it would leave the host unable to close on
         *  Escape at all, and nothing within able to claim the key either. */
        if (onEscapeRef.current == null || belongsToPopup(e.target)) {
          return;
        }
        e.preventDefault();
        onEscapeRef.current();
        return;
      }

      if (e.key !== 'Tab') {
        return;
      }

      const elements = getFocusableElements();
      if (elements.length === 0) {
        return;
      }

      const first = elements[0];
      const last = elements[elements.length - 1];

      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };

    container.addEventListener('keydown', handleKeyDown);
    return () => container.removeEventListener('keydown', handleKeyDown);
  }, [active, containerRef]);
}
