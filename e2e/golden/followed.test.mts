import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { Json } from './json.mts';
import type { Stream } from './client.mts';
import { ask, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { at, parse, text } from './json.mts';
import { until } from './ways.mts';

/**
 * A page that has the chat of an API run open gets the answer while it is written, from the stream
 * that web chat uses: first what there is, then each new event, then that the answer is stored.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const timeout = 120_000;
const GUARDED = 'guarded_mcp_plain';
const PLAIN = 'echo_mcp_plain';
const PROTOCOL = { 'X-LibreChat-Generation-Protocol': '2' };

const MODES = ['json', 'stream', 'completions', 'completions stream', 'background'] as const;
type Mode = (typeof MODES)[number];

const own = () => ({ token: harness.owner.token });
const messages = (words: string) =>
  harness.store.db.collection('messages').find({ user: harness.owner.id, text: words }).toArray();

let count = 0;
let over: (() => Promise<unknown>) | undefined;
afterEach(async () => {
  await over?.();
  over = undefined;
  await harness.store.settled(async () => (await active()) === undefined);
});

/** The run that writes into a chat, as the page is told of it. */
async function active(): Promise<{ run: string; conversation: string } | undefined> {
  const reply = await harness.client.expect('/api/agents/chat/active', own());
  const [chat] = Object.entries(Object(at(reply, 'answering')) as Record<string, string[]>);
  return chat && { conversation: chat[0], run: chat[1][0] };
}

/** Opens the chat of a run, as a page does that finds it in `active`. */
async function follow(run: string): Promise<Stream> {
  const path = `/api/agents/chat/stream/${run}?generationProtocolVersion=2&resume=true`;
  const stream = await harness.client.stream(path, { ...own(), headers: PROTOCOL });
  assert.equal(stream.status, 200);
  return stream;
}

const sent = (stream: Stream): string => JSON.stringify(stream.frames);

/** The answer as the page has it: what there was when it came, and each piece since. */
function shown({ frames }: Stream): string {
  const parts = frames.flatMap(({ data }) => [
    ...((at(data, 'resumeState', 'aggregatedContent') ?? []) as Json[]),
    ...((at(data, 'pendingEvents') ?? []) as Json[]).flatMap(
      (frame) => (at(frame, 'data', 'delta', 'content') ?? []) as Json[],
    ),
    ...((at(data, 'data', 'delta', 'content') ?? []) as Json[]),
  ]);
  return parts.map((part) => part?.text ?? part?.think ?? '').join('');
}

const shows = async (stream: Stream, words: string) => {
  try {
    await until(`"${words}"`, async () =>
      shown(stream).includes(words) || sent(stream).includes(words) ? true : undefined,
    );
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} in ${sent(stream)}`);
  }
};

/** The approval ids this page was told the run waits on, from sync or live events. */
function pauses({ frames }: Stream): string[] {
  const ids: string[] = [];
  for (const { data } of frames) {
    if (at(data, 'event') === 'on_pending_action') {
      const id = at(data, 'data', 'actionId');
      if (typeof id === 'string') ids.push(id);
    }
    const fromSync = at(data, 'resumeState', 'pendingAction', 'actionId');
    if (typeof fromSync === 'string') ids.push(fromSync);
    const pending = at(data, 'pendingEvents');
    if (Array.isArray(pending)) {
      for (const frame of pending) {
        if (at(frame, 'event') === 'on_pending_action') {
          const id = at(frame, 'data', 'actionId');
          if (typeof id === 'string') ids.push(id);
        }
      }
    }
  }
  return ids;
}

/** Waits until this page is told the run waits on an approval, other than `previous`. */
async function paused(stream: Stream, previous?: string): Promise<string> {
  try {
    return await until(previous ? 'the next pause' : 'a pause', async () =>
      pauses(stream).find((id) => id !== previous),
    );
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)} in ${sent(stream)}`);
  }
}

