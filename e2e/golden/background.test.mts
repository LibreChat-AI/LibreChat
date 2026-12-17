import type { Reply } from './client.mts';
import { golden, setup } from './harness.mts';
import { ask, Remote } from './remote.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/** Background Responses, which the app accepts only when MongoDB is a replica set. */
const harness = setup({ replicated: true });
const remote = new Remote(harness);

/** Reads the response until it looks as `ready` says. */
async function poll(id: string, ready: (body: unknown) => boolean): Promise<Reply> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const read = await remote.get(`/responses/${id}`);
    if (ready(read.body)) return read;
    if (Date.now() > deadline) throw new Error(`Still waiting: ${JSON.stringify(read)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const over = (body: unknown) => !['queued', 'in_progress'].includes(String(at(body, 'status')));

function start(agent: string, input: string): Promise<Reply> {
  return remote.post('responses', ask('responses', agent, input, { background: true }));
}

golden(harness, 'responses-background/plain', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Done later'] });
  const accepted = await start(agent, 'Take your time');
  return { accepted, read: await poll(text(accepted.body, 'id'), over) };
});

golden(harness, 'responses-background/mcp-headers', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
  run.script(
    'main',
    { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const accepted = await start(agent, 'Use the tool');
  return { accepted, read: await poll(text(accepted.body, 'id'), over) };
});

golden(harness, 'responses-background/provider-error', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
  const accepted = await start(agent, 'Hi');
  return { accepted, read: await poll(text(accepted.body, 'id'), over) };
});

for (const decision of ['approve', 'reject']) {
  golden(harness, `responses-background/approval-${decision}`, async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    const accepted = await start(agent, 'Use the tool');
    const id = text(accepted.body, 'id');
    const paused = await poll(id, (body) => at(body, 'required_action') != null);
    const path = `/api/agents/responses/${id}/review`;
    const { token } = harness.owner;
    const review = await harness.client.send(path, { token });
    const decided = await harness.client.send(path, {
      token,
      body: {
        actionId: text(paused.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_101_1', decision }],
      },
    });
    return { accepted, paused, review, decided, read: await poll(id, over) };
  });
}

golden(harness, 'responses-background/question', async (run) => {
  const agent = await run.agent('main', { tools: ['ask_user_question'] });
  run.script(
    'main',
    { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
    { text: ['Blue it is'] },
  );
  const accepted = await start(agent, 'Paint it');
  const id = text(accepted.body, 'id');
  const paused = await poll(id, (body) => at(body, 'required_action') != null || over(body));
  const decided = await harness.client.send(`/api/agents/responses/${id}/review`, {
    token: harness.owner.token,
    body: { actionId: at(paused.body, 'required_action', 'action_id'), answer: 'Blue' },
  });
  return { accepted, paused, decided, read: await poll(id, over) };
});

golden(harness, 'responses-background/cancel', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Half an answer'], hold: new Gate() });
  const accepted = await start(agent, 'Take your time');
  const id = text(accepted.body, 'id');
  await harness.timeline.reached('provider', 'golden-main held');
  const cancelled = await harness.client.send(`/api/agents/v1/responses/${id}/cancel`, {
    token: harness.owner.key,
    body: {},
  });
  return { accepted, cancelled, read: await poll(id, over) };
});
