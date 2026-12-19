import { Label, InfoHoverCard, ESide } from '@librechat/client';
import type { ReactNode } from 'react';
import { cn } from '~/utils';

interface RowProps {
  /** The setting's name, shown on the left. */
  label: ReactNode;
  /** Id of the label element, for the control's `aria-labelledby`. */
  id?: string;
  /** Id of the control the label names, so clicking the label reaches it. */
  htmlFor?: string;
  /** Explanation shown in an Info hovercard beside the label. */
  info?: string;
  /** A short secondary line under the label, such as a current value or a count. */
  description?: ReactNode;
  /** Rendered after the label, outside its accessible name (for example a Beta pill). */
  badge?: ReactNode;
  /** The control, shown on the right. */
  children?: ReactNode;
  /** A slider between the label and the control (its value); on a narrow pane it drops to a
   *  full-width line under them. */
  slider?: ReactNode;
  className?: string;
}

/** One Settings row: label on the left, control on the right. */
export default function Row({
  label,
  id,
  htmlFor,
  info,
  description,
  badge,
  children,
  slider,
  className,
}: RowProps) {
  return (
    <div
      data-row
      className={cn(
        'hover:bg-surface-hover flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg px-2 py-1.5 transition-colors motion-reduce:transition-none',
        slider != null && '@container',
        className,
      )}
    >
      {/* The label never narrows past 8rem: a control that does not fit beside it wraps below */}
      <div className="min-w-32 flex-1">
        <div className="flex items-center gap-1.5">
          <Label variant="row" id={id} htmlFor={htmlFor} className="w-auto min-w-0 break-words">
            {label}
          </Label>
          {badge}
          {info != null && <InfoHoverCard side={ESide.Bottom} icon="info" text={info} />}
        </div>
        {description != null && (
          <div className="text-text-secondary text-xs break-words">{description}</div>
        )}
      </div>
      {slider != null && (
        <div className="order-last flex basis-full @md:order-none @md:basis-36">{slider}</div>
      )}
      {children != null && (
        <div className="ms-auto flex max-w-full shrink-0 items-center gap-2">{children}</div>
      )}
    </div>
  );
}
