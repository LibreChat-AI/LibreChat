import type { ReactNode } from 'react';

/**
 * The part of a dialog view that scrolls, inside a flex column with a capped height. The stable
 * gutter keeps a growing view from shifting sideways, and the padding keeps a focus ring inside.
 */
export function Body({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-2.5 -my-1 min-h-0 scrollbar-gutter-stable overflow-y-auto px-2.5 py-1">
      {children}
    </div>
  );
}

/** A view's actions, under its body so they never scroll away; the same gutter lines them up. */
export function Footer({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-2.5 -my-1 shrink-0 scrollbar-gutter-stable overflow-hidden px-2.5 py-1">
      {children}
    </div>
  );
}
