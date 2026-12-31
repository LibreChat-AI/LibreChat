import { Input } from '@librechat/client';
import { Controller } from 'react-hook-form';
import { ONCE_MAX_DAYS } from 'librechat-data-provider';
import type { ScheduleForm } from './form';
import { toDateValue } from './cadence';

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day in the schedule's own zone: the one it runs once on, or the first or last one it
 *  repeats on. */
export default function DateField({
  f,
  id,
  name = 'date',
  labelledBy,
  describedBy,
}: {
  f: ScheduleForm;
  id: string;
  name?: 'date' | 'startDate' | 'endDate';
  labelledBy: string;
  describedBy?: string;
}) {
  return (
    <Controller
      name={name}
      control={f.control}
      render={({ field }) => (
        <Input
          {...field}
          id={id}
          type="date"
          className="dark:scheme-dark"
          lang={f.locale}
          min={toDateValue(new Date(), f.values.timezone)}
          max={
            name === 'date'
              ? toDateValue(new Date(Date.now() + ONCE_MAX_DAYS * DAY_MS), f.values.timezone)
              : undefined
          }
          aria-labelledby={labelledBy}
          aria-invalid={describedBy != null}
          aria-describedby={describedBy}
          data-testid={id}
        />
      )}
    />
  );
}
