import { eventFields } from 'librechat-data-provider';
import type { EventFieldValues } from 'librechat-data-provider';
import type { Occurrence } from './occurrence';

type Value = string | number | boolean | string[] | undefined;

/**
 * Where each catalog field is read from an event, as its provider's reader normalized it. A
 * reader is asked only for the fields its event type has, so `review.state` is the state of a
 * review and `check.conclusion` the state of a check suite, never one for the other.
 */
const readers: Readonly<Record<string, (occurrence: Occurrence) => Value>> = {
  repo: ({ repo }) => repo?.name,
  number: ({ item }) => ('number' in item ? item.number : undefined),
  identifier: ({ label }) => label,
  team: ({ team }) => team?.key ?? team?.id,
  actor: ({ actor }) => actor?.login,
  bot: ({ actor }) => actor?.bot,
  'actor.association': ({ actor }) => actor?.association,
  url: ({ url }) => url,
  'review.state': ({ state }) => state,
  'check.conclusion': ({ state }) => state,
  outcome: ({ state }) => state,
  state: ({ state }) => state,
  base: ({ branch }) => branch,
  labels: ({ labels }) => (labels == null ? undefined : [...labels]),
  sha: ({ sha }) => sha,
  title: ({ title }) => title,
  body: ({ text }) => text,
  type: ({ kind }) => kind,
  bytes: ({ bytes }) => bytes,
};

/**
 * An event's values for the fields its type has, by catalog name: what conditions test. A
 * field the event does not fill is left out.
 */
export function fields(occurrence: Occurrence): EventFieldValues {
  const values: EventFieldValues = {};
  for (const { name } of eventFields(occurrence.type)) {
    const value = readers[name]?.(occurrence);
    if (value !== undefined) values[name] = value;
  }
  return values;
}
