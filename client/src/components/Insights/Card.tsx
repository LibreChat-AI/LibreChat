import { useId } from 'react';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

/**
 * One dashboard card: a title, a line saying what it shows, a control at the top right, and
 * an optional footer. The description replaces help icons, so a reader never has to hover to
 * learn what a number means. It clips to its radius, so a table bleeding to its edges keeps
 * row fills inside the rounded corners.
 */
export default function Card({
  title,
  description,
  action,
  footer,
  children,
  className,
  actionClassName,
}: {
  title: string;
  description?: string;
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
            className="text-text-primary min-w-0 flex-1 truncate text-sm font-semibold"
          >
            {title}
          </h2>
          {action != null && (
            <div className={cn('flex shrink-0 items-center gap-3', actionClassName)}>{action}</div>
          )}
        </div>
        {description != null && <p className="text-text-secondary text-xs">{description}</p>}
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
