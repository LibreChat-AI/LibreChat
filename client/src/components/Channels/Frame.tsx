import type { ReactNode } from 'react';

/**
 * The part of a dialog view that scrolls, inside a flex column with a capped height. It reaches the
 * dialog's sides, so a scrollbar sits in the padding, and its content is as wide as the dialog less
 * that padding: the same distance from both sides, whether a scrollbar takes room or not.
 */
export function Body({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-theme-dialog-x @container -my-1 flex min-h-0 flex-col">
      <div className="min-h-0 overflow-y-auto py-1">
        <div className="ms-theme-dialog-x w-[calc(100cqw-2*var(--theme-dialog-padding-x,1.5rem))]">
          {children}
        </div>
      </div>
    </div>
  );
}

/** A view's actions, under its body so they never scroll away; the dialog's padding lines them up. */
export function Footer({ children }: { children: ReactNode }) {
  return <div className="shrink-0">{children}</div>;
}
