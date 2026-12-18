import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Server } from './server.mts';
import { Harness } from './harness.mts';
import { chatCases } from './cases.mts';
import { Client } from './client.mts';
import { at, isRecord } from './json.mts';

/**
 * The same cases with the run's events and state in Redis. They are compared with the recordings
 * made in memory: where a run is kept must not change what it does.
 */
const SETUP = { redis: true };
const harness = new Harness(SETUP);
let other: Server | undefined;
before(
  async () => {
    await harness.start();
    ({ server: other } = await harness.beside(SETUP));
  },
  { timeout: 400_000 },
);
after(
  async () => {
    await other?.stop();
    await harness.stop();
  },
  { timeout: 60_000 },
);

/** Another server of the same installation. */
const second = new Client(() => {
  if (!other) throw new Error('The second server has not started');
  return other.origin;
}, harness.timeline);

chatCases(harness, {
  names: [
    'new',
    'stop-before-first-token',
    'stop',
    'nobody-follows',
    'come-back',
    'steer',
    'queued',
  ],
  settle,
});

/**
 * A decision goes to whichever server the browser reaches. Here the first decision of a run goes to
 * the server that did not start it, and the next one back to the server that did.
 */
chatCases(harness, {
  names: ['approval-approve', 'approval-reject', 'approval-again', 'approval-race', 'question'],
  deciders: [second, harness.client],
  settle,
});

/** Fields MongoDB gets from the schema's defaults, and with Redis only sometimes. */
const DEFAULTS: Record<string, string> = {
  chatProjectId: 'null',
  isArchived: 'false',
  title: '"New Chat"',
  error: 'false',
  model: 'null',
  files: '[]',
  tags: '[]',
};

/**
 * Leaves out the known difference that the last test of this file holds, and what depends on
 * timing with Redis: the notice that tool calls were dispatched is sent beside the other events and
 * can come later, and a reader who arrives just after the start gets a first event made from the
 * run's stored state, without `turn`.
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
      .filter(
        ([key, item]) =>
          key !== 'generationWriteEpoch' &&
          !(key === 'turn' && value.created === true) &&
          DEFAULTS[key] !== JSON.stringify(item),
      )
      .map(([key, item]) => [key, settle(item)]),
  );
}

test('known difference: with Redis a new conversation is stored without its defaults', async () => {
  const conversations = harness.store.db.collection('conversations');
  assert.ok(
    (await conversations.countDocuments({ title: { $exists: false } })) > 0,
    'This difference is gone. Delete this test and `DEFAULTS`.',
  );
});
