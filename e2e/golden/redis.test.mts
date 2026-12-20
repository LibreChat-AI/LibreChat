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
  settle,
});

/**
 * A decision goes to whichever server the browser reaches. Here the first decision of a run goes to
 * the server that did not start it, and the next one back to the server that did.
 *
 * The server that started a run keeps an empty slot in the answer that another one leaves out, so
 * the numbers of the steps after a decision differ until the answer is stored.
 */
chatCases(harness, {
  names: ['approval-approve', 'approval-reject', 'approval-race'],
  deciders: [second, harness.client],
  settle: (value) => unnumbered(settle(value)),
});

/**
 * Known difference: the answer does not say that the first call was approved. That is kept only by
 * the server that took the decision, and another one finishes the run.
 */
chatCases(harness, {
  names: ['approval-again'],
  deciders: [second, harness.client],
  settle: (value) => unapproved(unnumbered(settle(value))),
});

/** Leaves out the approval of the case's first tool call, and of no other. */
function unapproved(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unapproved);
  if (!isRecord(value)) return value;
  const first = value.args === '{"value":"one"}';
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !(first && key === 'approval'))
      .map(([key, item]) => [key, unapproved(item)]),
  );
}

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
