import { CircleSlash } from 'lucide-react';
import type { ReactNode } from 'react';

/** One line under a tool row for a question that ended without an answer. */
export default function Note({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="text-text-secondary my-2 flex max-w-2xl items-start gap-2 text-sm">
      <CircleSlash className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 wrap-anywhere">{children}</p>
    </div>
  );
}
