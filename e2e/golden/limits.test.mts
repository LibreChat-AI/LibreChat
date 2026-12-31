import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Case, golden as record, setup } from './harness.mts';
import { arrived, ask, ENTRIES, received, Remote, ROUTES } from './remote.mts';
import type { Seen } from './harness.mts';
import type { Route } from './remote.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { FORBIDDEN } from './provider.mts';
import { PARTNER } from './config.mts';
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

const balance = (credits: number) => harness.store.balance(credits);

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

/* What an agent on another system spends is not charged here, so no balance is asked for. */
const partner = { sdk_runtime: { id: PARTNER, protocolVersion: 1 } };

golden('chat-a2a-empty-balance', async (run) => {
  const agent = await run.agent('main', partner);
  await balance(0);
  const { seen } = await chat.run(chat.turn(agent, 'Hi'));
  await balance(10_000_000);
  return seen;
});

golden('responses-json-a2a-empty-balance', async (run) => {
  const agent = await run.agent('main', partner);
  await balance(0);
  const answer = await remote.post('responses', ask('responses', agent, 'Hi'));
  await balance(10_000_000);
  return { answer };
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

/** A prompt that costs about 4,500 credits, at the price of a model nobody configured. */
const LONG = 'More words. '.repeat(250);

/** Less than that, and more than nothing. */
const LOW = 100;

const guarded = { name: 'guarded_mcp_plain', args: { value: 'one' } };

/** Sets what is left, once everything that ran before is paid for. */
async function left(credits: number): Promise<void> {
  await harness.store.settled(async () => true);
  await balance(credits);
}

/** Starts a chat that waits for an approval of its tool. */
async function waiting(agent: string) {
  const started = await chat.start(chat.turn(agent, LONG));
  const stream = await chat.follow(started);
  const { body } = await chat.paused(started);
  const approve = () =>
    chat.post('/api/agents/chat/resume', {
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(body, 'pendingAction', 'actionId'),
      decisions: [
        {
          tool_call_id: text(
            body,
            'pendingAction',
            'payload',
            'action_requests',
            0,
            'tool_call_id',
          ),
          decision: 'approve',
        },
      ],
    });
  return { stream, approve };
}

golden('chat-low-balance', async (run) => {
  const agent = await run.agent('main');
  await left(LOW);
  const { seen } = await chat.run(chat.turn(agent, LONG));
  await balance(10_000_000);
  return seen;
});

golden('resume-low-balance', async (run) => {
  const agent = await run.agent('main', { tools: [guarded.name] });
  run.script('main', { tools: [guarded] }, { text: ['Done'] });
  const { stream, approve } = await waiting(agent);
  await left(LOW);
  const first = await approve();
  await balance(10_000_000);
  /* A refused decision is not used up: the same one resumes the run. */
  const again = first.status === 200 ? undefined : await approve();
  await stream.ended;
  return { first, again, ...received(stream) };
});

/* There is enough for either of the two runs, and not for both. */
golden('resume-two-at-once', async (run) => {
  const agent = await run.agent('main', { tools: [guarded.name] });
  const other = await run.agent('child', { model: 'child', tools: [guarded.name] });
  const hold = new Gate();
  run.script('main', { tools: [guarded] }, { text: ['Done'], hold });
  run.script('child', { tools: [guarded] }, { text: ['Done too'] });
  const one = await waiting(agent);
  const two = await waiting(other);
  await left(6_000);
  const first = await one.approve();
  await harness.timeline.reached('provider', 'golden-main held');
  const second = await two.approve();
  hold.open();
  await one.stream.ended;
  await left(10_000_000);
  const again = second.status === 200 ? undefined : await two.approve();
  await two.stream.ended;
  return { first, second, again };
});

golden('responses-background-resume-low-balance', async (run) => {
  const agent = await run.agent('main', { tools: [guarded.name] });
  run.script('main', { tools: [guarded] });
  const body = ask('responses', agent, LONG, { background: true });
  const id = text((await remote.post('responses', body)).body, 'id');
  const paused = await remote.poll(id, (seen) => at(seen, 'required_action') != null);
  const approve = () =>
    harness.client.send(`/api/agents/responses/${id}/review`, {
      token: harness.owner.token,
      body: {
        actionId: text(paused.body, 'required_action', 'action_id'),
        decisions: [{ tool_call_id: 'call_golden_101_1', decision: 'approve' }],
      },
    });
  await left(LOW);
  const first = await approve();
  const failed = first.status === 202 ? await remote.poll(id) : undefined;
  await balance(10_000_000);
  if (failed) return { first, read: failed };
  run.script('main', { text: ['Done'] });
  return { first, again: await approve(), read: await remote.poll(id) };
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

/** Asks for a slow tool, has the balance end while it runs, and returns what was held meanwhile. */
async function runsOut(route: Route, isBackground: boolean) {
  harness.provider.clear();
  const run = new Case(harness);
  const agent = await run.agent('main', {
    tools: ['echo_mcp_plain'],
    tool_options: { echo_mcp_plain: { run_in_background: true } },
  });
  const args = { value: 'one', ...(isBackground && { run_in_background: true }) };
  const call = { tools: [{ name: 'echo_mcp_plain', args }] };
  const asked = new Gate();
  run.script('main', { ...call, wait: asked }, ...(isBackground ? [{ text: ['It runs. '] }] : []), {
    text: ['Done'],
  });
  /* Its own key: one may start 20 runs a minute here. */
  const key = await remote.key();
  await left(10_000_000);
  harness.timeline.clear();
  const hold = new Gate();
  harness.mcp.holdTool = hold;
  const answer = remote.post(route, ask(route, agent, LONG), key);
  /* Read during the first call, whose cost is taken off what the run holds. */
  await harness.timeline.reached('provider', 'golden-main');
  const reserved = await held();
  asked.open();
  /* The model has answered as far as it can: only the tool is left. */
  await harness.timeline.reached('provider', 'golden-main', isBackground ? 2 : 1);
  await harness.store.settled(async () => (await harness.store.fresh('transactions')).length > 0);
  await balance(0);
  hold.open();
  const { status, body } = await answer;
  harness.mcp.holdTool = undefined;
  assert.deepEqual(harness.provider.left(), []);
  await left(10_000_000);
  return { status, reserved, isAnswered: JSON.stringify(body).includes('Done') };
}

/** The credits that runs hold now. */
async function held(): Promise<number[]> {
  const [row] = await harness.store.db.collection('balances').find().toArray();
  const reservations = at(row, 'reservations');
  return Array.isArray(reservations) ? reservations.map((one) => Number(at(one, 'amount'))) : [];
}

for (const route of ROUTES) {
  test(`${route}: a balance that ends while a tool runs in the background`, async () => {
    const foreground = await runsOut(route, false);
    assert.equal(foreground.reserved.length, 1);
    assert.deepEqual(await runsOut(route, true), foreground);
  });
}
