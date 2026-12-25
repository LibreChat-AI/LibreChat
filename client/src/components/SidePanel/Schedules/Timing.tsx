import { useMemo } from 'react';
import { Controller } from 'react-hook-form';
import { SCHEDULE_CRON_MAX_LENGTH } from 'librechat-data-provider';
import {
  Button,
  ControlCombobox,
  Input,
  MinutePicker,
  Radio,
  TimePicker,
  TooltipAnchor,
} from '@librechat/client';
import type { ScheduleFrequency } from 'librechat-data-provider';
import type { ScheduleForm } from './form';
import { formatRunInstant, formatScheduleDay, formatScheduleDayNarrow } from './cadence';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { DEFAULT_CRON } from './values';
import { useLocalize } from '~/hooks';
import DateField from './DateField';

/** How often the schedule runs, as one section: the frequency, the few controls it needs,
 *  and a line saying what they add up to. Every row is a title and one control, so none of
 *  them changes height with its value, and the line below is the one place a problem with
 *  the cadence shows. */
export default function Timing({ f, dialog = false }: { f: ScheduleForm; dialog?: boolean }) {
  const localize = useLocalize();
  const {
    control,
    form: { register, setValue },
    locale,
    prefersMeridiem,
    frequencyOptions,
    timezoneItems,
    weekIndexes,
    values: { frequency, hour, minute, timezone },
    cadence,
  } = f;
  const portal = !dialog;

  /** The picker takes its wording as props so the primitive carries no translation keys. */
  const timeLabels = useMemo(
    () => ({
      hour: localize('com_ui_schedule_hour'),
      minute: localize('com_ui_schedule_minute'),
      meridiem: localize('com_ui_schedule_meridiem'),
      am: localize('com_ui_schedule_am'),
      pm: localize('com_ui_schedule_pm'),
    }),
    [localize],
  );

  /** Both labels for every pill, in week order, built once per locale and week start:
   *  inline they cost fourteen `Intl.DateTimeFormat` constructions per keystroke. */
  const weekdayOptions = useMemo(
    () =>
      weekIndexes.map((day) => ({
        day,
        label: formatScheduleDay(day, locale),
        narrow: formatScheduleDayNarrow(day, locale),
      })),
    [locale, weekIndexes],
  );

  const cronProblem = cadence.cronIsValid ? null : localize('com_ui_schedule_cron_invalid');
  /** With no day selected, `buildCadence` substitutes Monday so the maths downstream stays
   *  defined, but describing that substitution would contradict the "pick at least one
   *  day" message, so the summary gives way to the problem. */
  const problem = cronProblem ?? cadence.error;
  const isCron = frequency === 'cron';

  return (
    <Section title={localize('com_ui_schedule_frequency')}>
      <span id="schedule-frequency-label" className="sr-only">
        {localize('com_ui_schedule_frequency')}
      </span>
      <Controller
        name="frequency"
        control={control}
        render={({ field }) => (
          <Radio
            options={frequencyOptions}
            value={field.value}
            onChange={(value) => field.onChange(value as ScheduleFrequency)}
            fullWidth
            // Six segments no longer fit one row in a phone-width page, and a translated
            // label can push even a desktop one over.
            wrap
            // Three and three on a phone, not four and two.
            buttonClassName="max-md:basis-3/10"
            aria-labelledby="schedule-frequency-label"
          />
        )}
      />
      <div className="mt-1">
        <Rows>
          {isCron && (
            <RowHead
              label={localize('com_ui_schedule_cron_expression')}
              info={localize('com_ui_schedule_cron_hint')}
            >
              <div className="w-44 shrink-0 sm:w-52">
                <Input
                  id="schedule-cron"
                  spellCheck={false}
                  autoComplete="off"
                  placeholder={DEFAULT_CRON}
                  maxLength={SCHEDULE_CRON_MAX_LENGTH}
                  aria-label={localize('com_ui_schedule_cron_expression')}
                  aria-invalid={!cadence.cronIsValid || cadence.belowFloor}
                  aria-describedby={problem ? 'schedule-cadence-message' : undefined}
                  data-testid="schedule-cron-input"
                  {...register('expression')}
                />
              </div>
            </RowHead>
          )}
          {frequency === 'weekly' && (
            <div className="pb-3">
              <RowHead id="schedule-days-label" label={localize('com_ui_schedule_days')} />
              {/* Each pill is a toggle button rather than a checkbox because it renders as
                  one, and aria-pressed says so without claiming a form control that is not
                  there. The group is named by the heading above it. */}
              <Controller
                name="daysOfWeek"
                control={control}
                render={({ field }) => (
                  <div role="group" aria-labelledby="schedule-days-label" className="flex gap-1">
                    {weekdayOptions.map(({ day, label, narrow }) => {
                      const selected = field.value.includes(day);
                      return (
                        <TooltipAnchor
                          key={day}
                          description={label}
                          render={
                            <Button
                              type="button"
                              variant={selected ? 'secondary' : 'outline'}
                              size="sm"
                              aria-pressed={selected}
                              aria-label={label}
                              data-testid={`schedule-day-${day}`}
                              className="min-w-0 flex-1"
                              onClick={() =>
                                field.onChange(
                                  selected
                                    ? field.value.filter((value: number) => value !== day)
                                    : [...field.value, day].sort((a, b) => a - b),
                                )
                              }
                            >
                              {narrow}
                            </Button>
                          }
                        />
                      );
                    })}
                  </div>
                )}
              />
            </div>
          )}
          {frequency === 'once' && (
            <RowHead id="schedule-date-label" label={localize('com_ui_date')}>
              <div className="w-44 shrink-0">
                <DateField
                  f={f}
                  id="schedule-date"
                  labelledBy="schedule-date-label"
                  describedBy={problem ? 'schedule-cadence-message' : undefined}
                />
              </div>
            </RowHead>
          )}
          {!isCron && (
            <RowHead
              id="schedule-time-label"
              label={localize(
                frequency === 'hourly'
                  ? 'com_ui_schedule_minutes_past_hour'
                  : 'com_ui_schedule_time',
              )}
            >
              {frequency === 'hourly' ? (
                <Controller
                  name="minute"
                  control={control}
                  render={({ field }) => (
                    <MinutePicker
                      portal={portal}
                      minute={field.value}
                      onChange={field.onChange}
                      label={localize('com_ui_schedule_minute')}
                      labelledBy="schedule-time-label"
                      className="max-w-[8rem]"
                    />
                  )}
                />
              ) : (
                <TimePicker
                  portal={portal}
                  hour={hour}
                  minute={minute}
                  /* One control, so one change: setting hour and minute through separate
                     fields let a half-applied edit submit a time the user never picked. */
                  onChange={(next) => {
                    setValue('hour', next.hour, { shouldDirty: true });
                    setValue('minute', next.minute, { shouldDirty: true });
                  }}
                  labels={timeLabels}
                  labelledBy="schedule-time-label"
                  locale={locale}
                  hour12={prefersMeridiem}
                  className="max-w-[16rem]"
                />
              )}
            </RowHead>
          )}
          <RowHead id="schedule-timezone-label" label={localize('com_ui_schedule_timezone')}>
            <div className="w-44 shrink-0 sm:w-60">
              <Controller
                name="timezone"
                control={control}
                render={({ field }) => (
                  <ControlCombobox
                    selectedValue={field.value}
                    displayValue={field.value}
                    selectPlaceholder={localize('com_ui_schedule_timezone')}
                    searchPlaceholder={localize('com_ui_schedule_timezone_search')}
                    setValue={field.onChange}
                    items={timezoneItems}
                    ariaLabel={localize('com_ui_schedule_timezone')}
                    selectId="schedule-timezone"
                    isCollapsed={false}
                    showCarat={true}
                    placement="bottom-start"
                    portal={portal}
                    matchTriggerWidth={true}
                    variant="field"
                  />
                )}
              />
            </div>
          </RowHead>
          {cadence.canEnd && (
            <RowHead
              id="schedule-end-label"
              label={localize('com_ui_schedule_ends')}
              info={localize('com_ui_schedule_ends_hint')}
            >
              <div className="w-44 shrink-0">
                <DateField
                  f={f}
                  id="schedule-end"
                  name="endDate"
                  labelledBy="schedule-end-label"
                  describedBy={cadence.endError ? 'schedule-cadence-message' : undefined}
                />
              </div>
            </RowHead>
          )}
        </Rows>
      </div>
      <div className="border-border-light mt-1 flex flex-col gap-1 border-t pt-3 text-sm">
        {problem != null ? (
          <p id="schedule-cadence-message" role="alert" className="text-status-error">
            {problem}
          </p>
        ) : (
          <p data-testid="schedule-summary" className="text-text-secondary break-words">
            {cadence.summary}
          </p>
        )}
        {/* Reserved for the three lines a custom expression previews, so typing one never
            moves what is below. */}
        <div className={isCron ? 'min-h-[4.25rem]' : undefined}>
          {cadence.previewRuns.length > 0 && (
            <div data-testid="schedule-preview" className="flex flex-col gap-0.5">
              <p className="text-text-primary text-xs font-medium">
                {localize('com_ui_schedule_next_runs')}
              </p>
              <ul className="text-text-secondary flex flex-col gap-0.5 text-xs">
                {cadence.previewRuns.map((run) => (
                  <li key={run.getTime()}>
                    {formatRunInstant(run, timezone, locale, prefersMeridiem)}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </Section>
  );
}
