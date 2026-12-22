import type { ReactNode } from 'react';
import { cn } from '~/utils';
export default function ConnectionTile({
  children,
  color,
  label,
}: {
  children: ReactNode;
  color?: string;
  label?: string;
}) {
  return (
    <span
      className="relative size-10 shrink-0"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={!label}
    >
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
    </span>
  );
}
