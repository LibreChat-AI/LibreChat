import { Controller } from 'react-hook-form';
import { Dropdown, InputNumber } from '@librechat/client';
import { SCHEDULE_MAX_RUNS } from 'librechat-data-provider';
import type { ComponentType, ReactNode } from 'react';
import type { ScheduleForm } from './form';
import { DEFAULT_MAX_RUNS, ENDS_LABELS } from './values';
import { useLocalize } from '~/hooks';
import DateField from './DateField';

/** One control under its title, as the editor around it lays them out. */
export type BoundField = ComponentType<{
  id: string;
  label: string;
  info?: string;
  children: ReactNode;
}>;

/** The first day of a repeating schedule, and what ends it. Only the value that is chosen shows,
 *  so an empty field never has to say what leaving it empty means. */
export default function Bounds({
  f,
  prefix,
  messageId,
  portal = true,
  Field,
}: {
  f: ScheduleForm;
  prefix: string;
  /** Where the editor says what is wrong with the timing. */
  messageId: string;
  portal?: boolean;
  Field: BoundField;
}) {
  const localize = useLocalize();
  const { canStart, endOptions, problemWith } = f.cadence;
  const { ends } = f.values;
  const described = (part: typeof problemWith) => (problemWith === part ? messageId : undefined);
  const labels = {
    start: `${prefix}-start-label`,
    ends: `${prefix}-ends-label`,
    end: `${prefix}-end-label`,
    runs: `${prefix}-runs-label`,
  };
  return (
    <>
      {canStart && (
        <Field
          id={labels.start}
          label={localize('com_ui_schedule_starts')}
          info={localize('com_ui_schedule_starts_hint')}
        >
          <DateField
            f={f}
            id={`${prefix}-start`}
            name="startDate"
            labelledBy={labels.start}
            describedBy={described('start')}
          />
        </Field>
      )}
      {endOptions.length > 1 && (
        <Field id={labels.ends} label={localize('com_ui_schedule_ends_when')}>
          <Controller
            name="ends"
            control={f.control}
            render={({ field }) => (
              <Dropdown
                variant="field"
                sameWidth={true}
                portal={portal}
                value={field.value}
                onChange={f.changeEnds}
                options={endOptions.map((value) => ({
                  value,
                  label: localize(ENDS_LABELS[value]),
                }))}
                aria-labelledby={labels.ends}
                testId={`${prefix}-ends`}
              />
            )}
          />
        </Field>
      )}
      {(ends === 'date' || ends === 'both') && endOptions.length > 1 && (
        <Field id={labels.end} label={localize('com_ui_schedule_ends')}>
          <DateField
            f={f}
            id={`${prefix}-end`}
            name="endDate"
            labelledBy={labels.end}
            describedBy={described('end')}
          />
        </Field>
      )}
      {(ends === 'count' || ends === 'both') && endOptions.length > 1 && (
        <Field
          id={labels.runs}
          label={localize('com_ui_schedule_max_runs')}
          info={localize('com_ui_schedule_max_runs_hint')}
        >
          <Controller
            name="maxRuns"
            control={f.control}
            render={({ field }) => (
              <InputNumber
                variant="field"
                min={1}
                max={SCHEDULE_MAX_RUNS}
                precision={0}
                stepBase={DEFAULT_MAX_RUNS}
                value={field.value}
                onChange={(next) => field.onChange(next == null ? null : Number(next))}
                onBlur={field.onBlur}
                aria-labelledby={labels.runs}
                aria-invalid={problemWith === 'runs'}
                aria-describedby={described('runs')}
                data-testid={`${prefix}-runs`}
              />
            )}
          />
        </Field>
      )}
    </>
  );
}
