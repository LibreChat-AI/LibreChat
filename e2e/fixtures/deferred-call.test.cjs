const assert = require('node:assert/strict');
const test = require('node:test');
const { AIMessage, HumanMessage, ToolMessage } = require('@langchain/core/messages');
const fakeModelHook = require('../setup/fake-model');

const name = 'create_schedule';
const args = { name: 'Digest' };
const human = new HumanMessage(`E2E_DEFERRED_CALL:${JSON.stringify({ name, args })}`);

/** What the stand-in answers to a turn in which it has sent `calls` so far. */
async function answer(calls, toolSchemaTokens = 0) {
  const turn = calls.flatMap((call, i) => [
    new AIMessage({ content: '', tool_calls: [{ ...call, id: `c${i}`, type: 'tool_call' }] }),
    new ToolMessage({ content: `result ${i}`, name: call.name, tool_call_id: `c${i}` }),
  ]);
  const messages = [human, ...turn];
  const agentContexts = new Map([['agent', { toolSchemaTokens }]]);
  const graph = { agentContexts, overrideTestModel() {} };
  fakeModelHook({ Graph: graph }, { messages, agents: [] });
  const said = { text: '', calls: [], input: 0 };
  for await (const { text, message } of graph.overrideModel._streamResponseChunks(messages, {})) {
    said.text += text;
    said.calls.push(...(message.tool_calls ?? []).map((call) => call.name));
    said.input += message.usage_metadata?.input_tokens ?? 0;
  }
  return said;
}

test('answers once its deferred call has a result, sent directly or through call_tool', async () => {
  const search = { name: 'tool_search', args: { query: name } };
  assert.deepEqual((await answer([search])).calls, [name]);
  for (const call of [
    { name, args },
    { name: 'call_tool', args: { name, arguments: JSON.stringify(args) } },
  ]) {
    const { text, calls } = await answer([search, call]);
    assert.equal(text, `E2E ${name}: result 1`);
    assert.deepEqual(calls, []);
  }
});

test('reports the tools it was sent as input, as a provider does', async () => {
  const [without, withTools] = [await answer([]), await answer([], 800)];
  assert.equal(withTools.input - without.input, 800);
});
