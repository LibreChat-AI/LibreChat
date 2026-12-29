import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ask } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Chat } from './chat.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { DAILY } from './daily.mts';

/**
 * Runs that nobody sits in front of, while the process that executes them is away. They wait for it
 * and start once when it is back, or are given up at the end of their time, here after a minute.
 */
const harness = setup({ redis: true, host: true, waits: 1 });
const chat = new Chat(harness);
/** Longer than the tries that a run had before it could wait: eight, within seven seconds. */
const AWAY_MS = 15_000;

const token = () => harness.owner.token;
const key = () => harness.owner.key;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  limitMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline) throw new Error(`Still waiting: ${JSON.stringify(value)}`);
    await pause(250);
  }
}

/** What the scheduler does every few seconds, and here only when a test asks. */
async function tick(): Promise<void> {
  assert.equal((await fetch(harness.server.tick, { method: 'POST' })).status, 204);
}

/** Lets the scheduler record how the runs of a schedule ended. It leaves new ones for later. */
async function settle(id: string): Promise<void> {
  await harness.store.db
    .collection('scheduleruns')
    .updateMany({ scheduleId: id }, { $set: { firedAt: new Date(Date.now() - 180_000) } });
  const reconciled = await fetch(new URL('/reconcile', harness.server.tick), { method: 'POST' });
  assert.equal(reconciled.status, 204);
}

/** A schedule that becomes due once `due` is called. */
async function schedule(agent: string, name: string): Promise<string> {
  const created = await harness.client.expect('/api/schedules', {
    token: token(),
    body: {
      name,
      prompt: `Scheduled: ${name}`,
      agent_id: agent,
      cadence: DAILY,
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: `golden-${name}`,
    },
  });
  return text(created, 'id');
}

async function due(...ids: string[]): Promise<void> {
  await harness.store.db
    .collection('schedules')
    .updateMany({ id: { $in: ids } }, { $set: { nextRunAt: new Date(Date.now() - 1_000) } });
  await tick();
}

const lastRun = async (id: string) =>
  at(await harness.client.expect(`/api/schedules/${id}`, { token: token() }), 'lastRun');

/** The run of a schedule as the history shows it. */
async function shown(id: string) {
  const { body } = await harness.client.send('/api/schedules/runs', { token: token() });
  const runs = at(body, 'runs');
  assert.ok(Array.isArray(runs), JSON.stringify(body));
  return runs.find((run) => at(run, 'scheduleId') === id);
}

async function respond(agent: string, message: string): Promise<string> {
  const queued = await harness.client.expect('/api/agents/v1/responses', {
    token: key(),
    body: ask('responses', agent, message, { background: true, store: true }),
  });
  return text(queued, 'id');
}

const response = (id: string) =>
  harness.client.expect(`/api/agents/v1/responses/${id}`, { token: key() });

const event = (agent: string, id: string) =>
  harness.client.send('/api/agents/v1/events', {
    token: key(),
    headers: { 'Idempotency-Key': id },
    body: {
      mode: 'fire',
      event: { id, type: 'golden.ready', occurredAt: 1, payload: { item: 7 } },
      input: `Event: ${id}`,
      target: { agentId: agent },
    },
  });

/** A chat with an answer, and a message queued behind it. */
async function answered(agent: string) {
  const { started } = await chat.run(chat.turn(agent, 'A colour?'));
  await harness.store.settled(async () => (await harness.store.fresh('messages')).length > 0);
  return {
    conversation: started.conversation,
    queue: async (message: string): Promise<string> => {
      const { reply } = await chat.last(started.conversation);
      const { status, body } = await chat.post('/api/agents/chat/queued-turns/v2', {
        conversationId: started.conversation,
        parentMessageId: reply,
        clientRequestId: randomUUID(),
        text: message,
        expectedPredecessorCreatedAt: started.createdAt,
      });
      assert.equal(status, 202, JSON.stringify(body));
      return text(body, 'receipt', 'queuedTurnId');
    },
  };
}

const waitsIn = (conversation: string) => async () =>
  at((await chat.queue(conversation)).body, 'queuedTurns', 0);

const cancel = (conversation: string, id: string) =>
  harness.client.send(
    `/api/agents/chat/queued-turns/${id}?${new URLSearchParams({ conversationId: conversation })}`,
    { token: token(), method: 'DELETE' },
  );

/** How often the model was asked with this text. */
const asked = (message: string) =>
  harness.provider.attempts.filter((attempt) => JSON.stringify(attempt).includes(message)).length;

