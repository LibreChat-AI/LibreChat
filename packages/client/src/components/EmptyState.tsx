import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import { cn } from '~/utils';

export interface EmptyStateProps {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  /** `sm` suits a list in a menu or a narrow panel. */
  size?: 'default' | 'sm';
}

/** Keep actions in the surrounding toolbar so they stay available when the list changes. */
export default function EmptyState({
  icon: Icon,
  title,
  description,
  size = 'default',
}: EmptyStateProps): JSX.Element {
  const small = size === 'sm';
  return (
    <div
      data-empty-state=""
      className={cn(
        'flex w-full min-w-0 flex-1 flex-col items-center justify-center text-center wrap-anywhere',
        small ? 'px-2 py-4' : 'px-4 py-6',
      )}
    >
      <Icon
        className={cn('text-text-tertiary shrink-0', small ? 'mb-2 size-4' : 'mb-3 size-5')}
        aria-hidden={true}
      />
      <p
        className={cn(
          'font-medium',
          small ? 'text-text-secondary text-xs' : 'text-text-primary text-sm',
        )}
      >
        {title}
      </p>
      {description && <p className="text-text-secondary mt-0.5 text-xs">{description}</p>}
    </div>
  );
}