async function begin(mode: Mode, guarded: boolean, extra: Json = {}) {
  harness.provider.clear();
  const wait = new Gate();
  const words = `Followed question ${++count}`;
  const run = new Case(harness);
  run.script(
    'main',
    {
      reasoning: 'A first thought.',
      text: ['Before ', 'the tool.'],
      tools: [{ name: guarded ? GUARDED : PLAIN, args: { value: 'one' } }],
    },
    { wait, text: ['After ', 'the tool.'] },
  );
  const agent = await run.agent('main', { tools: [guarded ? GUARDED : PLAIN] });
  const protocol = mode.startsWith('completions') ? 'completions' : 'responses';
  const body = ask(protocol, agent, words, {
    store: true,
    ...(mode.endsWith('stream') && { stream: true }),
    ...(mode === 'background' && { background: true }),
    ...extra,
  });
  const path = `/api/agents/v1/${protocol === 'completions' ? 'chat/completions' : protocol}`;
  const caller = new AbortController();
  const ended = harness.client
    .request(path, { token: harness.owner.key, body }, caller.signal)
    .then(async (reply) => parse(await reply.text()))
    .catch((error: unknown) => {
      if (!caller.signal.aborted) throw error;
    });
  over = () => {
    wait.open();
    return ended;
  };
  return { words, wait, ended, leave: () => caller.abort() };
}

/** Waits until a background response asks its person, and approves what it asks. */
async function approve(response: string): Promise<void> {
  await remote.poll(response, (body) => at(body, 'required_action') != null);
  const review = `/api/agents/responses/${response}/review`;
  const pending = at((await harness.client.send(review, own())).body, 'pendingAction');
  await harness.client.expect(review, {
    ...own(),
    body: {
      actionId: at(pending, 'actionId'),
      decisions: (at(pending, 'payload', 'action_requests') as Json[]).map((request) => ({
        tool_call_id: request.tool_call_id,
        decision: 'approve',
      })),
    },
  });
}

for (const mode of MODES) {
  test(`${mode}: an open chat gets the answer while it is written`, { timeout }, async () => {
    const { words, wait, ended } = await begin(mode, false);
    const { run, conversation } = await until('the chat', active);
    const page = await follow(run);
    for (const part of ['A first thought.', 'Before the tool.', PLAIN]) await shows(page, part);
    const [asked] = await messages(words);
    assert.ok(sent(page).includes(asked.messageId), 'it says which question it answers');
    assert.ok(!shown(page).includes('After'));

    /** A second page comes later and starts from the content that there is. */
    const second = await follow(run);
    await shows(second, 'Before the tool.');
    wait.open();
    await ended;
    for (const each of [page, second]) {
      await each.ended;
      assert.equal(shown(each).split('Before the tool.').length, 2, sent(each));
      const last = each.frames.at(-1)?.data;
      assert.equal(at(last, 'final'), true, sent(each).slice(-1500));
      assert.equal(at(last, 'reconcile'), true);
    }
    const stored = JSON.stringify(
      await harness.client.expect(`/api/messages/${conversation}`, own()),
    );
    for (const part of ['Before the tool.', 'After the tool.']) assert.ok(stored.includes(part));
  });
}

test('an open chat is told that a run stopped by its caller is over', { timeout }, async () => {
  const { ended } = await begin('background', false);
  const { run } = await until('the chat', active);
  const page = await follow(run);
  await shows(page, 'Before the tool.');
  const id = text(await ended, 'id');
  await harness.client.expect(`/api/agents/v1/responses/${id}/cancel`, {
    token: harness.owner.key,
    body: {},
  });
  await page.ended;
  assert.notEqual(page.frames.at(-1)?.event, 'connection lost', sent(page));
  assert.equal(at((await remote.poll(id)).body, 'status'), 'cancelled');
});

for (const mode of ['json', 'completions'] as const) {
  test(`${mode}: an open chat is told that the caller of a run left`, { timeout }, async () => {
    const { leave } = await begin(mode, false);
    const { run } = await until('the chat', active);
    const page = await follow(run);
    await shows(page, 'Before the tool.');
    leave();
    await page.ended;
    assert.notEqual(page.frames.at(-1)?.event, 'connection lost', sent(page));
  });
}

