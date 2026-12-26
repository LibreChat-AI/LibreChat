import { useLayoutEffect } from 'react';
import * as Ariakit from '@ariakit/react';

/**
 * Shows an Ariakit popover that lives inside a dialog in the browser's top layer. The dialog's
 * content scrolls or clips, which would cut the popover to the dialog's box. Raised, it stays where
 * it is in the DOM, so focus and screen readers still find it, and it has the whole window for
 * room. Without the Popover API it stays within the box.
 *
 * The caller positions it `fixed` and gives its wrapper the `popover-raised` class.
 */
export default function useTopLayer(
  popover: Ariakit.PopoverStore | null | undefined,
  active: boolean,
): void {
  const wrapper = Ariakit.useStoreState(popover, 'popoverElement');
  const mounted = Ariakit.useStoreState(popover, 'mounted');
  useLayoutEffect(() => {
    if (!active || !mounted || !wrapper?.isConnected) return;
    const dialog = wrapper.closest('[role="dialog"], [role="alertdialog"]');
    if (!dialog || typeof wrapper.showPopover !== 'function') return;
    const raise = () => {
      wrapper.setAttribute('popover', 'manual');
      wrapper.showPopover();
    };
    /* A row can open a dialog over this one and keep the popover open. Nothing outside the top
     * layer paints above it, so the popover comes down while focus is in that other dialog. */
    const follow = (event: FocusEvent) => {
      const inside = event.target instanceof Node && dialog.contains(event.target);
      if (inside === wrapper.hasAttribute('popover')) return;
      if (inside) {
        raise();
      } else {
        wrapper.removeAttribute('popover');
      }
      popover?.render();
    };
    raise();
    document.addEventListener('focusin', follow);
    return () => {
      document.removeEventListener('focusin', follow);
      wrapper.removeAttribute('popover');
    };
  }, [active, popover, mounted, wrapper]);
}
