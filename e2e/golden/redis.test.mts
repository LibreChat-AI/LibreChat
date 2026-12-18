import assert from 'node:assert/strict';
import { test } from 'node:test';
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

test('known difference: with Redis a new conversation is stored without its defaults', async () => {
  const conversations = harness.store.db.collection('conversations');
  assert.ok(
    (await conversations.countDocuments({ title: { $exists: false } })) > 0,
    'This difference is gone. Delete this test and `DEFAULTS`.',
  );
});
