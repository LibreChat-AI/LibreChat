import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

export const Glyph = ({ icon: Icon }: { icon: LucideIcon }) => (
  <span
    aria-hidden="true"
    className="bg-surface-tertiary text-text-secondary flex size-7 shrink-0 items-center justify-center rounded-md"
  >
    <Icon className="size-3.5" />
  </span>
);

export const Name = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn('font-mono text-sm font-medium wrap-anywhere', className)}>{children}</span>
);

export const Note = ({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) => (
  <p className="text-text-secondary flex items-start gap-2 text-xs leading-relaxed">
    <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
    <span className="min-w-0 wrap-anywhere">{children}</span>
  </p>
);
