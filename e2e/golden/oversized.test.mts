import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Code made a file that the sandbox did not keep: what a later copy of it tells the model. */
const harness = setup({ replicated: true, code: true, exhibits: true });
const chat = new Chat(harness);
const TOOLS = ['execute_code', 'artifact_tools', 'guarded_mcp_plain'];

const make = { name: 'bash_tool', args: { command: 'make # E2E_TOO_LARGE:big.bin' } };
const guarded = { name: 'guarded_mcp_plain', args: { value: 'yes' } };
const copy = {
  name: 'create_artifact',
  args: {
    title: 'Big',
    kind: 'html',
    from_workspace: [{ path: '/mnt/data/big.bin', as: 'big.bin' }],
  },
};

/** What the last tool told the model. */
const told = (): string => String(at(harness.provider.attempts.at(-1)?.messages.at(-1), 'content'));

async function begin(): Promise<{ current: Case; agent: string }> {
  harness.provider.clear();
  const current = new Case(harness);
  return { current, agent: await current.agent('main', { tools: TOOLS }) };
}

async function approve(agent: string, body: Json): Promise<void> {
  const started = await chat.start(body);
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  const requests = at(pending, 'payload', 'action_requests');
  assert.ok(Array.isArray(requests));
  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: requests.map((request) => ({
      tool_call_id: text(request, 'tool_call_id'),
      decision: 'approve',
    })),
  });
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  await stream.ended;
}

test('after an approval, a copy of a file that was too large says why it may be missing', async () => {
  const { current, agent } = await begin();
  current.script(
    'main',
    { tools: [make] },
    { tools: [guarded] },
    { tools: [copy] },
    { text: ['Done'] },
  );
  await approve(agent, chat.turn(agent, 'Make it'));
  assert.match(told(), /file_not_found.*over the size limit.*not kept/);
});
