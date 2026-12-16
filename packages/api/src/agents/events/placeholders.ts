import {
  PLACEHOLDER_VALUE_MAX,
  PLACEHOLDERS_MAX,
  providerFields,
  eventFields,
  PLACEHOLDER,
} from 'librechat-data-provider';
import type { TTriggerDetailEvent, TTriggerDetail, TTriggerNotice } from 'librechat-data-provider';
import { toDetail, toNotice } from './turn';

/** One event of a turn as a placeholder reads it: its type and what the turn recorded of it. */
interface Told {
  type: string;
  at: number;
  detail?: Omit<TTriggerDetail, 'more'> | TTriggerDetailEvent;
  notice?: TTriggerNotice;
}

/** Control characters and line breaks, which would let a value start a line of its own. */
// eslint-disable-next-line no-control-regex
const BREAKS = /[\u0000-\u001f\u007f\u2028\u2029]+/g;

/** A value as it is placed: on one line, cut to the most one placeholder holds. */
function literal(value: string): string {
  return value.replace(BREAKS, ' ').trim().slice(0, PLACEHOLDER_VALUE_MAX);
}

/**
 * One event's value for a safe field, as text, or `undefined` when the event does not have it
 * or its type does not expose the field. Only the turn's own bounded record of the event is
 * read: the same fields, read again by name, that the conversation keeps of it.
 */
function valueOf(name: string, event: Told): string | undefined {
  const entry = eventFields(event.type).find((candidate) => candidate.name === name);
  if (entry?.safety !== 'safe' || entry.kept == null) return undefined;
  const record: Record<string, unknown> = { ...event.notice, ...event.detail };
  const value = record[entry.kept];
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** The events a turn answers, oldest first: its own, then any its window gathered beside it. */
function events(type: string, occurredAt: number, payload: unknown): Told[] {
  const detail = toDetail(payload);
  if (detail == null) {
    const notice = toNotice(payload);
    return notice == null ? [] : [{ type, at: occurredAt, notice }];
  }
  const { more, ...own } = detail;
  const told: Told[] = [{ type, at: occurredAt, detail: own }];
  const mixed = more?.some((event) => event.number != null || event.item != null) === true;
  for (const event of more ?? []) {
    const at = new Date(event.occurredAt).getTime();
    const detail =
      mixed && event.number == null && event.item == null
        ? { repo: own.repo, number: own.number, item: own.item, ...event }
        : event;
    told.push({ type: event.type, at: Number.isNaN(at) ? 0 : at, detail });
  }
  return told.sort((left, right) => left.at - right.at);
}

/**
 * A subscription's instructions with each placeholder filled in from the event that started
 * the turn: `{{repo}}` becomes the repository's name, and so on, for the safe fields the
 * provider's catalog lists (`providerFields`).
 *
 * - A safe field the event does not have is filled in with nothing.
 * - A text field, which a person outside the deployment wrote, is never filled in: its author
 *   would then be writing the agent's instructions. It is left as written, as saving refuses
 *   it, and the agent reads that text in the fenced event data instead.
 * - A name the catalog does not know is left as written, so instructions that use double
 *   braces for something else read as they did.
 * - A turn the window gathered several events into fills each placeholder with the distinct
 *   values its events have, oldest first, separated by commas: one value for what is the same
 *   across them, such as the repository, and each actor once for who acted.
 *
 * Every value is placed as literal text on one line, cut to `PLACEHOLDER_VALUE_MAX`; nothing in
 * it is read as a placeholder again. At most `PLACEHOLDERS_MAX` placeholders are filled in; any
 * after them are left as written.
 */
export function fill(prompt: string, type: string, occurredAt: number, payload: unknown): string {
  const provider = type.slice(0, Math.max(0, type.indexOf('.')));
  const safe = new Set(
    providerFields(provider)
      .filter((entry) => entry.safety === 'safe' && entry.kept)
      .map((entry) => entry.name),
  );
  if (safe.size === 0 || !prompt.includes('{{')) return prompt;
  const told = events(type, occurredAt, payload);
  let filled = 0;
  return prompt.replace(PLACEHOLDER, (written: string, name: string) => {
    if (!safe.has(name) || filled >= PLACEHOLDERS_MAX) return written;
    filled += 1;
    const values: string[] = [];
    for (const event of told) {
      const value = valueOf(name, event);
      const placed = value == null ? '' : literal(value);
      if (placed !== '' && !values.includes(placed)) values.push(placed);
    }
    return literal(values.join(', '));
  });
}
