import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { A2A, answer, message, state, states } from './a2a.mts';
import { Case, pair } from './harness.mts';
import { at, text } from './json.mts';
import { Gate } from './timeline.mts';

/**
 * A client of an agent over A2A reaches whichever server answers. Here each task starts on one
 * server and goes on, for its client, on the other. The delay leaves time between a stored question
 * and the end of the run that asked it, in which an answer would be refused.
 */
const { harness, second } = pair({ replicated: true, redis: true, drainMs: 500 });
const here = new A2A(harness);
const there = new A2A(harness, second);

function shared(name: string, run: (current: Case) => Promise<void>): void {
  test(name, { timeout: 120_000 }, async () => {
    harness.provider.clear();
    harness.timeline.clear();
    await harness.store.mark();
    await run(new Case(harness));
    assert.deepEqual(harness.provider.unscripted, []);
    assert.deepEqual(harness.provider.left(), []);
  });
}

/** Starts a task without waiting for its answer. */
async function start(agent: string, params: Json): Promise<unknown> {
  const sent = await here.call(agent, 'SendMessage', {
    ...params,
    configuration: { returnImmediately: true },
  });
  return at(sent, 'task');
}

shared(
  'a task is read and followed on another server, and its message starts no other',
  async (run) => {
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half of it'], hold });
    const sent = message('follow', 'Take your time');
    const id = text(await start(agent, sent), 'id');
    await harness.timeline.reached('provider', 'golden-main held');

    const stream = await there.open(agent, 'SubscribeToTask', { id });
    while (answer(stream) !== 'Half of it') await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(state(await there.call(agent, 'GetTask', { id })), 'WORKING');
    const again = await there.open(agent, 'SendStreamingMessage', sent);
    hold.open();
    await Promise.all([stream.ended, again.ended]);

    assert.equal(states(stream).at(-1), 'COMPLETED');
    assert.equal(answer(stream), 'Half of it');
    assert.equal(states(again).at(-1), 'COMPLETED');
    assert.equal(answer(again), 'Half of it');
    assert.equal(harness.provider.attempts.length, 1);
  },
);

shared('a context goes on on another server', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Blue'] }, { text: ['Still blue'] });
  const first = at(await here.call(agent, 'SendMessage', message('one', 'A colour?')), 'task');
  const contextId = text(first, 'contextId');
  const next = await there.call(agent, 'SendMessage', message('two', 'Which?', { contextId }));
  assert.equal(text(next, 'task', 'contextId'), contextId);
  assert.equal(text(next, 'task', 'artifacts', 0, 'parts', 0, 'text'), 'Still blue');
  assert.match(JSON.stringify(harness.provider.attempts[1].messages), /A colour\?.*Blue.*Which\?/);
});

shared(
  'a question ends the stream, and its answer on another server ends the task',
  async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question'] });
    const call = { name: 'ask_user_question', args: { question: 'Which colour?' } };
    run.script('main', { tools: [call] }, { text: ['Blue it is'] });
    const id = text(await start(agent, message('paint', 'Paint it')), 'id');
    const stream = await there.open(agent, 'SubscribeToTask', { id });
    await stream.ended;
    assert.equal(states(stream).at(-1), 'INPUT_REQUIRED');
    const asked = await here.call(agent, 'GetTask', { id });
    assert.equal(text(asked, 'status', 'message', 'parts', 0, 'text'), 'Which colour?');
    const reply = message('colour', 'Blue', { taskId: id });
    const answered = await there.call(agent, 'SendMessage', reply);
    assert.equal(state(at(answered, 'task')), 'COMPLETED');
    const done = await here.call(agent, 'GetTask', { id });
    assert.equal(text(done, 'artifacts', 0, 'parts', 0, 'text'), 'Blue it is');
  },
);

shared('an answer that is sent again does not answer the next question', async (run) => {
  const agent = await run.agent('main', { tools: ['ask_user_question'] });
  const ask = (question: string) => ({
    tools: [{ name: 'ask_user_question', args: { question } }],
  });
  run.script('main', ask('Which colour?'), ask('Which size?'), ask('For whom?'), {
    text: ['Done'],
  });
  const asked = (task: unknown) => text(task, 'status', 'message', 'parts', 0, 'text');
  const id = text(await start(agent, message('order', 'Order it')), 'id');
  assert.equal(asked(await here.poll(agent, id, 'INPUT_REQUIRED')), 'Which colour?');
  const answers = ['Blue', 'Large', 'Me'].map((words) => message(words, words, { taskId: id }));
  const give = async (index: number, server: A2A) =>
    at(await server.call(agent, 'SendMessage', answers[index]), 'task');

  assert.equal(asked(await give(0, there)), 'Which size?');
  assert.equal(asked(await give(1, here)), 'For whom?');
  assert.equal(asked(await give(0, here)), 'For whom?');
  assert.equal(asked(await give(1, there)), 'For whom?');
  assert.equal(state(await give(2, there)), 'COMPLETED');
  assert.equal(harness.provider.attempts.length, 4);
});

shared('a task is canceled on another server, and its run and stream end', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { hold: new Gate() });
  const id = text(await start(agent, message('cancel', 'Take your time')), 'id');
  await harness.timeline.reached('provider', 'golden-main held');
  const stream = await here.open(agent, 'SubscribeToTask', { id });
  await there.call(agent, 'CancelTask', { id });
  await there.poll(agent, id, 'CANCELED');
  await stream.ended;
  assert.equal(states(stream).at(-1), 'CANCELED');
  assert.equal(harness.provider.attempts.at(-1)?.outcome, 'abandoned');
});
