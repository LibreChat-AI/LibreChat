import { cn } from '@librechat/client';
import type { ReactElement } from 'react';

/** Fades a scrolling list out where it meets the card. */
export function Fade({ edge }: { edge: 'top' | 'bottom' }): ReactElement {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'ch-fade pointer-events-none absolute start-0 end-2 z-10 h-2',
        edge === 'top' ? 'top-0' : 'bottom-0',
      )}
      data-edge={edge}
    />
  );
}
