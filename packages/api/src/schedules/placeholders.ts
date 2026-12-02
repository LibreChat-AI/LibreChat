import { PLACEHOLDER, SCHEDULE_PLACEHOLDERS } from 'librechat-data-provider';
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

/**
 * A schedule's prompt with its placeholders filled in for one occurrence. Only the fields
 * `SCHEDULE_PLACEHOLDERS` names are replaced; any other name stays as written, so a prompt
 * that already holds double braces is sent as it was. Values are inserted as text, never
 * read for placeholders again.
 */
export function renderSchedulePrompt(
  prompt: string,
  occurrence: { at: Date; timezone: string; name: string },
): string {
  if (!prompt.includes('{{')) return prompt;
  const filled = values(occurrence.at, occurrence.timezone, occurrence.name);
  return prompt.replace(new RegExp(PLACEHOLDER.source, 'g'), (whole: string, field: string) =>
    KNOWN.has(field) ? filled[field as SchedulePlaceholder] : whole,
  );
}
