import type { ReactElement } from 'react';
import { Progress } from './Progress';
import { cn } from '~/utils';

export interface StepperProps {
  /** Translated step names, in order. */
  steps: string[];
  /** Index of the current step; the ones before it are done. */
  current: number;
  /** Accessible name of the progress bar. */
  label: string;
  /** Read by screen readers after the name of each finished step. */
  done: string;
  className?: string;
}

/** Where a setup in several steps stands: one progress bar over the step names. */
export function Stepper({ steps, current, label, done, className }: StepperProps): ReactElement {
  return (
    <div className={cn('space-y-3', className)}>
      <Progress aria-label={label} value={(current / (steps.length - 1)) * 100} />
      <ol className="flex justify-between gap-1 text-sm">
        {steps.map((step, index) => (
          <li
            key={step}
            aria-current={index === current ? 'step' : undefined}
            className={cn(
              'text-text-primary text-center font-medium transition-opacity duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] first:text-start last:text-end motion-reduce:transition-none',
              index > current && 'opacity-70',
            )}
          >
            {step}
            {index < current && <span className="sr-only">, {done}</span>}
          </li>
        ))}
      </ol>
    </div>
  );
}
