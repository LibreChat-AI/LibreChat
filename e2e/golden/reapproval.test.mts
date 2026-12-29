import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Client, Stream } from './client.mts';
import type { Started } from './chat.mts';
import type { Server } from './server.mts';
import { Case, Harness } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/* The delay puts every approval between the saved pause and the end of the run that paused. */
const setup = { redis: true, drainMs: 500, bounded: true, plugins: true };
const harness = new Harness(setup);
let other: { server: Server; client: Client } | undefined;
before(
  async () => {
    await harness.start();
    other = await harness.beside(setup);
  },
  { timeout: 400_000 },
);
after(async () => {
  try {
    await other?.server.stop();
  } finally {
    await harness.stop();
  }
});

async function received(stream: Stream, name: string, find: () => unknown) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = find();
    if (value != null) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`The chat did not send ${name} (stream status ${stream.status})`);
}

function approval(stream: Stream, index: number) {
  return received(stream, `approval ${index + 1}`, () => {
    const frames = stream.frames.filter(({ data }) => at(data, 'event') === 'on_pending_action');
    return at(frames[index]?.data, 'data');
  });
}

async function approve(client: Client, started: Started, agent: string, action: unknown) {
  await client.expect('/api/agents/chat/resume', {
    token: harness.owner.token,
    headers: { 'X-LibreChat-Generation-Protocol': '2' },
    body: {
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(action, 'actionId'),
      decisions: [
        {
          tool_call_id: text(action, 'payload', 'action_requests', 0, 'tool_call_id'),
          decision: 'approve',
        },
      ],
    },
  });
}

function results(message: unknown) {
  const content = at(message, 'content');
  assert.ok(Array.isArray(content), 'The assistant reply has content');
  return content
    .filter((part) => at(part, 'type') === 'tool_call')
    .map((part) => at(part, 'tool_call', 'output'));
}

test(
  'a second approval on the starting replica keeps the first tool result',
  { timeout: 120_000 },
  async () => {
    assert.ok(other);
    const chat = new Chat(harness);
    const run = new Case(harness);
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'two' } }] },
      { text: ['Done'] },
    );
    const started = await chat.start(chat.turn(agent, 'Use the tool twice'));
    const stream = await chat.follow(started);
    try {
      const first = await approval(stream, 0);
      await approve(other.client, started, agent, first);
      const second = await approval(stream, 1);
      assert.notEqual(text(first, 'actionId'), text(second, 'actionId'));
      const reopened = await chat.follow(started, true);
      let state: unknown;
      try {
        state = await received(reopened, 'the resumed stream snapshot', () => {
          const sync = reopened.frames.find(({ data }) => at(data, 'sync') === true);
          return at(sync?.data, 'resumeState');
        });
      } finally {
        reopened.leave();
      }
      await approve(harness.client, started, agent, second);
      await stream.ended;

      const final = stream.frames.find(({ data }) => at(data, 'final') === true);
      const message = at(final?.data, 'responseMessage');
      const stored = await harness.store.db.collection('messages').findOne({
        conversationId: started.conversation,
        messageId: text(message, 'messageId'),
      });
      const expected = ['plain guarded one', 'plain guarded two'];
      assert.deepEqual(
        harness.mcp.toolCalls().map(({ args }) => args),
        [{ value: 'one' }, { value: 'two' }],
      );
      assert.deepEqual(results(message), expected, 'tool results in the final stream frame');
      assert.deepEqual(results(stored), expected, 'tool results in the saved reply');
      assert.equal(text(state, 'pendingAction', 'actionId'), text(second, 'actionId'));
      assert.deepEqual(
        results({ content: at(state, 'aggregatedContent') }),
        ['plain guarded one', undefined],
        'the previous tool result remains visible after reconnecting during the second pause',
      );
    } finally {
      stream.leave();
    }
  },
);

test(
  'a run that another replica resumes keeps to the rules for tools',
  { timeout: 120_000 },
  async () => {
    assert.ok(other);
    harness.mcp.clear();
    const chat = new Chat(harness);
    const run = new Case(harness);
    const agent = await run.agent('main', {
      tools: ['guarded_mcp_plain', 'echo_mcp_plain', 'echo_mcp_parented'],
    });
    const echo = (value: string) => ({ name: 'echo_mcp_plain', args: { value } });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      {
        tools: [
          { name: 'echo_mcp_parented', args: { value: 'policy denies' } },
          echo('hook denies'),
          echo('guard denies'),
          echo('own'),
        ],
      },
      { tools: [echo('hook fails'), echo('guard fails')] },
    );
    const started = await chat.start(chat.turn(agent, 'Use the tools'));
    const stream = await chat.follow(started);
    try {
      await approve(other.client, started, agent, await approval(stream, 0));
      const second = await approval(stream, 1);
      const requests = at(second, 'payload', 'action_requests');
      assert.ok(Array.isArray(requests));
      assert.equal(requests.length, 2, 'both calls whose rule fails are asked about');
      assert.deepEqual(
        harness.mcp.toolCalls().map(({ args }) => at(args, 'value')),
        ['one', 'own'],
      );
    } finally {
      await chat.stop(started);
      stream.leave();
    }
  },
);
