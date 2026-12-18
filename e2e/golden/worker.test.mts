import { golden, setup } from './harness.mts';
import { ask, ENTRIES, Remote, ROUTES } from './remote.mts';
import { BLOCKED, UNWANTED } from './config.mts';
import { workerCases } from './worker.mts';
import { Chat } from './chat.mts';

/**
 * What a run is refused for once it has started: by the worker of a background response, which is
 * accepted first, and by the checks that each route makes in an order of its own.
 */
const harness = setup({ replicated: true, limited: true, filtered: true });
const remote = new Remote(harness);
const chat = new Chat(harness);

workerCases(harness);

for (const { route, mode } of ENTRIES) {
  golden(
    harness,
    `worker/blocked-memory-${route}${mode === 'json' ? '-json' : ''}`,
    async (run) => {
      const { token } = harness.owner;
      const body = { key: 'golden_note', value: `They like ${BLOCKED} paint` };
      await harness.client.expect('/api/memories', { token, body });
      const agent = await run.agent('main', { tools: ['memory'] });
      const answer = await remote.run({ route, mode }, ask(route, agent, 'Hi'));
      await harness.client.expect('/api/memories/golden_note', { method: 'DELETE', token });
      return { answer };
    },
  );
}

/** Runs `work` with a memory that was stored before its word was filtered, so saving let it in. */
async function remembering<T>(value: string, work: () => Promise<T>): Promise<T> {
  const { token } = harness.owner;
  const key = 'golden_old_note';
  await harness.client.expect('/api/memories', { token, body: { key, value: 'Paint' } });
  try {
    const entries = harness.store.db.collection('memoryentries');
    const { matchedCount } = await entries.updateOne({ key }, { $set: { value } });
    if (matchedCount === 0) throw new Error('The memory was not stored');
    return await work();
  } finally {
    await harness.client.expect(`/api/memories/${key}`, { method: 'DELETE', token });
  }
}

for (const route of ROUTES) {
  golden(harness, `worker/filtered-memory-${route}`, async (run) => {
    const agent = await run.agent('main', { tools: ['memory'] });
    return remembering(`They like ${UNWANTED} paint`, async () => ({
      answer: await remote.run({ route, mode: 'stream' }, ask(route, agent, 'Hi')),
    }));
  });
}

/* Only a run that has read the memory can be refused for its word: the balance comes before it. */
for (const route of ROUTES) {
  golden(harness, `worker/filtered-memory-${route}-empty-balance`, async (run) => {
    const agent = await run.agent('main', { tools: ['memory'] });
    return remembering(`They like ${UNWANTED} paint`, async () => {
      await harness.store.balance(0);
      try {
        return { answer: await remote.post(route, ask(route, agent, 'Hi')) };
      } finally {
        await harness.store.balance(10_000_000);
      }
    });
  });
}

golden(
  harness,
  'worker/filtered-memory-chat',
  async (run) => {
    const agent = await run.agent('main', { tools: ['memory'] });
    return remembering(`They like ${UNWANTED} paint`, async () => {
      const { seen } = await chat.run(chat.turn(agent, 'Hi'));
      return seen;
    });
  },
  { done: () => chat.idle() },
);
