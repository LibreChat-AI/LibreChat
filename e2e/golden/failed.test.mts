import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Turn } from './provider.mts';
import type { Json } from './json.mts';
import { ask, received, Remote } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';

/**
 * A stored response that fails stays in its conversation, as a failed answer does in web chat: the
 * question, what was written until then, and why it ended. The next turn reads it again.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const timeout = 120_000;
const TOOL = 'echo_mcp_plain';

type Way = 'stream' | 'json' | 'background';

async function start(...turns: Turn[]): Promise<string> {
  harness.provider.clear();
  const run = new Case(harness);
  run.script('main', ...turns);
  return run.agent('main', { tools: [TOOL] });
}

async function put(way: Way, agent: string, question: string, extra: Json = {}): Promise<string> {
  const body = ask('responses', agent, question, {
    store: true,
    ...extra,
    ...(way === 'stream' && { stream: true }),
    ...(way === 'background' && { background: true }),
  });
  if (way !== 'stream') return JSON.stringify((await remote.post('responses', body)).body);
  const token = harness.owner.key;
  const stream = await harness.client.stream('/api/agents/v1/responses', { token, body });
  await stream.ended;
  return JSON.stringify(received(stream));
}

const rows = (conversationId?: unknown) =>
  harness.store.db
    .collection('messages')
    .find({ user: harness.owner.id, ...(conversationId != null && { conversationId }) })
    .sort({ createdAt: 1, _id: 1 })
    .toArray();

async function failed(way: Way, question: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const all = await rows();
    const asked = all.find((row) => row.isCreatedByUser && row.text === question);
    const answer = asked && all.find((row) => row.parentMessageId === asked.messageId);
    if (answer) return answer;
    if (Date.now() > deadline) throw new Error(`${way}: nothing is kept: ${JSON.stringify(all)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

for (const way of ['stream', 'json', 'background'] as const) {
  test(`${way}: a failed answer stays in its conversation`, { timeout }, async () => {
    const agent = await start(
      { text: ['Before'] },
      { text: ['Let me look'], tools: [{ name: TOOL, args: { value: 'one' } }] },
      { refuse: { status: 400, message: 'golden refusal' } },
      { text: ['After'] },
    );
    const first = await remote.post(
      'responses',
      ask('responses', agent, 'First?', { store: true }),
    );
    const question = `Fail ${way}`;
    const said = await put(way, agent, question, {
      previous_response_id: text(first.body, 'id'),
    });
    const answer = await failed(way, question);
    const id = String(answer.messageId);
    if (way === 'background') {
      const end = (await remote.poll(id)).body;
      assert.equal(at(end, 'status'), 'failed');
      assert.match(JSON.stringify(at(end, 'output')), /Let me look/);
    } else assert.match(said, /error/);

    const parts = (answer.content as Json[]).map((part) => part.type);
    assert.deepEqual(parts, ['text', 'tool_call', 'error'], JSON.stringify(answer.content));
    assert.equal(at(answer.content, 0, 'text'), 'Let me look');
    assert.equal(at(answer.content, 1, 'tool_call', 'output') != null, true);
    assert.equal(answer.finish_reason, 'failed');
    const all = await rows(answer.conversationId);
    assert.equal(all.length, 4, 'the first turn and the failed one');

    const read = (await remote.get(`/responses/${id}`)).body;
    assert.equal(at(read, 'status'), 'failed');
    assert.equal(typeof at(read, 'error', 'message'), 'string');

    /* The next turn goes on after it, and the model sees what was asked and written. */
    const next = ask('responses', agent, 'Go on', { store: true, previous_response_id: id });
    assert.equal((await remote.post('responses', next)).status, 200);
    const sent = JSON.stringify(harness.provider.attempts.at(-1)?.messages);
    for (const known of ['First?', 'Before', question, 'Let me look', 'Go on'])
      assert.ok(sent.includes(known), `${known} is missing in ${sent}`);
    assert.ok(!sent.includes('golden refusal'), sent);
  });
}

test('a failed answer that is not stored leaves nothing', { timeout }, async () => {
  const agent = await start({ refuse: { status: 400, message: 'golden refusal' } });
  const before = (await rows()).length;
  const reply = await remote.post('responses', ask('responses', agent, 'Fail', { store: false }));
  assert.notEqual(reply.status, 200);
  assert.equal((await rows()).length, before);
});
