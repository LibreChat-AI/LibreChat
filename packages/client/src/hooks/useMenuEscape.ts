import { useCallback } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type * as Ariakit from '@ariakit/react';

type EscapeEvent = KeyboardEvent | ReactKeyboardEvent<Element>;

/**
 * Returns a `hideOnEscape` handler for an Ariakit `Menu` that closes its whole menu tree on Escape
 * exactly once.
 *
 * Ariakit answers Escape twice: it hides the menu tree at once, and the `Hovercard` base of every
 * menu hides it again two animation frames later, without checking whether the menu was reopened
 * in between. Reopening the menu from the keyboard inside those frames (Escape, then Enter on the
 * trigger) lets that stale hide close it again. The handler hides the tree itself and reports the
 * key as unhandled to Ariakit, which keeps the immediate hide and never schedules the deferred one.
 * `hideOnEscape` keeps its Ariakit meaning: `false`, or a callback returning `false`, leaves the
 * menu open.
 */
export default function useMenuEscape(
  store: Ariakit.MenuStore | null | undefined,
  hideOnEscape: Ariakit.MenuProps['hideOnEscape'] = true,
): (event: EscapeEvent) => false {
  return useCallback(
    (event: EscapeEvent): false => {
      const hides = typeof hideOnEscape === 'function' ? hideOnEscape(event) : hideOnEscape;
      if (hides !== false) {
        store?.hideAll();
      }
      return false;
    },
    [hideOnEscape, store],
  );
}
