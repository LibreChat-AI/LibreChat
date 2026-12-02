import { useEffect } from 'react';
import * as Ariakit from '@ariakit/react';
import { isHeldEscape } from '~/components/OriginalDialog';

/**
 * Closes an open Ariakit popover on the Escape that an enclosing `OGDialog` held back for it.
 *
 * The dialog answers Escape in the capture phase, before the popover, and marks it handled so that
 * it stays open itself; Ariakit then ignores the handled Escape, so without this the popover stays
 * open too. Like Ariakit, it only acts on an Escape from inside the popover, from its trigger, or
 * from the element it is anchored to (a combobox's input), and `hide` defaults to the store's.
 */
export default function useHeldEscape(
  store: Ariakit.PopoverStore | null | undefined,
  hide?: () => void,
): void {
  const open = Ariakit.useStoreState(store, 'open');
  useEffect(() => {
    if (!open || store == null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !isHeldEscape(event)) return;
      const { target } = event;
      if (!(target instanceof Node)) return;
      const { contentElement, disclosureElement, anchorElement } = store.getState();
      const owners = [contentElement, disclosureElement, anchorElement];
      if (!owners.some((owner) => owner?.contains(target))) return;
      (hide ?? store.hide)();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open, store, hide]);
}
