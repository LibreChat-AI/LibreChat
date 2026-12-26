import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ask, received, ROUTES } from './remote.mts';
import { Chat, ROOT } from './chat.mts';
import { Case, pair } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/**
 * A server dies in the middle of one run of each kind. Another server of the same installation
 * has to end them, without asking the model again. The times are the ones an installation has.
 */
const { harness, second, log, join } = pair({ redis: true }, { late: true });
const chat = new Chat(harness, second);
const HALF = 'Half an answer';
/** A lease of 10 seconds, 30 seconds of patience, and a look every 15. */
const LIMIT_MS = 60_000;

const token = () => harness.owner.token;
const key = () => harness.owner.key;

/** Waits until what the second server says is `ready`. */
async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + LIMIT_MS + 5_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`Still waiting: ${JSON.stringify(value)}\nThe other server said:\n${log()}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const jobs = () =>
  harness.store.db
    .collection('messages')
    .find({ user: harness.owner.id })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

test('another server ends the runs of one that died', { timeout: 240_000 }, async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  const holds: Gate[] = [];
  /** Starts a run and waits until the first part of its answer is out. */
  async function half<T>(start: () => Promise<T>): Promise<T> {
    const hold = new Gate();
    holds.push(hold);
    harness.timeline.clear();
    run.script('main', { text: [HALF], hold });
    const started = await start();
    await harness.timeline.reached('provider', 'golden-main held');
    return started;
  }

  /*
   * Any server may start a scheduled run or a background response. The second one joins after
   * both, so that they are on the server that dies.
   */
  const schedule = await half(async () => {
    const created = await harness.client.expect('/api/schedules', {
      token: token(),
      body: {
        name: 'Golden schedule',
        prompt: 'What is new?',
        agent_id: agent,
        cadence: { frequency: 'daily', hour: 8, minute: 0 },
        timezone: 'America/New_York',
        target: 'new',
        enabled: true,
        clientRequestId: 'golden-lost',
      },
    });
    const id = text(created, 'id');
    await harness.client.expect(`/api/schedules/${id}/run`, { token: token(), body: {} });
    return id;
  });
  const queued = await half(async () => {
    const body: Json = ask('responses', agent, 'Hi', { background: true, store: true });
    return text(
      await harness.client.expect('/api/agents/v1/responses', { token: key(), body }),
      'id',
    );
  });
  await join();

  const turn = chat.turn(agent, 'A question');
  const { talk, browser } = await half(async () => {
    const talk = await chat.start(turn);
    return { talk, browser: await chat.follow(talk) };
  });
  const api: { ended: Promise<unknown> }[] = [];
  for (const route of ROUTES)
    api.push(
      await half(() =>
        harness.client.stream(
          route === 'responses' ? '/api/agents/v1/responses' : '/api/agents/v1/chat/completions',
          { token: key(), body: ask(route, agent, 'Hi', { stream: true }) },
        ),
      ),
    );
  const asked = harness.provider.attempts.length;
  assert.equal(asked, 5);

  await harness.server.kill();
  const died = Date.now();
  await Promise.all(api.map((stream) => stream.ended));

  await browser.ended;
  const seen = received(browser);
  const told = Date.now() - died;
  assert.ok(told < LIMIT_MS, `the browser was told within a minute, not after ${told} ms`);
  assert.match(JSON.stringify(seen), /run_process_lost/);

  const ended = await until(
    () => second.expect(`/api/schedules/${schedule}`, { token: token() }),
    (body) => ![undefined, 'started'].includes(at(body, 'lastRun', 'status') as string),
  );
  assert.equal(at(ended, 'lastRun', 'status'), 'error');

  const response = await until(
    () => second.expect(`/api/agents/v1/responses/${queued}`, { token: key() }),
    (body) => !['queued', 'in_progress'].includes(text(body, 'status')),
  );
  assert.equal(at(response, 'status'), 'failed');
  const took = Date.now() - died;
  assert.ok(took < LIMIT_MS, `every run was ended within a minute, not after ${took} ms`);

  /* The chat and the scheduled chat keep the part that arrived, and say that they failed. */
  const rows = (await jobs()).filter((row) => row.isCreatedByUser === false);
  const failed = rows.filter((row) => JSON.stringify(row.content).includes('run_process_lost'));
  assert.equal(failed.length, 2, JSON.stringify(rows));
  for (const row of failed) {
    assert.equal(at(row.content, 0, 'text'), HALF);
    assert.equal(row.unfinished, true);
  }

  /* A browser that comes back later is told the same. */
  const late = await chat.follow(talk, true).then(
    async (stream) => {
      await stream.ended;
      return JSON.stringify(received(stream));
    },
    () => 'gone',
  );
  assert.ok(late === 'gone' || late.includes('run_process_lost'), late);

  /* The model was not asked again, and the chat goes on. */
  assert.equal(harness.provider.attempts.length, asked);
  run.script('main', { text: ['Whole'] });
  const reply = await second.send('/api/agents/chat/agents', {
    token: token(),
    headers: { 'X-LibreChat-Generation-Protocol': '2' },
    body: chat.turn(agent, 'Again', {
      conversationId: talk.conversation,
      parentMessageId: String(
        failed.find((row) => row.conversationId === talk.conversation)?.messageId ?? ROOT,
      ),
    }),
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  await until(jobs, (all) => all.some((row) => JSON.stringify(row).includes('Whole')));
  for (const hold of holds) hold.open();
});