test(
  'runs wait while no process takes them, and each starts once',
  { timeout: 240_000 },
  async () => {
    harness.provider.clear();
    const run = new Case(harness);
    const agent = await run.agent('main');
    run.script('main', ...Array.from({ length: 6 }, (_, i) => ({ text: [`Answer ${i}`] })));
    const kept = await answered(agent);
    const taken = await answered(agent);
    const daily = await schedule(agent, 'daily');
    const off = await schedule(agent, 'turned off');
    const old = await run.agent('old');
    const orphan = await schedule(old, 'agent deleted');

    await harness.server.killHost();
    const gone = Date.now();
    await due(daily, off, orphan);
    assert.equal((await event(agent, 'arrived')).status, 202);
    const background = await respond(agent, 'In the background');
    const dropped = await respond(agent, 'Never asked');
    await kept.queue('Sent later');
    const withdrawn = await taken.queue('Taken back');

    for (const { conversation } of [kept, taken]) {
      const turn = await until(waitsIn(conversation), (value) => at(value, 'waiting') === true);
      assert.equal(at(turn, 'status'), 'queued');
    }
    const waiting = await until(
      () => shown(daily),
      (value) => at(value, 'waiting') === true,
    );
    assert.equal(at(waiting, 'status'), 'started');
    assert.equal(at(await response(background), 'status'), 'queued');

    /* What waits can be taken back. */
    assert.equal((await cancel(taken.conversation, withdrawn)).status, 200);
    const cancelled = await harness.client.send(`/api/agents/v1/responses/${dropped}/cancel`, {
      token: key(),
      method: 'POST',
    });
    assert.equal(at(cancelled.body, 'status'), 'cancelled', JSON.stringify(cancelled.body));
    await harness.client.expect(`/api/schedules/${off}`, {
      token: token(),
      method: 'PATCH',
      body: { enabled: false },
    });
    await harness.client.expect(`/api/agents/${old}`, { token: token(), method: 'DELETE' });

    await pause(AWAY_MS - (Date.now() - gone));
    assert.equal(harness.provider.attempts.length, 2, 'only the two chats have asked the model');
    await harness.server.startHost();

    await until(
      () => lastRun(daily),
      (value) => at(value, 'status') === 'success',
    );
    await until(
      () => response(background),
      (value) => at(value, 'status') === 'completed',
    );
    await until(
      async () => asked('Event: arrived') + asked('Sent later'),
      (count) => count >= 2,
    );
    const refused = await until(
      () => shown(orphan),
      (value) => at(value, 'status') !== 'started',
    );
    assert.deepEqual(
      ['status', 'reason', 'conversationId'].map((name) => at(refused, name)),
      ['error', 'no_access', undefined],
    );
    /* Longer than a run waits between two tries by now. */
    await pause(20_000);
    for (const message of ['Scheduled: daily', 'In the background', 'Event: arrived', 'Sent later'])
      assert.equal(asked(message), 1, `${message} was asked ${asked(message)} times`);
    for (const message of [
      'Scheduled: turned off',
      'Scheduled: agent deleted',
      'Never asked',
      'Taken back',
    ])
      assert.equal(asked(message), 0, message);
    assert.equal(at(await shown(daily), 'waiting'), undefined);
  },
);

test('a run that no process takes in time is missed', { timeout: 240_000 }, async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  run.script('main', { text: ['Too late'] });
  const daily = await schedule(agent, 'late');
  await harness.server.killHost();
  await due(daily);
  const background = await respond(agent, 'Too late');

  const missed = await until(
    async () => {
      await settle(daily);
      return shown(daily);
    },
    (value) => at(value, 'status') !== 'started',
    120_000,
  );
  assert.deepEqual(
    ['status', 'reason', 'conversationId'].map((name) => at(missed, name)),
    ['missed', 'not_started', undefined],
  );
  const stored = await harness.client.expect(`/api/schedules/${daily}`, { token: token() });
  assert.deepEqual([at(stored, 'enabled'), at(stored, 'failureCount')], [true, 0]);
  const failed = await until(
    () => response(background),
    (value) => at(value, 'status') !== 'queued',
  );
  assert.deepEqual(
    [at(failed, 'status'), at(failed, 'error', 'code')],
    ['failed', 'not_started_in_time'],
  );

  /* It is over: the process that comes back later does not start it. */
  await harness.server.startHost();
  await pause(5_000);
  const arrived = harness.provider.attempts.map(({ messages }) => messages.at(-1));
  assert.deepEqual(arrived, []);
});

test('an event that waits for a place starts as soon as one frees', async () => {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main');
  const holds = Array.from({ length: 5 }, () => new Gate());
  run.script('main', ...holds.map((hold) => ({ text: ['Done'], hold })));
  const { attempts } = harness.provider;
  const started = async () => attempts.length;
  try {
    /* A person has two places for the runs of events. */
    for (let sent = 1; sent <= holds.length; sent++) {
      assert.ok([200, 202].includes((await event(agent, `line-${sent}`)).status));
      if (sent <= 2) await until(started, (count) => count === sent);
    }
    await pause(3_000);
    assert.equal(attempts.length, 2);

    for (let next = 3; next <= holds.length; next++) {
      holds[next - 3].open();
      /* The regular look at the line comes every ten seconds at most. */
      await until(started, (count) => count === next, 3_000);
    }
  } finally {
    holds.forEach((hold) => hold.open());
  }
});
