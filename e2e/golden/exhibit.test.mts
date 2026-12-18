import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Client, Reply, Stream } from './client.mts';
import type { ToolUse } from './provider.mts';
import type { Started } from './chat.mts';
import type { Server } from './server.mts';
import type { Json } from './json.mts';
import { Case, Harness } from './harness.mts';
import { at, isRecord, parse, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * A run that saves an artifact waits a moment to learn how the person's browser displays it. Here
 * the run is on one server, and the browser follows it and reports on another. They share
 * MongoDB and Redis, as behind a load balancer.
 */
const SETUP = { redis: true, exhibits: true };
/** The default of `exhibits.tools.displayWaitMs`, and what the rest of a call may take. */
const WAIT_MS = 3_000;
const SLACK_MS = 2_000;

const harness = new Harness(SETUP);
let other: { server: Server; client: Client } | undefined;
before(
  async () => {
    await harness.start();
    other = await harness.beside(SETUP);
  },
  { timeout: 400_000 },
);
after(
  async () => {
    await other?.server.stop();
    await harness.stop();
  },
  { timeout: 60_000 },
);

/** The server that the browser talks to. */
function client(): Client {
  if (!other) throw new Error('The second server has not started');
  return other.client;
}

const create = (title = 'Report'): ToolUse => ({
  name: 'create_artifact',
  args: { title, kind: 'html', files: [{ path: 'index.html', content: '<h1>Report</h1>' }] },
});
const FAULTY = {
  status: 'errors',
  errors: [{ message: 'rows is not defined', path: 'app.js', line: 3 }],
  failedRequests: [],
  violations: [],
  renderId: 'display',
};

async function until<T>(what: string, find: () => T | undefined, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Never came: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const questions = (stream: Stream): unknown[] =>
  stream.frames
    .filter(({ data }) => at(data, 'event') === 'on_artifact_version')
    .map(({ data }) => at(data, 'data'));

/** The steps of the run whose tools have answered, by the name of the tool. */
const finished = (stream: Stream): unknown[] =>
  stream.frames
    .filter(({ data }) => at(data, 'event') === 'on_run_step_completed')
    .map(({ data }) => at(data, 'data', 'result', 'tool_call', 'name'));

const report = (event: unknown, body: Json, token = harness.owner.token): Promise<Reply> =>
  client().send(
    `/api/artifacts/${text(event, 'artifactId')}/versions/${at(event, 'version')}/report`,
    { token, body },
  );
const decline = (event: unknown) => report(event, { declined: true, renderId: text(event, 'ask') });

/** Starts a run whose model calls these tools and then says that it is done. */
async function begin(...tools: ToolUse[]): Promise<{ started: Started; reader: Chat }> {
  harness.provider.clear();
  harness.mcp.clear();
  harness.timeline.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { tools: ['artifact_tools', 'echo_mcp_plain'] });
  run.script('main', { tools }, { text: ['Done'] });
  const reader = new Chat(harness, client());
  return { reader, started: await reader.start(reader.turn(agent, 'Make a report')) };
}

/** What the tool told the model about the display. */
async function told(): Promise<Json[]> {
  const last = await until('the second request to the model', () => harness.provider.attempts[1]);
  return last.messages
    .filter((message) => at(message, 'role') === 'tool')
    .map((message) => parse(String(at(message, 'content'))))
    .map((answer) => at(answer, 'render'))
    .filter(isRecord);
}

test('the model hears of an error that the browser reported to another server', async () => {
  const { started, reader } = await begin(create());
  const stream = await reader.follow(started);
  const event = await until('the question', () => questions(stream)[0]);
  assert.deepEqual(
    { kind: at(event, 'kind'), title: at(event, 'title'), version: at(event, 'version') },
    { kind: 'html', title: 'Report', version: 1 },
  );
  assert.equal((await report(event, FAULTY)).status, 204);
  await stream.ended;
  const [render] = await told();
  assert.equal(render.status, 'errors');
  assert.equal(render.trust, 'untrusted');
  assert.deepEqual(render.errors, FAULTY.errors);
});

test('a closed panel ends the wait, which holds up no other tool of the batch', async () => {
  const { started, reader } = await begin(create(), {
    name: 'echo_mcp_plain',
    args: { value: 'one' },
  });
  const stream = await reader.follow(started);
  const event = await until('the question', () => questions(stream)[0]);
  await until('the answer of the other tool', () =>
    finished(stream).includes('echo_mcp_plain') ? true : undefined,
  );
  assert.ok(!finished(stream).includes('create_artifact'), 'the artifact still waits');
  const asked = Date.now();
  assert.equal((await decline(event)).status, 204);
  await stream.ended;
  const [render] = await told();
  assert.equal(render.status, 'pending');
  assert.equal(render.reason, 'not_open');
  assert.ok(Date.now() - asked < WAIT_MS, 'it did not wait for an answer it already had');
});

test('several artifacts of one batch wait no longer than one, and then claim nothing', async () => {
  const { started, reader } = await begin(create('One'), create('Two'), create('Three'));
  const stream = await reader.follow(started);
  await until('three questions', () => (questions(stream).length === 3 ? true : undefined));
  const asked = Date.now();
  await stream.ended;
  const waited = Date.now() - asked;
  assert.ok(waited < WAIT_MS + SLACK_MS, `waited ${waited} ms`);
  for (const render of await told()) {
    assert.equal(render.status, 'pending');
    assert.equal(render.reason, 'no_answer');
  }
});

test('nobody is asked when nobody follows the run', async () => {
  await begin(create());
  /** The provider otherwise waits for somebody who follows. */
  harness.provider.followed?.open();
  const [render] = await told();
  assert.equal(render.reason, 'no_viewer');
});

test('a stop ends the wait at once and keeps the version', async () => {
  const { started, reader } = await begin(create());
  const stream = await reader.follow(started);
  const event = await until('the question', () => questions(stream)[0]);
  const stopped = Date.now();
  assert.equal((await reader.stop(started)).status, 200);
  await stream.ended;
  assert.ok(Date.now() - stopped < WAIT_MS - 1_000, 'it did not wait until its time was over');
  const saved = await client().send(`/api/artifacts/${text(event, 'artifactId')}`, {
    token: harness.owner.token,
  });
  assert.equal(at(saved.body, 'artifact', 'currentVersion'), 1);
  assert.equal(harness.provider.attempts.length, 1);
});

test('reports that are forged, too large, or from someone else change nothing', async () => {
  const stranger = await harness.register('stranger');
  const { started, reader } = await begin(create());
  const stream = await reader.follow(started);
  const event = await until('the question', () => questions(stream)[0]);
  const replies = await Promise.all([
    report(event, FAULTY, stranger.token),
    report(event, { ...FAULTY, padding: 'x'.repeat(17 * 1024) }),
    report(event, { ...FAULTY, status: 'splendid' }),
    report(event, { declined: true, renderId: 'another-question' }),
  ]);
  assert.deepEqual(
    replies.map(({ status }) => status),
    [404, 413, 400, 204],
  );
  await stream.ended;
  const [render] = await told();
  assert.equal(render.reason, 'no_answer');
});