test('an open chat is told what a run asks its person, and of its end', { timeout }, async () => {
  const { words, wait, ended } = await begin('background', true);
  const response = text(await ended, 'id');
  const { run } = await until('the chat', active);
  const page = await follow(run);
  const action = await paused(page);
  await approve(response);
  wait.open();
  await remote.poll(response);
  await page.ended;
  assert.deepEqual(pauses(page), [action], sent(page));
  assert.equal(at(page.frames.at(-1)?.data, 'final'), true, sent(page).slice(-1500));
  assert.equal((await messages(words)).length, 1);
});

test('an open chat gets the answer around each approval', { timeout }, async () => {
  harness.provider.clear();
  const [second, last, hold] = [new Gate(), new Gate(), new Gate()];
  const run = new Case(harness);
  const guarded = (value: string) => ({ tools: [{ name: GUARDED, args: { value } }] });
  run.script(
    'main',
    { reasoning: 'A first thought.', text: ['Before ', 'the first.'], ...guarded('one') },
    { wait: second, text: ['Between ', 'the two.'], ...guarded('two') },
    { wait: last, hold, text: ['After ', 'the second.'] },
  );
  const agent = await run.agent('main', { tools: [GUARDED] });
  const body = ask('responses', agent, `Followed question ${++count}`, {
    store: true,
    background: true,
  });
  const response = text((await remote.post('responses', body)).body, 'id');
  over = async () => {
    for (const gate of [second, last, hold]) gate.open();
    await remote.poll(response);
  };
  const { run: id } = await until('the chat', active);
  const pages = [await follow(id)];

  const first = await paused(pages[0]);
  await remote.poll(response, (reply) => at(reply, 'required_action') != null);
  /** One that comes in the pause, and one that comes when the run goes on. */
  pages.push(await follow(id));
  await shows(pages[1], 'Before the first.');
  assert.equal(await paused(pages[1]), first, sent(pages[1]));
  assert.deepEqual(pauses(pages[0]), [first], sent(pages[0]));
  assert.deepEqual(pauses(pages[1]), [first], sent(pages[1]));
  await approve(response);
  pages.push(await follow(id));
  second.open();
  for (const page of pages) await shows(page, 'Between the two.');
  for (const page of pages) await shows(page, 'plain guarded one');

  const next = await paused(pages[0], first);
  assert.equal(await paused(pages[1], first), next, sent(pages[1]));
  assert.equal(await paused(pages[2], first), next, sent(pages[2]));
  await approve(response);
  last.open();
  for (const page of pages) await shows(page, 'After the second');
  assert.equal(at((await remote.poll(response, () => true)).body, 'status'), 'in_progress');
  hold.open();
  for (const page of pages) {
    await page.ended;
    for (const part of ['A first thought.', 'Before the first.', 'Between the two.', 'After the'])
      assert.equal(shown(page).split(part).length, 2, `${part}: ${shown(page)}`);
    assert.equal(at(page.frames.at(-1)?.data, 'final'), true);
  }
  assert.deepEqual(pauses(pages[0]), [first, next]);
  assert.deepEqual(pauses(pages[1]), [first, next]);
  // A queued decision can still be waiting for its worker when the third page opens.
  const third = pauses(pages[2]);
  assert.deepEqual(third, third[0] === first ? [first, next] : [next], sent(pages[2]));
});

test('an open chat is told that its owner stopped a waiting run', { timeout }, async () => {
  const { ended } = await begin('background', true);
  const response = text(await ended, 'id');
  const { run } = await until('the chat', active);
  const page = await follow(run);
  const action = await paused(page);
  await remote.poll(response, (body) => at(body, 'required_action') != null);
  const jobs = await harness.client.expect('/api/agents/chat/active', own());
  assert.deepEqual(at(jobs, 'stoppableRunIds'), [run]);
  await harness.client.expect(`/api/agents/responses/${response}/cancel`, { ...own(), body: {} });
  await page.ended;
  assert.deepEqual(pauses(page), [action], sent(page));
  assert.equal(at(page.frames.at(-1)?.data, 'final'), true, sent(page).slice(-1500));
  assert.equal(at((await remote.poll(response)).body, 'status'), 'cancelled');
});

test('the owner is offered no stop for a run that has no route for it', { timeout }, async () => {
  await begin('completions', false);
  await until('the chat', active);
  const jobs = await harness.client.expect('/api/agents/chat/active', own());
  assert.equal(at(jobs, 'stoppableRunIds'), undefined);
});
