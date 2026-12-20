import { chatCases } from './cases.mts';
import { setup } from './harness.mts';
import { at, isRecord } from './json.mts';

/**
 * The same cases with the run's events and state in Redis. They are compared with the recordings
 * made in memory: where a run is kept must not change what it does.
 */
const harness = setup({ redis: true });

chatCases(harness, {
  names: [
    'new',
    'stop-before-first-token',
    'stop',
    'nobody-follows',
    'come-back',
    'regenerate',
    'edit-reply',
    'continued',
    'approval-approve',
    'approval-reject',
    'question',
    'steer',
    'queued',
  ],
  settle: (value) => eitherFirst(settle(value)),
});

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
function eitherFirst(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(eitherFirst);
  if (!isRecord(value)) return value;
  if (value.created === true && isRecord(value.message)) {
    const turn = Object.entries(value.message).filter(([key]) => !STORED.has(key));
    return { ...value, message: Object.fromEntries(turn) };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, eitherFirst(item)]));
}

/**
 * Leaves out what depends on timing with Redis: the notice that tool calls were dispatched is sent
 * beside the other events and can come later.
 */
function settle(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(settle);
    const notice = (item: unknown) => at(item, 'data', 'event') === 'on_tool_calls_dispatched';
    return [...items.filter((item) => !notice(item)), ...items.filter(notice)];
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'generationWriteEpoch')
      .map(([key, item]) => [key, settle(item)]),
  );
}
