import type { Case, Seen } from './harness.mts';
import type { Turn } from './provider.mts';
import { golden as record, setup } from './harness.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * Scheduled runs whose owner has to step in. A run that nobody watches may only wait for an answer
 * where every server can read it, so this file needs Redis.
 */
const harness = setup({ redis: true });
const chat = new Chat(harness);

function send(path: string, body?: Record<string, unknown>) {
  return harness.client.send(`/api/schedules${path}`, { token: harness.owner.token, body });
}

/** The schedule once its last run has the status, which comes after the run's own end. */
async function reached(id: string, status: string): Promise<Seen> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const schedule = await send(`/${id}`);
    if (at(schedule.body, 'lastRun', 'status') === status) return { ...schedule };
    if (Date.now() > deadline) throw new Error(`Not ${status}: ${JSON.stringify(schedule.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Has a due run go on without the server it waits for, as its owner can while it waits. */
async function goOn(id: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { body } = await send(`/${id}`);
    if (at(body, 'mcpWait') != null) {
      const scheduledFor = text(body, 'nextRunAt');
      const { status } = await send(`/${id}/wait`, { action: 'run', scheduledFor });
      if (status !== 200) throw new Error(`The wait was not ended: ${status}`);
      await fetch(harness.server.tick, { method: 'POST' });
      return;
    }
    if (Date.now() > deadline) throw new Error(`Never waited: ${JSON.stringify(body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Starts a run on its time or by its owner's hand, which then stops for an approval. */
async function approved(run: Case, way: 'due' | 'now', tools: string[]): Promise<Seen> {
  const agent = await run.agent('main', { tools });
  const turns: Turn[] = [
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
    { tools: [{ name: 'guarded_mcp_plain', args: { value: 'two' } }] },
    { text: ['Done'] },
  ];
  run.script('main', ...turns);
  const created = await send('', {
    name: 'Golden schedule',
    prompt: 'What is new?',
    agent_id: agent,
    cadence: { frequency: 'daily', hour: 8, minute: 0 },
    timezone: 'America/New_York',
    target: 'new',
    enabled: true,
    clientRequestId: `golden-${way}-${tools.length}`,
  });
  const id = text(created.body, 'id');
  if (way === 'now') await send(`/${id}/run`, {});
  else {
    const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) } };
    await harness.store.db.collection('schedules').updateOne({ id }, due);
    await fetch(harness.server.tick, { method: 'POST' });
    if (tools.includes('echo_mcp_gone')) await goOn(id);
  }
  const waiting = await reached(id, 'requires_action');
  const conversation = text(waiting.body, 'lastRun', 'conversationId');
  const answers: unknown[] = [];
  /* It stops again after the first answer: a resumed run is still one that nobody watches. */
  for (const call of ['call_golden_101_1', 'call_golden_102_1']) {
    const { body } = await waits(conversation, call);
    const { status } = await chat.resume({
      endpoint: 'agents',
      agent_id: agent,
      conversationId: conversation,
      generationCreatedAt: Number(at(body, 'createdAt')),
      actionId: text(body, 'pendingAction', 'actionId'),
      decisions: [{ tool_call_id: call, decision: 'approve' }],
    });
    answers.push({ status, asked: at(body, 'pendingAction') });
  }
  const schedule = await reached(id, 'success');
  await harness.client.send(`/api/schedules/${id}`, {
    method: 'DELETE',
    token: harness.owner.token,
  });
  return { answers, schedule };
}

/** Waits until the run asks about this tool call. */
async function waits(conversation: string, call: string) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const reply = await chat.status(conversation);
    if (JSON.stringify(at(reply.body, 'pendingAction') ?? '').includes(call)) return reply;
    if (Date.now() > deadline) throw new Error(`Never asked: ${JSON.stringify(reply.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const CASES = [
  { name: 'due-approved', way: 'due', tools: ['guarded_mcp_plain'] },
  { name: 'now-approved', way: 'now', tools: ['guarded_mcp_plain'] },
  /* Its owner has the run go without a server that is gone, and so does what its owner resumes. */
  { name: 'due-server-gone', way: 'due', tools: ['guarded_mcp_plain', 'echo_mcp_gone'] },
] as const;

for (const { name, way, tools } of CASES) {
  record(harness, `schedules/${name}`, (run) => approved(run, way, [...tools]), {
    done: () => chat.idle(),
  });
}
