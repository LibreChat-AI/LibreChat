import { at, isRecord } from './json.mts';

/** Events that are sent beside the others, so with Redis they can come a step later. */
const BESIDE = ['on_tool_calls_dispatched', 'on_token_usage', 'on_steer_updated'];

/**
 * The steps of an agent that a child agent called. They keep their own order, but with Redis one
 * can overtake a step of the child that called it.
 */
const isNested = (item: unknown): boolean => Number(at(item, 'data', 'data', 'depth')) > 1;

/** Leaves out what depends on timing with Redis, and the field `countFenced` looks at. */
export function settle(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(settle);
    const kind = (item: unknown) =>
      isNested(item) ? BESIDE.length : BESIDE.indexOf(String(at(item, 'data', 'event')));
    return [-1, ...BESIDE.keys(), BESIDE.length].flatMap((wanted) =>
      items.filter((item) => kind(item) === wanted),
    );
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'generationWriteEpoch')
      .map(([key, item]) => [key, settle(item)]),
  );
}

/**
 * How many stored rows carry `generationWriteEpoch`. Only with Redis can another server take a run
 * over, so only then does a row note which run may still write to it.
 */
export function countFenced(rows: unknown[]): number {
  return rows.filter((row) => Number.isSafeInteger(at(row, 'generationWriteEpoch'))).length;
}

/** What the stored message of a user has beyond the turn. */
const STORED = new Set([
  'createdAt',
  'endpoint',
  'error',
  'expiredAt',
  'isTemporary',
  'model',
  'tokenCount',
  'unfinished',
  'updatedAt',
  'user',
]);

/**
 * Accepts both forms of a run's first event. Mostly a browser gets the one the run sent, and for an
 * edited reply that holds the stored message of the user. The event is noted on the job just before
 * the server has it to send, and a browser that joins in between gets it built again from the job,
 * which keeps only the turn. No client reads the stored fields there: a rerun keeps the message it
 * already shows, and the last event of the run brings the fields, where they are still compared.
 */
export function eitherFirst(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(eitherFirst);
  if (!isRecord(value)) return value;
  if (value.created === true && isRecord(value.message)) {
    const turn = Object.entries(value.message).filter(([key]) => !STORED.has(key));
    return { ...value, message: Object.fromEntries(turn) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, eitherFirst(item)]));
}
