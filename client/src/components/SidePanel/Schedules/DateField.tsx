import { Input } from '@librechat/client';
import { Controller } from 'react-hook-form';
import { ONCE_MAX_DAYS } from 'librechat-data-provider';
import type { ScheduleForm } from './form';
import { toDateValue } from './cadence';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The day a one-time schedule runs, in its own zone. */
export default function DateField({
  f,
  id,
  labelledBy,
  describedBy,
}: {
  f: ScheduleForm;
  id: string;
  labelledBy: string;
  describedBy?: string;
}) {
  return (
    <Controller
      name="date"
      control={f.control}
      render={({ field }) => (
        <Input
          {...field}
          id={id}
          type="date"
          className="dark:scheme-dark"
          lang={f.locale}
          min={toDateValue(new Date(), f.values.timezone)}
          max={toDateValue(new Date(Date.now() + ONCE_MAX_DAYS * DAY_MS), f.values.timezone)}
          aria-labelledby={labelledBy}
          aria-invalid={describedBy != null}
          aria-describedby={describedBy}
          data-testid={id}
        />
      )}
    />
  );
}
