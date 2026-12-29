import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditUsage } from './store.mts';
import { Case, setup } from './harness.mts';
import { Gate } from './timeline.mts';
import { Chat } from './chat.mts';

/**
 * A run asks the model, uses a tool and asks again. The process that executes it is shut down
 * while the charge for the first answer is still being written, which slow queries make long. The
 * shutdown stops the run, and waits for the charge.
 */
for (const host of [false, true]) {
  const harness = setup({ redis: true, limited: true, queryMs: 300, host });
  const name = host ? 'a process of its own' : 'the web process';

  test(`the charge under way is finished when ${name} is shut down`, async () => {
    const { provider, server, store, timeline } = harness;
    const chat = new Chat(harness);
    const run = new Case(harness);
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    const balance = async () => {
      const [record] = await store.db.collection('balances').find().toArray();
      return record.tokenCredits;
    };
    run.script(
      'main',
      { text: ['Let me look'], tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
      { text: ['Half an answer'], hold: new Gate() },
    );
    await chat.follow(await chat.start(chat.turn(agent, 'Look it up')));
    await timeline.reached('provider', 'golden-main held');
    const before = await balance();
    const asked = Date.now();
    await server.shutDown();
    assert.ok(Date.now() - asked < 9_000, 'it ended by itself');
    const rows = await store.fresh('transactions');
    assert.deepEqual(auditUsage(provider.attempts.slice(0, 1), rows), []);
    const cost = rows.reduce((sum, { tokenValue }) => sum - (tokenValue ?? 0), 0);
    assert.ok(cost > 0);
    assert.deepEqual(
      { before, after: await balance() },
      { before: 10_000_000, after: 10_000_000 - cost },
      'nothing was off the balance at the shutdown, and all of it is after it',
    );
  });
}
