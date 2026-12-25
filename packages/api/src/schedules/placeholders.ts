import { lateMs, PLACEHOLDER, SCHEDULE_PLACEHOLDERS } from 'librechat-data-provider';
import type { SchedulePlaceholder } from 'librechat-data-provider';

const KNOWN = new Set<string>(SCHEDULE_PLACEHOLDERS);

/** Each field's value for one occurrence, in the schedule's timezone, or UTC where it is unknown. */
function values(at: Date, timezone: string, name: string): Record<SchedulePlaceholder, string> {
  const zone = ((): string => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      return timezone;
    } catch {
      return 'UTC';
    }
  })();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'long',
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: parts.weekday,
    schedule: name,
  };
}

/** Tells a late run when it was meant, so that it can judge what is still worth doing. */
function lateNote(at: Date, startedAt: Date, timezone: string): string {
  const late = lateMs(at, startedAt);
  if (late === 0) return '';
  const minutes = Math.round(late / 60_000);
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60];
  const span = [hours > 0 && `${hours} h`, rest > 0 && `${rest} min`].filter(Boolean).join(' ');
  const { date, time } = values(at, timezone, '');
  return `\n\n[This run was planned for ${date} ${time} (${timezone}) and starts ${span} late.]`;
}

/**
 * A schedule's prompt with its placeholders filled in for one occurrence. Only the fields
 * `SCHEDULE_PLACEHOLDERS` names are replaced; any other name stays as written, so a prompt
 * that already holds double braces is sent as it was. Values are inserted as text, never
 * read for placeholders again. With `startedAt`, a run that starts late is told so.
 */
export function renderSchedulePrompt(
  prompt: string,
  occurrence: { at: Date; timezone: string; name: string; startedAt?: Date },
): string {
  const { at, timezone, startedAt } = occurrence;
  const note = startedAt ? lateNote(at, startedAt, timezone) : '';
  if (!prompt.includes('{{')) return prompt + note;
  const filled = values(at, timezone, occurrence.name);
  const text = prompt.replace(
    new RegExp(PLACEHOLDER.source, 'g'),
    (whole: string, field: string) =>
      KNOWN.has(field) ? filled[field as SchedulePlaceholder] : whole,
  );
  return text + note;
}
