import { isCronCadence, isOnceCadence, localInstant } from 'librechat-data-provider';
import type {
  TSchedule,
  TScheduleCadence,
  ScheduleFrequency,
  CodeWorkspaceSelection,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { resolveLocalTimezone, toDateValue } from './cadence';

export type ScheduleFormValues = {
  name: string;
  prompt: string;
  agent_id: string;
  targetConversationId: string;
  /** `''` means unscoped; the picker has no null option of its own. */
  chatProjectId: string;
  codeWorkspaces: CodeWorkspaceSelection[] | null;
  frequency: ScheduleFrequency;
  hour: number;
  minute: number;
  daysOfWeek: number[];
  /** The day of a one-time run, as `YYYY-MM-DD` in the schedule's zone. */
  date: string;
  /** The last day a repeating schedule runs, in its zone; `''` means it has none. */
  endDate: string;
  /** Only read when `frequency` is `cron`; held across a switch away and back so a
   *  user who tries a preset does not lose the expression they typed. */
  expression: string;
  timezone: string;
  /** Run only while every MCP server the agent uses is ready. */
  mcpStrict: boolean;
};

export const FREQUENCY_LABELS: Record<ScheduleFrequency, TranslationKeys> = {
  hourly: 'com_ui_schedule_hourly',
  daily: 'com_ui_schedule_daily',
  weekdays: 'com_ui_schedule_weekdays',
  weekly: 'com_ui_schedule_weekly',
  cron: 'com_ui_schedule_cron',
  once: 'com_ui_schedule_once',
};

/** Every weekday at 09:00: a recognisable starting point to edit rather than an
 *  empty field the user has to guess the field order from. */
export const DEFAULT_CRON = '0 9 * * 1-5';

/** Mirrors the server's default weekly day (Monday) when a weekly cadence carries no
 *  days, so a new weekly schedule opens on the same day an API-created one fires. */
export const DEFAULT_WEEKLY_DAYS = [1];

/** Enough previewed occurrences to show the SHAPE of a cadence (that `0 9,17 * * 1-5`
 *  fires twice a day), which a single row cannot. Kept small deliberately so the
 *  schedule's next occurrences remain easy to scan in the dialog. */
export const PREVIEW_RUN_COUNT = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

export const FORM_ID = 'schedule-form';

export const getDefaultValues = (schedule?: TSchedule, agentId = ''): ScheduleFormValues => {
  const localTimezone = resolveLocalTimezone();
  /** Tomorrow, so that the default time of day is still ahead. */
  const date = toDateValue(new Date(Date.now() + DAY_MS), localTimezone);
  if (!schedule) {
    return {
      name: '',
      prompt: '',
      agent_id: agentId,
      targetConversationId: '',
      chatProjectId: '',
      codeWorkspaces: null,
      frequency: 'daily',
      hour: 9,
      minute: 0,
      daysOfWeek: DEFAULT_WEEKLY_DAYS,
      date,
      endDate: '',
      expression: DEFAULT_CRON,
      timezone: localTimezone,
      mcpStrict: false,
    };
  }
  const identity = {
    name: schedule.name,
    prompt: schedule.prompt,
    agent_id: schedule.agent_id,
    targetConversationId: schedule.targetConversationId ?? '',
    chatProjectId: schedule.chatProjectId ?? '',
    codeWorkspaces: schedule.codeWorkspaces ?? null,
    // A stored row always has one; the fallback only covers a legacy row written
    // before the field existed, which would otherwise render an empty picker.
    timezone: schedule.timezone || localTimezone,
    mcpStrict: schedule.mcpStrict === true,
    date,
    endDate:
      schedule.endsAt == null
        ? ''
        : toDateValue(new Date(schedule.endsAt), schedule.timezone || localTimezone),
  };
  const cadence = schedule.cadence;
  if (isOnceCadence(cadence)) {
    const at = new Date(cadence.at);
    const [hour, minute] = at
      .toLocaleTimeString('sv-SE', { timeZone: identity.timezone })
      .split(':')
      .map(Number);
    return {
      ...identity,
      frequency: 'once',
      date: toDateValue(at, identity.timezone),
      hour,
      minute,
      daysOfWeek: DEFAULT_WEEKLY_DAYS,
      expression: DEFAULT_CRON,
    };
  }
  if (isCronCadence(cadence)) {
    // A cron row carries no hour or minute of its own, so the structured pickers keep
    // their defaults: switching away from Custom then lands on a sensible time rather
    // than on whatever the expression's first field happened to be.
    return {
      ...identity,
      frequency: 'cron',
      hour: 9,
      minute: 0,
      daysOfWeek: DEFAULT_WEEKLY_DAYS,
      expression: cadence.expression,
    };
  }
  return {
    ...identity,
    frequency: cadence.frequency,
    hour: cadence.hour,
    minute: cadence.minute,
    daysOfWeek: cadence.daysOfWeek?.length
      ? [...cadence.daysOfWeek].sort((a, b) => a - b)
      : DEFAULT_WEEKLY_DAYS,
    expression: DEFAULT_CRON,
  };
};

type CadenceFormValues = Pick<
  ScheduleFormValues,
  'frequency' | 'hour' | 'minute' | 'daysOfWeek' | 'expression' | 'date' | 'timezone'
>;

const pad = (value: number): string => String(value).padStart(2, '0');

/** The end of the chosen day, so that a run on that day still happens. Null where none is chosen. */
export const buildEnd = ({
  endDate,
  timezone,
}: Pick<ScheduleFormValues, 'endDate' | 'timezone'>): string | null =>
  endDate === '' ? null : (localInstant(`${endDate}T23:59`, timezone)?.toISOString() ?? null);

/** Null only for a one-time schedule whose date is missing or not a real one. */
export const buildCadence = (values: CadenceFormValues): TScheduleCadence | null => {
  if (values.frequency === 'once') {
    const at = localInstant(
      `${values.date}T${pad(values.hour)}:${pad(values.minute)}`,
      values.timezone,
    );
    return at && { frequency: 'once', at: at.toISOString() };
  }
  if (values.frequency === 'cron') {
    return { frequency: 'cron', expression: values.expression.trim() };
  }
  if (values.frequency === 'hourly') {
    return { frequency: 'hourly', hour: 0, minute: values.minute };
  }
  if (values.frequency === 'weekly') {
    return {
      frequency: 'weekly',
      hour: values.hour,
      minute: values.minute,
      daysOfWeek: values.daysOfWeek.length
        ? [...values.daysOfWeek].sort((a, b) => a - b)
        : DEFAULT_WEEKLY_DAYS,
    };
  }
  return { frequency: values.frequency, hour: values.hour, minute: values.minute };
};
