import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Model } from './harness.mts';
import type { Json } from './json.mts';
import { Case, setup } from './harness.mts';
import { Remote } from './remote.mts';

/**
 * Some models want back what they thought before they called a tool. A caller of Chat Completions
 * holds the history itself and sends that reasoning along with it.
 */
const harness = setup({ replicated: true });
const remote = new Remote(harness);
const timeout = 120_000;
const TOOL = 'echo_mcp_plain';
const THOUGHT = 'A tool helps.';

async function sent(model: Model, key: string): Promise<Json | undefined> {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', { model, tools: [TOOL] });
  run.script(model, { text: ['It said one'] });
  const call = { id: 'call_1', type: 'function', function: { name: TOOL, arguments: '{}' } };
  const { status, body } = await remote.post('completions', {
    model: agent,
    messages: [
      { role: 'user', content: 'Use the tool' },
      { role: 'assistant', content: null, [key]: THOUGHT, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'call_1', content: 'one' },
      { role: 'user', content: 'What did it say?' },
    ],
  });
  assert.equal(status, 200, JSON.stringify(body));
  const messages = (harness.provider.attempts.at(-1)?.messages ?? []) as Json[];
  return messages.find(({ role }) => role === 'assistant');
}

for (const key of ['reasoning_content', 'reasoning']) {
  test(`a model that wants its reasoning back gets it (${key})`, { timeout }, async () => {
    assert.equal((await sent('thinker', key))?.reasoning_content, THOUGHT);
  });
}

test('another model does not', { timeout }, async () => {
  const message = await sent('main', 'reasoning_content');
  assert.ok(message);
  assert.ok(!JSON.stringify(message).includes(THOUGHT), JSON.stringify(message));
});
