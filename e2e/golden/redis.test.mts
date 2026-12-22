import { chatCases } from './cases.mts';
import { pair } from './harness.mts';
import { settle } from './redis.mts';
import { isRecord } from './json.mts';

/**
 * The same cases with the run's events and state in Redis. They are compared with the recordings
 * made in memory: where a run is kept must not change what it does.
 */
const { harness, second } = pair({ redis: true });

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
 * A decision goes to whichever server the browser reaches. Here the first decision of a run goes to
 * the server that did not start it, and the next one back to the server that did.
 *
 * The server that started a run keeps an empty slot in the answer that another one leaves out, so
 * the numbers of the steps after a decision differ until the answer is stored.
 */
chatCases(harness, {
  names: ['approval-approve', 'approval-reject', 'approval-again', 'approval-race'],
  deciders: [second, harness.client],
  settle: (value) => unnumbered(settle(value)),
});

/** Leaves out where in the answer a step of the live stream stands. */
function unnumbered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unnumbered);
  if (!isRecord(value)) return value;
  const step = value.event === 'on_run_step' && isRecord(value.data) ? value.data : undefined;
  return Object.fromEntries(
    Object.entries(step ? { ...value, data: { ...step, index: undefined } } : value).map(
      ([key, item]) => [key, unnumbered(item)],
    ),
  );
}
