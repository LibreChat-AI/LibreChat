import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { ENTRIES, Remote, ask } from './remote.mts';
import { Case, setup } from './harness.mts';
import { at, text } from './json.mts';

/** A stored answer shows in its conversation what the subagents of its run did, whichever API
 *  asked for it. */
const harness = setup();
const remote = new Remote(harness);

/** Only Chat Completions lets its caller ask for the results of the tools. */
const cases = ENTRIES.flatMap((entry) =>
  entry.route === 'completions'
    ? [
        { entry, results: false },
        { entry, results: true },
      ]
    : [{ entry, results: false }],
);

for (const { entry, results } of cases) {
  const name = `${entry.route} ${entry.mode}${results ? ' with results' : ''}`;
  test(`${name} stores what a subagent did`, { timeout: 60_000 }, async () => {
    const run = new Case(harness);
    const child = await run.agent('child', {
      model: 'child',
      description: 'Looks things up',
      tools: ['echo_mcp_plain'],
    });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script(
      'main',
      { tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: child } }] },
      { text: ['Done'] },
    );
    run.script(
      'child',
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'deep' } }] },
      { text: ['Found it'] },
    );
    const extra = { store: true, ...(results && { include: ['server_tool_results'] }) };
    await remote.run(entry, ask(entry.route, agent, 'Delegate', extra));

    const rows = harness.store.db.collection('messages');
    const saved = await rows.findOne({ model: agent, isCreatedByUser: false });
    assert.ok(saved);
    const calls = (saved.content as Json[]).filter((part) => at(part, 'type') === 'tool_call');
    assert.equal(calls.length, 1);
    assert.equal(at(calls[0], 'tool_call', 'subagentIdentity', 'subagentAgentId'), child);
    assert.equal(at(calls[0], 'tool_call', 'runStepStatus'), 'completed');
    const steps = JSON.stringify(at(calls[0], 'tool_call', 'subagent_content'));
    assert.match(steps, /plain echo deep/);
    assert.match(steps, /Found it/);

    if (entry.route !== 'completions') return;
    const { body } = await harness.client.send(
      `/api/agents/v1/chat/completions/${text(saved, 'messageId')}`,
      { token: harness.owner.key },
    );
    const { tool_results: read, ...message } = at(body, 'choices', 0, 'message') as Json;
    assert.deepEqual(message, { role: 'assistant', content: 'Done' });
    assert.equal(Array.isArray(read) ? read.length : 0, results ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(body), /plain echo deep/);
  });
}

for (const entry of ENTRIES.filter(({ route }) => route === 'completions')) {
  test(
    `${entry.route} ${entry.mode} stores how a tool call ended`,
    { timeout: 60_000 },
    async () => {
      const run = new Case(harness);
      const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
      run.script(
        'main',
        { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
        { tools: [{ name: 'echo_mcp_plain', args: { value: 5 } }] },
        { text: ['Done'] },
      );
      const extra = { store: true, include: ['server_tool_results'] };
      await remote.run(entry, ask(entry.route, agent, 'Try both', extra));

      const rows = harness.store.db.collection('messages');
      const saved = await rows.findOne({ model: agent, isCreatedByUser: false });
      assert.ok(saved);
      const calls = (saved.content as Json[]).filter((part) => at(part, 'type') === 'tool_call');
      const states = calls.map((part) => at(part, 'tool_call', 'runStepStatus'));
      assert.deepEqual(states, ['completed', 'failed']);

      const { body } = await harness.client.send(
        `/api/agents/v1/chat/completions/${text(saved, 'messageId')}`,
        { token: harness.owner.key },
      );
      const read = at(body, 'choices', 0, 'message', 'tool_results') as Json[];
      assert.deepEqual(
        read.map((result) => Object.keys(result).sort()),
        calls.map(() => ['arguments', 'call_id', 'name', 'output']),
      );
    },
  );
}
