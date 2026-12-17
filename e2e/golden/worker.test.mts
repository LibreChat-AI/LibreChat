import { golden, setup } from './harness.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import { BLOCKED } from './config.mts';
import { text } from './json.mts';

/**
 * What a run is refused for once it has started: by the worker of a background response, which is
 * accepted first, and by the checks that each route makes in an order of its own.
 */
const harness = setup({ replicated: true, limited: true, filtered: true });
const remote = new Remote(harness);

/** Runs `work` while the owner has only `credits` left. */
async function having<T>(credits: number, work: () => Promise<T>): Promise<T> {
  const balances = harness.store.db.collection('balances');
  const set = async (left: number) => {
    const { matchedCount } = await balances.updateMany({}, { $set: { tokenCredits: left } });
    if (matchedCount === 0) throw new Error('The owner has no balance yet');
  };
  await set(credits);
  try {
    return await work();
  } finally {
    await set(10_000_000);
  }
}

golden(harness, 'worker/low-balance', async (run) => {
  const agent = await run.agent('main');
  /* One credit is enough to be accepted and too little for any prompt. */
  return having(1, async () => {
    const body = ask('responses', agent, 'Take your time', { background: true });
    const accepted = await remote.post('responses', body);
    return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
  });
});

golden(harness, 'worker/server-gone-strict', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_gone', 'echo_mcp_plain'] });
  /* A strict key is refused this in the foreground. The worker does not see what is missing. */
  run.script('main', { text: ['Done without it'] });
  const strict = await remote.key({ mcpStrict: true });
  const body = ask('responses', agent, 'Use the tool', { background: true });
  const accepted = await remote.post('responses', body, strict);
  return { accepted, read: await remote.poll(text(accepted.body, 'id'), undefined, strict) };
});

for (const route of ROUTES) {
  golden(harness, `worker/blocked-memory-${route}`, async (run) => {
    const { token } = harness.owner;
    const body = { key: 'golden_note', value: `They like ${BLOCKED} paint` };
    await harness.client.expect('/api/memories', { token, body });
    const agent = await run.agent('main', { tools: ['memory'] });
    const answer = await remote.run({ route, mode: 'stream' }, ask(route, agent, 'Hi'));
    await harness.client.expect('/api/memories/golden_note', { method: 'DELETE', token });
    return { answer };
  });
}
