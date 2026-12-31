import {
  localInstant,
  simplifyCron,
  CREATE_SCHEDULE,
  nextRunInstants,
  SCHEDULE_PROMPT_MAX,
  isValidCronExpression,
  cadenceIntervalMinutes,
} from 'librechat-data-provider';
import type { TRepeatingCadence } from 'librechat-data-provider';

/** What a `create_schedule` call asks for, read from its arguments. */
export interface ScheduleRequest {
  name: string;
  prompt: string;
  /** One run this many minutes after the call is allowed. */
  minutes?: number;
  /** One run at this local time, as the model wrote it. */
  at?: string;
  /** Repeated runs. */
  cron?: string;
  /** The first local time a repeated one may run, as the model wrote it. */
  from?: string;
  /** How many runs a repeated one has. */
  maxRuns?: number;
  /** The last local time a repeated one may run, as the model wrote it. */
  until?: string;
  /** Named by the call. Without it the times are in the zone of whoever is asked. */
  timezone?: string;
  /** Whether the runs continue this chat rather than each starting its own. */
  here: boolean;
}

const TEXT_FIELDS = ['at', 'cron', 'from', 'until', 'timezone'] as const;
const FIELDS = new Set<string>([
  'name',
  'prompt',
  'in_minutes',
  'max_runs',
  'where',
  ...TEXT_FIELDS,
]);
/** A zone or an expression has no need to be long, and a longer one would hide what follows. */
const MAX_FIELD_CHARS = 100;

/**
 * Reads the call, or nothing where a person would be shown less than it holds: another tool of
 * this name, a field this does not know, or a value of the wrong kind or longer than the server
 * takes. The arguments are then shown as they are.
 */
export function readScheduleRequest(
  toolName: string,
  args: Record<string, unknown> | undefined,
): ScheduleRequest | undefined {
  if (toolName !== CREATE_SCHEDULE || args == null) return undefined;
  if (Object.keys(args).some((field) => !FIELDS.has(field))) return undefined;
  const { name, prompt, in_minutes: minutes, max_runs: maxRuns, where } = args;
  if (typeof name !== 'string' || typeof prompt !== 'string') return undefined;
  if (prompt.length > SCHEDULE_PROMPT_MAX) return undefined;
  if (where != null && where !== 'new_chat' && where !== 'this_chat') return undefined;
  if (minutes != null && typeof minutes !== 'number') return undefined;
  if (maxRuns != null && typeof maxRuns !== 'number') return undefined;
  const request: ScheduleRequest = { name, prompt, here: where === 'this_chat' };
  if (minutes != null) request.minutes = minutes;
  if (maxRuns != null) request.maxRuns = maxRuns;
  for (const field of TEXT_FIELDS) {
    const value = args[field];
    if (value == null) continue;
    if (typeof value !== 'string' || !/^[ -~]+$/.test(value) || value.length > MAX_FIELD_CHARS) {
      return undefined;
    }
    request[field] = value;
  }
  const times = [request.minutes, request.at, request.cron].filter((time) => time != null);
  const { from, until } = request;
  if ((from != null || until != null || maxRuns != null) && request.cron == null) return undefined;
  return times.length === 1 ? request : undefined;
}

/** How often a repeated schedule runs, for a reader who does not know cron. */
export interface Repetition {
  cadence: TRepeatingCadence;
  /** The next runs: one where the cadence says it all, and a few for any other expression. */
  runs: Date[];
  /** The shortest time between two runs, in minutes. */
  gap: number;
}

/** Reads the expression of a call, or nothing for one that never runs. */
export function readRepetition(
  { cron, from, until, maxRuns = Infinity, timezone }: ScheduleRequest,
  zone: string,
): Repetition | undefined {
  const place = timezone ?? zone;
  if (cron == null || !isValidCronExpression(cron, place)) return undefined;
  const cadence = simplifyCron(cron);
  const at = (time?: string) => (time == null ? null : localInstant(time.replace(' ', 'T'), place));
  const end = at(until);
  const shown = Math.min(cadence.frequency === 'cron' ? 3 : 1, maxRuns);
  return {
    cadence,
    gap: cadenceIntervalMinutes(cadence, place),
    runs: nextRunInstants(cadence, place, shown, at(from) ?? undefined).filter(
      (run) => end == null || run <= end,
    ),
  };
}
