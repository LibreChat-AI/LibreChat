import type { ReactNode } from 'react';

/** The box itself, drawn apart from what is in it: on the way to the message field it becomes the
 *  box of that. */
export const askFrame: ReactNode = (
  <span
    data-request-part="frame"
    aria-hidden="true"
    className="border-border-light bg-surface-primary-alt border"
  >
    <span data-request-part="ground" className="bg-surface-composer shadow-xs" />
  </span>
);
