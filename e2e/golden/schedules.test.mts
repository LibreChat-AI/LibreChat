import { golden as record, setup } from './harness.mts';
import type { Case, Seen } from './harness.mts';
import type { Turn } from './provider.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** Schedules: an agent runs because it is time, or because its owner asks for a run now. */
const harness = setup();
const chat = new Chat(harness);

function send(path: string, body?: Record<string, unknown>) {
  return harness.client.send(`/api/schedules${path}`, { token: harness.owner.token, body });
}

/** Creates a schedule, starts it one of the two ways and waits until its run is over. */
async function run(current: Case, way: 'due' | 'now', ...turns: Turn[]): Promise<Seen> {
  const agent = await current.agent('main', { tools: ['echo_mcp_bound', 'echo_mcp_parented'] });
  current.script('main', ...turns);
  const created = await send('', {
    name: 'Golden schedule',
    prompt: 'What is new?',
    agent_id: agent,
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    clientRequestId: `golden-${way}-${turns.length}`,
  });
  const id = text(created.body, 'id');
  const started = way === 'now' ? await send(`/${id}/run`, {}) : await tick(id);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const schedule = await send(`/${id}`);
    const status = at(schedule.body, 'lastRun', 'status');
    if (status !== undefined && status !== 'started') {
      await harness.client.send(`/api/schedules/${id}`, {
        method: 'DELETE',
        token: harness.owner.token,
      });
      return { created, started, schedule };
    }
    if (Date.now() > deadline) throw new Error(`No run: ${JSON.stringify(schedule.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Makes the schedule due and lets the engine look once. */
async function tick(id: string): Promise<Seen> {
  const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) } };
  await harness.store.db.collection('schedules').updateOne({ id }, due);
  return { status: (await fetch(harness.server.tick, { method: 'POST' })).status };
}

for (const way of ['due', 'now'] as const) {
  const golden = (name: string, ...turns: Turn[]) =>
    record(harness, `schedules/${way}-${name}`, (current) => run(current, way, ...turns), {
      done: () => chat.idle(),
    });
  golden(
    'mcp-headers',
    {
      tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }],
    },
    { tools: [{ name: 'echo_mcp_parented', args: { value: 'two' } }] },
    { text: ['Nothing'] },
  );
  golden('provider-refuses', { refuse: { status: 400, message: 'The provider said no' } });
}
