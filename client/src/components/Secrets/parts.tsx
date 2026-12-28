import { useState } from 'react';
import { resolveAppUrl } from 'librechat-data-provider';
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

export function Glyph({ icon: Icon, image }: { icon: LucideIcon; image?: string }) {
  const [failed, setFailed] = useState(false);
  const hasImage = image != null && image !== '' && !failed;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'text-text-secondary flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md',
        /** Behind a picture the same in every theme, as in the list of tools. */
        hasImage ? 'bg-surface-fixed' : 'bg-surface-tertiary',
      )}
    >
      {hasImage ? (
        <img
          src={resolveAppUrl(image)}
          alt=""
          className="size-full object-cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon className="size-3.5" />
      )}
    </span>
  );
}

export const Name = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn('font-mono text-sm font-medium wrap-anywhere', className)}>{children}</span>
);

export const Note = ({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) => (
  <p className="text-text-secondary flex items-start gap-2 text-xs leading-relaxed">
    <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
    <span className="min-w-0 wrap-anywhere">{children}</span>
  </p>
);
