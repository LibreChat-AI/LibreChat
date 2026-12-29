import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Json } from './json.mts';
import { auditUsage } from './store.mts';
import { Case, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { Gate } from './timeline.mts';
import { DAILY } from './daily.mts';
import { Chat } from './chat.mts';
import { text } from './json.mts';

/**
 * A run asks the model, uses a tool and asks again. Its process dies during the second answer. The
 * first one is finished and paid for, so the person is charged for it, once.
 */
const harness = setup({ redis: true, host: true, limited: true });
const chat = new Chat(harness);
const remote = new Remote(harness);
const TOOL = 'echo_mcp_plain';

const WAYS: Record<string, (agent: string) => Promise<unknown>> = {
  chat: async (agent) => chat.follow(await chat.start(chat.turn(agent, 'Look it up'))),
  completions: (agent) => remote.open('completions', ask('completions', agent, 'Look it up')),
  responses: (agent) => remote.open('responses', ask('responses', agent, 'Look it up')),
  background: (agent) =>
    remote.post('responses', ask('responses', agent, 'Look it up', { background: true })),
  schedule: async (agent) => {
    const token = harness.owner.token;
    const body: Json = {
      name: 'Golden schedule',
      prompt: 'Look it up',
      agent_id: agent,
      cadence: DAILY,
      timezone: 'America/New_York',
      target: 'new',
      enabled: true,
      clientRequestId: 'golden-charged',
    };
    const id = text(await harness.client.expect('/api/schedules', { token, body }), 'id');
    return harness.client.expect(`/api/schedules/${id}/run`, { token, body: {} });
  },
};

for (const [way, start] of Object.entries(WAYS)) {
  test(`${way}: finished model calls are charged when the process dies`, async () => {
    const { provider, server, store, timeline } = harness;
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
    await start(agent);
    await timeline.reached('provider', 'golden-main held');
    await server.killHost();
    const finished = provider.attempts.slice(0, 1);
    hold.open();
    try {
      await store.settled(async () => true);
      assert.deepEqual(auditUsage(finished, await store.fresh('transactions')), []);
    } finally {
      await server.startHost();
    }
  });
}
