import { isCronCadence } from 'librechat-data-provider';
import type {
  TSchedule,
  TScheduleCadence,
  ScheduleFrequency,
  CodeWorkspaceSelection,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { resolveLocalTimezone } from './cadence';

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

export const FORM_ID = 'schedule-form';

export const getDefaultValues = (schedule?: TSchedule, agentId = ''): ScheduleFormValues => {
  const localTimezone = resolveLocalTimezone();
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
  };
  const cadence = schedule.cadence;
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
  'frequency' | 'hour' | 'minute' | 'daysOfWeek' | 'expression'
>;

export const buildCadence = (values: CadenceFormValues): TScheduleCadence => {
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
