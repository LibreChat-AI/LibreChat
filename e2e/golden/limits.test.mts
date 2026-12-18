import { golden as record, setup } from './harness.mts';
import { arrived, ask, ENTRIES, received, Remote, ROUTES } from './remote.mts';
import type { Case, Seen } from './harness.mts';
import type { Route } from './remote.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { FORBIDDEN } from './provider.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * What stops a run before or while it starts: no balance, too many runs, a server that is gone.
 * A key has one run at once here, so a run that kept its place would fail the case after it.
 */
const harness = setup({ limited: true });
const remote = new Remote(harness);
const chat = new Chat(harness);

function golden(name: string, run: (current: Case) => Promise<Seen>): void {
  record(harness, `limits/${name}`, run, { done: () => chat.idle() });
}

/** Sets what the owner has left; a user's first run would set it to the start balance. */
async function balance(credits: number): Promise<void> {
  const balances = harness.store.db.collection('balances');
  const left = { $set: { tokenCredits: credits } };
  const { matchedCount } = await balances.updateMany({}, left);
  if (matchedCount === 0) throw new Error('The owner has no balance yet');
}

for (const { route, mode } of ENTRIES) {
  golden(`${route}-${mode}-empty-balance`, async (run) => {
    const agent = await run.agent('main');
    await balance(0);
    const answer = await remote.run({ route, mode }, ask(route, agent, 'Hi'));
    await balance(10_000_000);
    return { answer };
  });
}

for (const route of ROUTES) {
  golden(`${route}-forbidden`, async (run) => {
    const agent = await run.agent('main');
    return { answer: await remote.post(route, ask(route, agent, `A ${FORBIDDEN} word`)) };
  });
}

golden('chat-forbidden', async (run) => {
  const agent = await run.agent('main');
  return { refused: await chat.start(chat.turn(agent, `A ${FORBIDDEN} word`)) };
});

golden('chat-empty-balance', async (run) => {
  const agent = await run.agent('main');
  await balance(0);
  const { seen } = await chat.run(chat.turn(agent, 'Hi'));
  await balance(10_000_000);
  return seen;
});

golden('resume-empty-balance', async (run) => {
  const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
  const tools = [{ name: 'guarded_mcp_plain', args: { value: 'one' } }];
  run.script('main', { tools }, { text: ['Done'] });
  const started = await chat.start(chat.turn(agent, 'Use the tool'));
  const stream = await chat.follow(started);
  const paused = await chat.paused(started);
  const approve = () =>
    chat.post('/api/agents/chat/resume', {
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(paused.body, 'pendingAction', 'actionId'),
      decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
    });
  await balance(0);
  const refused = await approve();
  await balance(10_000_000);
  /* The refused decision was not used up: the same one resumes the run. */
  const resumed = await approve();
  await stream.ended;
  return { refused, resumed, ...received(stream) };
});

golden('responses-background-resume-empty-balance', async (run) => {
  const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
  const tools = [{ name: 'guarded_mcp_plain', args: { value: 'one' } }];
  run.script('main', { tools }, { text: ['Done'] });
  const body = ask('responses', agent, 'Use the tool', { background: true });
  const accepted = await remote.post('responses', body);
  const id = text(accepted.body, 'id');
  const isPaused = (seen: unknown) => at(seen, 'required_action') != null;
  const paused = await remote.poll(id, isPaused);
  const approve = () =>
    harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: text(paused.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
      },
    });
  await balance(0);
  const refused = await approve();
  await balance(10_000_000);
  /* The refused decision was not saved: the response still waits, and the same one resumes it. */
  const kept = await remote.poll(id, isPaused);
  const decided = await approve();
  const read = await remote.poll(id);
  return { accepted, refused, kept, decided, read };
});

for (const route of ROUTES) {
  golden(`${route}-one-at-once`, async (run) => {
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half an answer'], hold }, { text: ['Free again'] });
    const stream = await remote.open(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('provider', 'golden-main held');
    const second = await remote.post(route, ask(route, agent, 'Me too'));
    hold.open();
    await stream.ended;
    return { second, third: await remote.post(route, ask(route, agent, 'And now?')) };
  });

  golden(`${route}-caller-leaves`, async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Half an ans'], hold: new Gate() }, { text: ['Free again'] });
    const key = await remote.key();
    const stream = await remote.open(route, ask(route, agent, 'Hi'), key);
    await harness.timeline.reached('provider', 'golden-main held');
    /* The app has read what its caller has, and charges for that much. */
    await arrived(stream, 'Half an ans');
    stream.leave();
    await stream.ended;
    return { next: await next(route, ask(route, agent, 'And now?'), key) };
  });

  golden(`${route}-provider-fails`, async (run) => {
    const agent = await run.agent('main');
    run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
    run.script('main', { text: ['Free again'] });
    const key = await remote.key();
    const failed = await remote.post(route, ask(route, agent, 'Hi'), key);
    return { failed, next: await next(route, ask(route, agent, 'And now?'), key) };
  });

  golden(`${route}-server-gone`, async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_gone', 'echo_mcp_plain'] });
    run.script('main', { text: ['Done without it'] });
    return { answer: await remote.post(route, ask(route, agent, 'Use the tool')) };
  });

  golden(`${route}-server-gone-strict`, async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_gone', 'echo_mcp_plain'] });
    const strict = await remote.key({ mcpStrict: true });
    return { answer: await remote.post(route, ask(route, agent, 'Use the tool'), strict) };
  });

  golden(`${route}-too-many`, async () => {
    const busy = await remote.key();
    /* An agent that does not exist starts no run, and still counts. */
    const body = ask(route, 'agent_none', 'Hi');
    for (let count = 0; count < 20; count++) {
      const { status } = await remote.post(route, body, busy);
      if (status === 429) throw new Error(`Refused after ${count} requests`);
    }
    return { refused: await remote.post(route, body, busy) };
  });
}

/** Starts another run. The one before gives its place back a moment after its caller is gone. */
async function next(route: Route, body: Json, key: string): Promise<Reply> {
  for (let tries = 1; ; tries++) {
    const reply = await remote.post(route, body, key);
    if (reply.status !== 429 || tries === 10) return reply;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}
