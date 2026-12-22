import { TooltipAnchor } from '@librechat/client';
import { cn } from '~/utils';

const RADIUS = 14;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * How much of an allowance is taken, as a 32px ring that fills toward the limit with a short
 * reading in its middle. It sits beside a header's create button at the same size, so the
 * reason that button turns off at the limit is right next to it. The ring turns amber from
 * 80% and red once full; the full reading is the tooltip and the accessible name.
 */
export default function UsageRing({
  ratio,
  text,
  label,
}: {
  /** Share of the allowance taken, from 0 to 1; anything beyond is shown as full. */
  ratio: number;
  /** The short reading in the middle, such as a count or a percentage. */
  text: string;
  /** The complete reading, for the tooltip and the accessible name. */
  label: string;
}) {
  const safeRatio = Number.isFinite(ratio) ? ratio : 0;
  const filled = Math.min(Math.max(safeRatio, 0), 1);
  const full = filled >= 1;
  const compact = text.length >= 4;
  let stroke = 'stroke-text-primary';
  if (full) {
    stroke = 'stroke-text-destructive';
  } else if (filled >= 0.8) {
    stroke = 'stroke-status-warning';
  }
  return (
    <TooltipAnchor
      description={label}
      side="bottom"
      render={
        /* Focusable so keyboard users reach the same tooltip; the label carries the reading. */
        <span
          role="img"
          tabIndex={0}
          aria-label={label}
          className="focus-visible:ring-text-primary relative flex size-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2"
        >
          <svg
            viewBox="0 0 32 32"
            className="absolute inset-0 size-8 -rotate-90"
            aria-hidden="true"
          >
            <circle
              cx="16"
              cy="16"
              r={RADIUS}
              fill="none"
              strokeWidth="2"
              className="stroke-border-medium"
            />
            <circle
              cx="16"
              cy="16"
              r={RADIUS}
              fill="none"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={CIRCUMFERENCE}
              strokeDashoffset={CIRCUMFERENCE * (1 - filled)}
              className={cn(
                'transition-stroke-dashoffset duration-300 ease-out motion-reduce:transition-none',
                stroke,
              )}
            />
          </svg>
          <span
            dir="ltr"
            aria-hidden="true"
            className={cn(
              'text-3xs relative max-w-full truncate leading-none font-medium tabular-nums',
              compact && 'scale-80 tracking-tighter',
              full ? 'text-text-destructive' : 'text-text-secondary',
            )}
          >
            {text}
          </span>
        </span>
      }
    />
  );
}
