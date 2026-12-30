import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditUsage } from './store.mts';
import { Case, pair } from './harness.mts';
import { Gate } from './timeline.mts';
import { Chat } from './chat.mts';

/**
 * A run asks the model, uses a tool and asks again. It is stopped during the second answer, on its
 * own server or on another one. The first answer was charged when it ended, and is not again.
 */
const { harness, second } = pair({ redis: true, limited: true });
const chat = new Chat(harness);
const beside = new Chat(harness, second);
const TOOL = 'echo_mcp_plain';
const START = 10_000_000;

/** What the owner has, and what of it is held for runs. */
async function balance(): Promise<{ credits: number; reserved: number; holds: number }> {
  const [record] = await harness.store.db.collection('balances').find().toArray();
  const { tokenCredits, reservedCredits = 0, reservations = [] } = record;
  return { credits: tokenCredits, reserved: reservedCredits, holds: reservations.length };
}

/** What these rows cost, as the balance counts it. */
const cost = (rows: { tokenValue?: number }[]) =>
  rows.reduce((sum, { tokenValue }) => sum - (tokenValue ?? 0), 0);

for (const [where, stopper] of Object.entries({ 'its own': chat, another: beside })) {
  test(`a run stopped on ${where} server is charged once for the call it finished`, async () => {
    const { provider, store, timeline } = harness;
    provider.clear();
    timeline.clear();
    const run = new Case(harness);
    const agent = await run.agent('main', { tools: [TOOL] });
    const hold = new Gate();
    run.script(
      'main',
      { text: ['Let me look'], tools: [{ name: TOOL, args: { value: 'one' } }] },
      { text: ['Half an answer'], hold },
    );
    await store.mark();
    const before = await balance().catch(() => ({ credits: START }));
    const started = await chat.start(chat.turn(agent, 'Look it up'));
    const stream = await chat.follow(started);
    await timeline.reached('provider', 'golden-main held');
    const finished = provider.attempts.slice(0, 1);

    await store.settled(async () => (await store.fresh('transactions')).length > 0);
    const during = await store.fresh('transactions');
    assert.deepEqual(auditUsage(finished, during), []);
    assert.ok(cost(during) > 0);
    const { credits, reserved } = await balance();
    assert.equal(credits, before.credits - cost(during));
    assert.equal(reserved, 0, 'what the call cost is no longer held');

    assert.equal((await stopper.stop(started)).status, 200);
    hold.open();
    await stream.ended;
    await store.settled(() => chat.idle());
    const rows = await store.fresh('transactions');
    assert.deepEqual(auditUsage(finished, rows), []);
    assert.deepEqual([...new Set(rows.map(({ context }) => context))], ['message']);
    assert.deepEqual(await balance(), {
      credits: before.credits - cost(rows),
      reserved: 0,
      holds: 0,
    });
  });
}
