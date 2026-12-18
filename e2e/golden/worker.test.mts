import { golden, setup } from './harness.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import { workerCases } from './worker.mts';
import { BLOCKED } from './config.mts';

/**
 * What a run is refused for once it has started: by the worker of a background response, which is
 * accepted first, and by the checks that each route makes in an order of its own.
 */
const harness = setup({ replicated: true, limited: true, filtered: true });
const remote = new Remote(harness);

workerCases(harness);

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
