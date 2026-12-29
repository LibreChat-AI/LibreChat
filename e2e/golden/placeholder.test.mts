import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Json } from './json.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { until } from './ways.mts';
import { Chat } from './chat.mts';
import { at } from './json.mts';

/**
 * A page that stops a chat before it knows the id of that chat sends `new`, and the server looks
 * for the run. It means a chat of the page, never a run that somebody started through the API.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const chat = new Chat(harness);
const timeout = 120_000;

/** Runs that wait for the model's first word, to be let go whatever the test found. */
const waiting: { gate: Gate; ended: Promise<unknown> }[] = [];
afterEach(async () => {
  waiting.forEach(({ gate }) => gate.open());
  await Promise.all(waiting.splice(0).map(({ ended }) => ended));
  await harness.store.settled(() => chat.idle());
});

const stop = (fields: Json = {}) =>
  chat.post('/api/agents/chat/abort', { conversationId: 'new', ...fields });

const asked = (count: number) =>
  until(`${count} calls of the model`, async () =>
    harness.provider.attempts.length >= count ? true : undefined,
  );

/** Starts a run through the API, and returns once the model has its question. */
async function begin(run: Case, route: (typeof ROUTES)[number], store: boolean) {
  const gate = new Gate();
  const agent = await run.agent('other', { model: 'other' });
  run.script('other', { wait: gate, text: ['An answer'] });
  const ended = remote.post(route, ask(route, agent, 'A question', { store }));
  waiting.push({ gate, ended: ended.catch(() => undefined) });
  await asked(1);
  return async () => {
    gate.open();
    const { status, body } = await ended;
    assert.equal(status, 200, JSON.stringify(body));
    assert.match(JSON.stringify(body), /An answer/, 'the run went on to its end');
  };
}

for (const route of ROUTES)
  for (const store of [true, false]) {
    const kind = `${route}, ${store ? 'stored' : 'not stored'}`;

    test(`${kind}: stopping a new chat leaves the run of the API alone`, { timeout }, async () => {
      harness.provider.clear();
      const run = new Case(harness);
      const finish = await begin(run, route, store);

      const none = await stop();
      assert.equal(none.status, 404, JSON.stringify(none.body));

      const gate = new Gate();
      run.script('main', { wait: gate, text: ['Never said'] });
      const started = await chat.start(chat.turn(await run.agent('main'), 'Hi'));
      const stream = await chat.follow(started);
      waiting.push({ gate, ended: stream.ended });
      await asked(2);

      const stopped = await stop();
      assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
      assert.equal(at(stopped.body, 'aborted'), started.conversation);
      await finish();
    });
  }
