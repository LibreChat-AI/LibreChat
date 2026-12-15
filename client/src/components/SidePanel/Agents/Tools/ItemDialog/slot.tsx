import { createContext, useContext } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';

/** Where a dialog body's own footer action goes, beside the dialog's Done. */
export const FooterSlotContext = createContext<HTMLElement | null>(null);

/** Renders its children at the start of the dialog footer, or nowhere outside one. */
export function FooterAction({ children }: { children: ReactNode }) {
  const slot = useContext(FooterSlotContext);
  return slot ? createPortal(children, slot) : null;
}
