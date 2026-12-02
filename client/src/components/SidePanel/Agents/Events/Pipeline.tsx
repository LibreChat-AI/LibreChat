import { chipVariants } from '@librechat/client';
import { AlertTriangle, ChevronRight } from 'lucide-react';
import type { StepSummary, Step } from './steps';
import { useLocalize } from '~/hooks';
import { stepTitles } from './steps';
import { cn } from '~/utils';

/**
 * A subscription as the steps an event goes through, one chip per step. Each chip names its
 * step and what it holds, and opens that step: a step that needs the owner shows a warning.
 */
export default function Pipeline({
  name,
  steps,
  source,
  onStep,
}: {
  /** The subscription's name, for the row's accessible label. */
  name: string;
  steps: StepSummary[];
  /** What the source chip shows ahead of its own words: the connection's label. */
  source: React.ReactNode;
  /** Absent, the chips are read only. The chip is handed on, for focus to return to it. */
  onStep?: (step: Step, chip: HTMLButtonElement) => void;
}) {
  const localize = useLocalize();
  return (
    <ol
      data-testid="event-pipeline"
      aria-label={localize('com_ui_events_pipeline', { 0: name })}
      className="mt-1.5 flex flex-wrap items-center gap-1"
    >
      {steps.map((summary, index) => {
        const title = localize(stepTitles[summary.step]);
        const value =
          summary.text === undefined ? localize(summary.key, summary.values) : summary.text;
        const words = (
          <>
            {summary.warning === true && (
              <AlertTriangle className="size-3 shrink-0" aria-hidden="true" />
            )}
            <span className="inline-flex min-w-0 items-center gap-0.5 truncate whitespace-nowrap">
              {summary.step === 'source' ? (
                <>
                  {source}
                  <span aria-hidden="true"> · </span>
                  {value}
                </>
              ) : (
                value
              )}
            </span>
          </>
        );
        const classes = cn(
          chipVariants({ tone: summary.warning === true ? 'warning' : 'outline', size: 'sm' }),
          'max-w-[16rem]',
        );
        // The step's own name is spoken first, then what it holds, so a chip reads as a step.
        return (
          <li key={summary.step} className="flex min-w-0 items-center gap-1">
            {index > 0 && (
              <ChevronRight className="text-text-tertiary size-3 shrink-0" aria-hidden="true" />
            )}
            {onStep ? (
              <button
                type="button"
                data-step={summary.step}
                data-warning={summary.warning === true || undefined}
                title={title}
                onClick={(event) => onStep(summary.step, event.currentTarget)}
                className={cn(
                  classes,
                  'hover:bg-surface-hover focus-visible:ring-ring-primary cursor-pointer focus-visible:ring-2 focus-visible:outline-hidden',
                )}
              >
                <span className="sr-only">{`${title}: `}</span>
                {words}
              </button>
            ) : (
              <span data-step={summary.step} title={title} className={classes}>
                <span className="sr-only">{`${title}: `}</span>
                {words}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}
