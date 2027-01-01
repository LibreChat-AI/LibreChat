import type { ReactNode } from 'react';
import { cn } from '~/utils';

/**
 * The part of a dialog view that scrolls, inside a flex column with a capped height. The stable
 * gutter keeps a growing view from shifting sideways, and the padding keeps a focus ring inside.
 */
export function Body({
  children,
  stable = true,
  className,
}: {
  children: ReactNode;
  stable?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        '-mx-2.5 -my-1 min-h-0 overflow-y-auto px-2.5 py-1',
        stable && 'scrollbar-gutter-stable',
        className,
      )}
    >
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
