import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';

export interface EmptyStateProps {
  icon: LucideIcon | ComponentType<{ className?: string }>;
  title: string;
  description?: string;
}

/** Keep actions in the surrounding toolbar so they stay available when the list changes. */
export default function EmptyState({
  icon: Icon,
  title,
  description,
}: EmptyStateProps): JSX.Element {
  return (
    <div
      data-empty-state=""
      className="flex w-full min-w-0 flex-1 flex-col items-center justify-center px-4 py-6 text-center wrap-anywhere"
    >
      <Icon className="text-text-tertiary mb-3 size-5 shrink-0" aria-hidden={true} />
      <p className="text-text-primary text-sm font-medium">{title}</p>
      {description && <p className="text-text-secondary mt-0.5 text-xs">{description}</p>}
    </div>
  );
}
