import { afterEach } from 'node:test';
import type { Case, Seen } from './harness.mts';
import type { Turn } from './provider.mts';
import { ask, ENTRIES, received, Remote, ROUTES } from './remote.mts';
import { BLOCKED, UNWANTED } from './config.mts';
import { golden, setup } from './harness.mts';
import { workerCases } from './worker.mts';
import { at, text } from './json.mts';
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

let forget: (() => Promise<unknown>) | undefined;
/** After the comparison: what is stored of a chat loses a memory once it is deleted. */
afterEach(async () => {
  const last = forget;
  forget = undefined;
  await last?.();
});

/** Runs `work` with a memory that was stored before its word was filtered, so saving let it in. */
async function remembering<T>(value: string, work: () => Promise<T>): Promise<T> {
  const { token } = harness.owner;
  const key = 'golden_old_note';
  await harness.client.expect('/api/memories', { token, body: { key, value: 'Paint' } });
  forget = () => harness.client.expect(`/api/memories/${key}`, { method: 'DELETE', token });
  const entries = harness.store.db.collection('memoryentries');
  /* A model is told the day a memory was saved. */
  const updated_at = new Date('2026-01-01');
  const { matchedCount } = await entries.updateOne({ key }, { $set: { value, updated_at } });
  if (matchedCount === 0) throw new Error('The memory was not stored');
  return work();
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

/** A chat turn that pauses for its tool, and goes on once the tool is allowed. */
async function approve(agent: string): Promise<Seen> {
  const started = await chat.start(chat.turn(agent, 'Use the tool'));
  const stream = await chat.follow(started);
  const pending = at((await chat.paused(started)).body, 'pendingAction');
  const resumed = await chat.resume({
    endpoint: 'agents',
    agent_id: agent,
    conversationId: started.conversation,
    generationCreatedAt: started.createdAt,
    actionId: text(pending, 'actionId'),
    decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
  });
  await stream.ended;
  return { resumed, ...received(stream) };
}

/* The model is told what it knows about the person after a pause as well. */
golden(harness, 'worker/memory-after-approval', async (run) => {
  const agent = await run.agent('main', { tools: ['memory', 'guarded_mcp_plain'] });
  run.script(
    'main',
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  return remembering('They like green paint', () => approve(agent));
});

/** An agent that cannot change memories, with a subagent that can and is only loaded once called. */
async function family(run: Case, tools: string[] = []): Promise<{ agent: string; call: Turn }> {
  const child = await run.agent('child', {
    model: 'child',
    description: 'Looks things up',
    instructions: 'Look it up.',
    tools: ['memory', 'echo_mcp_plain'],
  });
  const agent = await run.agent('main', {
    tools,
    subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
  });
  const args = { description: 'Look', subagent_type: child };
  return { agent, call: { tools: [{ name: 'subagent', args }] } };
}

/* What a subagent is told about the person, when it is set up in the middle of a run. */
golden(
  harness,
  'worker/subagent-memory-chat',
  async (run) => {
    const { agent, call } = await family(run);
    run.script('main', call, { text: ['Done'] });
    run.script('child', { text: ['Found it'] });
    return remembering(
      'They like green paint',
      async () => (await chat.run(chat.turn(agent, 'Delegate'))).seen,
    );
  },
  { done: () => chat.idle() },
);

golden(harness, 'worker/subagent-memory-after-approval', async (run) => {
  const { agent, call } = await family(run, ['guarded_mcp_plain']);
  run.script('main', { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] }, call, {
    text: ['Done'],
  });
  run.script('child', { text: ['Found it'] });
  return remembering('They like green paint', () => approve(agent));
});

for (const route of ROUTES) {
  golden(harness, `worker/subagent-memory-${route}`, async (run) => {
    const { agent, call } = await family(run);
    run.script('main', call, { text: ['Done'] });
    run.script('child', { text: ['Found it'] });
    return remembering('They like green paint', async () => ({
      answer: await remote.post(route, ask(route, agent, 'Delegate')),
    }));
  });

  golden(harness, `worker/filtered-subagent-memory-${route}`, async (run) => {
    const { agent, call } = await family(run);
    run.script('main', call, { text: ['Done'] });
    return remembering(`They like ${UNWANTED} paint`, async () => ({
      answer: await remote.post(route, ask(route, agent, 'Delegate')),
    }));
  });
}

/* A run that breaks two rules: which of them the caller is told about. */
for (const route of ROUTES) {
  golden(harness, `worker/blocked-memory-${route}-server-gone`, async (run) => {
    const agent = await run.agent('main', {
      tools: ['memory', 'echo_mcp_gone', 'echo_mcp_plain'],
    });
    const strict = await remote.key({ mcpStrict: true });
    return remembering(`They like ${BLOCKED} paint`, async () => ({
      answer: await remote.post(route, ask(route, agent, 'Hi'), strict),
    }));
  });
}
