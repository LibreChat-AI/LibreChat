import { useId } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/** Clip edge-to-edge tables to the rounded corners of the card. */
export default function Card({
  title,
  hint,
  action,
  footer,
  children,
  className,
  actionClassName,
}: {
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  /** For a control that takes its own row below the title in a narrow card, such as a search
   *  field. */
  actionClassName?: string;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        'border-chart-widget-stroke bg-chart-widget-surface flex min-w-0 flex-col overflow-hidden rounded-xl border',
        className,
      )}
    >
      <div className="px-4 pt-3 @xl/insights:px-5 @xl/insights:pt-4">
        <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-2">
          <h2
            id={headingId}
            className={cn(
              'text-text-primary min-w-0 truncate text-sm font-semibold',
              !hint && 'flex-1',
            )}
          >
            {title}
          </h2>
          {hint != null && <div className="flex flex-1 items-center">{hint}</div>}
          {action != null && (
            <div className={cn('flex shrink-0 items-center gap-3', actionClassName)}>{action}</div>
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-4 pt-3 pb-4 @xl/insights:px-5 @xl/insights:pt-4 @xl/insights:pb-5">
        {children}
      </div>
      {footer != null && (
        <div className="border-chart-widget-stroke border-t px-4 py-3 text-sm @xl/insights:px-5">
          {footer}
        </div>
      )}
    </section>
  );
}

/** What a card shows when the period holds nothing for it. */
export function Quiet({ children }: { children: ReactNode }) {
  return (
    <p className="text-text-secondary flex min-h-28 flex-1 items-center justify-center text-center text-sm">
      {children}
    </p>
  );
}
