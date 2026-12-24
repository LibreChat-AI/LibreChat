import { TooltipAnchor } from '@librechat/client';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/** With a `label`, the tile names its state to a screen reader and shows the same words on hover
 *  and focus. Without one it is decoration. */
export default function ConnectionTile({
  children,
  color,
  label,
}: {
  children: ReactNode;
  color?: string;
  label?: string;
}) {
  const content = (
    <>
      <span className="border-border-light bg-surface-secondary text-text-primary flex size-10 items-center justify-center rounded-xl border">
        {children}
      </span>
      {color && (
        <span
          aria-hidden="true"
          className={cn(
            'ring-surface-dialog absolute -end-0.5 -bottom-0.5 size-3 rounded-full ring-2',
            color,
          )}
        />
      )}
    </>
  );
  if (!label) {
    return (
      <span aria-hidden="true" className="relative size-10 shrink-0">
        {content}
      </span>
    );
  }
  return (
    <TooltipAnchor
      role="img"
      tabIndex={0}
      aria-label={label}
      description={label}
      className="cursor-default"
      render={
        /** The outline goes inside the edge: a scroll area whose edge the tile touches would cut it. */
        <span className="relative size-10 shrink-0 rounded-xl focus-visible:outline-2 focus-visible:-outline-offset-2" />
      }
    >
      {content}
    </TooltipAnchor>
  );
}
