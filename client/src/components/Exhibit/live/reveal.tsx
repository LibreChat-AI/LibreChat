import { splitHidden } from 'librechat-data-provider';
import type { ReactNode } from 'react';

/** Text that somebody else wrote and a person decides about, with everything hidden made visible. */
export default function reveal(text: string): ReactNode {
  return splitHidden(text).map((part, index) =>
    part.isHidden ? (
      <span
        key={index}
        className="border-status-warning-border bg-status-warning-subtle text-status-warning mx-0.5 rounded border px-1"
      >
        {part.text}
      </span>
    ) : (
      part.text
    ),
  );
}
