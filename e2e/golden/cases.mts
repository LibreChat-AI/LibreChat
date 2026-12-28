import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { golden as record } from './harness.mts';
import type { Case, Harness, Options, Seen } from './harness.mts';
import type { Client } from './client.mts';
import { arrived, received } from './remote.mts';
import type { Forged, Started } from './chat.mts';
import type { Json } from './json.mts';
import { Chat, ROOT } from './chat.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

interface Pick {
  names: string[];
  settle?: Options['settle'];
  forged?: Forged;
  /** The servers that get the decisions of a paused run, in turns. */
  deciders?: Client[];
}

/**
 * The cases of the web chat, where a turn is accepted by one request and followed on another.
 * `pick` takes some of them, for a server that is set up in another way and must do the same.
 */
export function chatCases(harness: Harness, pick?: Pick): void {
  const chat = new Chat(harness, harness.client, pick?.forged, pick?.deciders);

  function golden(
    name: string,
    run: (current: Case) => Promise<Seen>,
    options: Options = {},
  ): void {
    if (pick && !pick.names.includes(name)) return;
    record(harness, `chat/${name}`, run, {
      done: () => chat.idle(),
      compareOnly: pick != null,
      settle: pick?.settle,
      ...options,
    });
  }

  golden('new', async (run) => {
    const agent = await run.agent('main', { instructions: 'Be brief.' });
    run.script('main', { reasoning: 'A greeting.', text: ['Hello', ' there'] });
    return (await chat.run(chat.turn(agent, 'Hi'))).seen;
  });

  golden('continued', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: ['You asked for a colour'] });
    const { started } = await chat.run(chat.turn(agent, 'A colour?'));
    const { conversation } = started;
    const { reply } = await chat.last(conversation);
    const next = { conversationId: conversation, parentMessageId: reply };
    return (await chat.run(chat.turn(agent, 'What did I ask?', next))).seen;
  });

  golden('regenerate', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: ['Red'] });
    const { started } = await chat.run(chat.turn(agent, 'A colour?'));
    const { conversation } = started;
    const { prompt, reply } = await chat.last(conversation);
    const again = chat.turn(agent, 'A colour?', {
      conversationId: conversation,
      isRegenerate: true,
      overrideParentMessageId: prompt,
      overrideUserMessageId: undefined,
      responseMessageId: `${reply}_`,
    });
    return (await chat.run(again)).seen;
  });

  golden('edit-prompt', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: ['Seven'] });
    const { started } = await chat.run(chat.turn(agent, 'A colour?'));
    const edited = { conversationId: started.conversation, parentMessageId: ROOT };
    return (await chat.run(chat.turn(agent, 'A number?', edited))).seen;
  });

  golden('edit-reply', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: [' and white'] });
    const { started } = await chat.run(chat.turn(agent, 'A colour?'));
    const { conversation } = started;
    const { prompt, reply } = await chat.last(conversation);
    const edited = chat.turn(agent, 'A colour?', {
      conversationId: conversation,
      isRegenerate: true,
      isEdited: true,
      editedContent: { index: 0, type: 'text', text: 'Green' },
      overrideParentMessageId: prompt,
      overrideUserMessageId: undefined,
      responseMessageId: reply,
    });
    return (await chat.run(edited)).seen;
  });

  golden('stop-before-first-token', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { hold: new Gate() });
    const started = await chat.start(chat.turn(agent, 'Hi'));
    const stream = await chat.follow(started);
    await harness.timeline.reached('provider', 'golden-main held');
    const stopped = await chat.stop(started);
    await stream.ended;
    return { stopped, ...received(stream) };
  });

  golden('stop', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Half an answer'], hold: new Gate() });
    const started = await chat.start(chat.turn(agent, 'Hi'));
    const stream = await chat.follow(started);
    await harness.timeline.reached('provider', 'golden-main held');
    await arrived(stream, 'Half an answer');
    const stopped = await chat.stop(started);
    await stream.ended;
    return { stopped, ...received(stream) };
  });

  golden('nobody-follows', async (run) => {
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half an answer'], hold });
    const started = await chat.start(chat.turn(agent, 'Hi'));
    const stream = await chat.follow(started);
    await harness.timeline.reached('provider', 'golden-main held');
    await arrived(stream, 'Half an answer');
    stream.leave();
    await stream.ended;
    /* The app stores the half answer once the last browser has left, beside the run. A process
     * that only executes runs is not told, and stores the whole answer alone. */
    if (!harness.server.host) {
      await harness.store.settled(async () => {
        const stored = await harness.store.fresh('messages');
        return stored.some((row) => row.unfinished === true);
      });
    }
    hold.open();
    return { started: started.reply };
  });

  golden('come-back', async (run) => {
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half an answer'], hold });
    const started = await chat.start(chat.turn(agent, 'Hi'));
    const first = await chat.follow(started);
    await harness.timeline.reached('provider', 'golden-main held');
    await arrived(first, 'Half an answer');
    first.leave();
    await first.ended;
    const second = await chat.follow(started, true);
    await arrived(second, 'Half an answer');
    hold.open();
    await second.ended;
    return received(second);
  });

  for (const server of ['bound', 'parented']) {
    golden(`mcp-headers-${server}`, async (run) => {
      const agent = await run.agent('main', { tools: [`echo_mcp_${server}`] });
      run.script(
        'main',
        { tools: [{ name: `echo_mcp_${server}`, args: { value: 'one' } }] },
        { text: ['Done'] },
      );
      return (await chat.run(chat.turn(agent, 'Use the tool'))).seen;
    });
  }

  golden('parallel-tools', async (run) => {
    harness.mcp.together = 2;
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    const calls = ['one', 'two'].map((value) => ({ name: 'echo_mcp_plain', args: { value } }));
    run.script('main', { text: ['Looking'], tools: calls }, { text: ['Done'] });
    return (await chat.run(chat.turn(agent, 'Use the tool twice'))).seen;
  });

  golden('provider-refuses', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
    return (await chat.run(chat.turn(agent, 'Hi'))).seen;
  });

  golden('provider-breaks-off', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Half an ans'], cut: true });
    return (await chat.run(chat.turn(agent, 'Hi'))).seen;
  });

  /** Answers what a paused run asked, as the browser that shows it does. */
  async function decide(agent: string, started: Started, answer: object): Promise<Seen> {
    const paused = await chat.paused(started);
    const resumed = await chat.resume({
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(paused.body, 'pendingAction', 'actionId'),
      ...answer,
    });
    return { paused: at(paused.body, 'pendingAction'), resumed };
  }

  function approval(agent: string, started: Started, paused: unknown): Json {
    const call = text(paused, 'payload', 'action_requests', 0, 'tool_call_id');
    return {
      endpoint: 'agents',
      agent_id: agent,
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      actionId: text(paused, 'actionId'),
      decisions: [{ tool_call_id: call, decision: 'approve' }],
    };
  }

  /** Approves what the run asks for, when that is not `last`. */
  async function approve(agent: string, started: Started, last?: unknown) {
    const { body } = await chat.paused(started, last);
    const paused = at(body, 'pendingAction');
    return { paused, resumed: await chat.resume(approval(agent, started, paused)) };
  }

  for (const decision of ['approve', 'reject']) {
    golden(`approval-${decision}`, async (run) => {
      const agent = await run.agent('main', { tools: ['guarded_mcp_plain', 'echo_mcp_bound'] });
      run.script(
        'main',
        { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
        { tools: [{ name: 'echo_mcp_bound', args: { value: 'two' } }] },
        { text: ['Done'] },
      );
      const started = await chat.start(chat.turn(agent, 'Use the tool'));
      const stream = await chat.follow(started);
      const decisions = [{ tool_call_id: 'call_golden_101_1', decision }];
      const decided = await decide(agent, started, { decisions });
      await stream.ended;
      return { ...decided, ...received(stream) };
    });
  }

  /** The run stops for an approval, goes on, and stops for the next one. */
  golden('approval-again', async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'two' } }] },
      { text: ['Done'] },
    );
    const started = await chat.start(chat.turn(agent, 'Use the tool twice'));
    const stream = await chat.follow(started);
    const first = await approve(agent, started);
    const second = await approve(agent, started, first.paused);
    await stream.ended;
    return { first, second, ...received(stream) };
  });

  /** Two people, or two tabs, approve the same call at the same time. */
  golden('approval-race', async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    const started = await chat.start(chat.turn(agent, 'Use the tool'));
    const stream = await chat.follow(started);
    const { body } = await chat.paused(started);
    const paused = at(body, 'pendingAction');
    const answer = approval(agent, started, paused);
    const replies = await Promise.all([chat.resume(answer), chat.resume(answer)]);
    await stream.ended;
    /* How the late one is refused depends on how late it is, so only that it is refused counts. */
    const [resumed, refused] = replies.sort((a, b) => a.status - b.status);
    return { paused, resumed, refused: refused.status, ...received(stream) };
  });

  golden('question', async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question'] });
    run.script(
      'main',
      { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
      { text: ['Blue it is'] },
    );
    const started = await chat.start(chat.turn(agent, 'Paint it'));
    const stream = await chat.follow(started);
    const decided = await decide(agent, started, { answer: 'Blue' });
    await stream.ended;
    return { ...decided, ...received(stream) };
  });

  golden('steer', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
      { text: ['In French, then'] },
    );
    const started = await chat.start(chat.turn(agent, 'Use the tool'));
    const stream = await chat.follow(started);
    harness.mcp.holdTool = new Gate();
    await harness.timeline.reached('mcp', 'plain echo');
    const steered = await chat.post('/api/agents/chat/steer', {
      conversationId: started.conversation,
      generationCreatedAt: started.createdAt,
      clientSteerId: 'golden-steer',
      text: 'Answer in French',
    });
    harness.mcp.holdTool.open();
    await stream.ended;
    return { steered, ...received(stream) };
  });

  golden('compact', async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: ['Seven'] }, { text: ['Cat'] });
    run.script('main', { text: ['They asked for a colour'] });
    const first = await chat.run(chat.turn(agent, 'A colour?'));
    const { conversation } = first.started;
    /* The newest turns are kept as they are, so there must be older ones to sum up. */
    for (const question of ['A number?', 'An animal?']) {
      const { reply } = await chat.last(conversation);
      const next = { conversationId: conversation, parentMessageId: reply };
      await chat.run(chat.turn(agent, question, next));
    }
    const { reply } = await chat.last(conversation);
    const compact = chat.turn(agent, '', {
      conversationId: conversation,
      messageId: reply,
      parentMessageId: reply,
      overrideUserMessageId: undefined,
      compact: true,
    });
    return (await chat.run(compact)).seen;
  });

  golden('subagent', async (run) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script(
      'main',
      { tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: child } }] },
      { text: ['Done'] },
    );
    run.script('child', { text: ['Found it'] });
    return (await chat.run(chat.turn(agent, 'Delegate'))).seen;
  });

  golden(
    'agents-side-by-side',
    async (run) => {
      const other = await run.agent('other', { model: 'other' });
      const agent = await run.agent('main');
      /* Both are asked before either answers; then one after the other, for one order of events. */
      const [first, second] = [new Gate(), new Gate()];
      run.script('main', { text: ['From one'], wait: first });
      run.script('other', { text: ['From the other'], wait: second });
      const addedConvo = { endpoint: 'agents', agent_id: other, conversationId: null, title: null };
      const started = await chat.start(chat.turn(agent, 'Both of you', { addedConvo }));
      const stream = await chat.follow(started);
      await harness.timeline.reached('provider', 'golden-main');
      await harness.timeline.reached('provider', 'golden-other');
      first.open();
      await arrived(stream, 'on_run_step_closed');
      second.open();
      await stream.ended;
      return { started: started.reply, ...received(stream) };
    },
    { parallel: true },
  );

  golden('started', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
    run.script('main', { text: ['Done'] });
    const hold = new Gate();
    harness.mcp.hold = hold;
    const starting = chat.start(chat.turn(agent, 'Hi'));
    await harness.timeline.reached('mcp', 'bound initialize');
    /* The tools cannot load before the hold opens, so an answer that waits for them is missing. */
    const answered = await harness.timeline.saw('client', 'start answered');
    hold.open();
    const started = await starting;
    const stream = await chat.follow(started);
    await stream.ended;
    assert.ok(answered, 'a turn is accepted before its tools are loaded');
    return { started: started.reply };
  });

  golden('provider-anthropic', async (run) => {
    const agent = await run.agent('native', { model: 'native', tools: ['echo_mcp_plain'] });
    run.script(
      'native',
      {
        reasoning: 'A tool helps.',
        text: ['Looking'],
        tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }],
      },
      { text: ['Done'] },
    );
    return (await chat.run(chat.turn(agent, 'Use the tool'))).seen;
  });

  golden('picture', async (run) => {
    const agent = await run.agent('main', { tools: ['draw_mcp_plain'] });
    const saved = new Gate();
    run.script('main', { tools: [{ name: 'draw_mcp_plain', args: {} }] });
    run.script('main', { text: ['Here it is'], wait: saved });
    const started = await chat.start(chat.turn(agent, 'Draw'));
    const stream = await chat.follow(started);
    /* The picture is saved beside the run, so the answer waits for it to keep one order. */
    await arrived(stream, '"attachment"');
    saved.open();
    await stream.ended;
    return received(stream);
  });

  golden('subagent-detached', async (run) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      tools: ['echo_mcp_bound'],
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    const args = { description: 'Look', subagent_type: child, run_in_background: true };
    const started = new Gate();
    const parted = new Gate();
    run.script(
      'main',
      { tools: [{ name: 'subagent', args }] },
      { text: ['It is on its way'], wait: started },
    );
    run.script('child', { text: ['Found it'], wait: parted });
    /* The run that the finished subagent wakes. */
    run.script('main', { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] });
    run.script('main', { text: ['It was found'] });
    /* The child stores its prompt before calling the model. Let the parent finish after that
     * write, but before the child answers, as in the recording. */
    const [{ seen }] = await Promise.all([
      chat.run(chat.turn(agent, 'Delegate')),
      harness.timeline.reached('provider', 'golden-child').then(started.open),
    ]);
    parted.open();
    await harness.timeline.reached('provider', 'golden-main', 4);
    return seen;
  });

  /** Starts a turn and follows it before its server asks for a sign-in, so the page sees the card. */
  async function beforeSignIn(agent: string) {
    /* A sign-in that a stopped run left open would be shown at once, without asking the server. */
    await harness.client.expect('/api/mcp/oauth/cancel/locked', {
      method: 'POST',
      token: harness.owner.token,
    });
    const hold = new Gate();
    harness.mcp.hold = hold;
    const started = await chat.start(chat.turn(agent, 'Use the tool'));
    const stream = await chat.follow(started);
    hold.open();
    return { started, stream };
  }

  golden('mcp-sign-in-stopped', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_locked'] });
    const { started, stream } = await beforeSignIn(agent);
    await arrived(stream, '/authorize');
    const stopped = await chat.stop(started);
    await stream.ended;
    return { stopped, ...received(stream) };
  });

  golden('mcp-sign-in', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_locked'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_locked', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    const { stream } = await beforeSignIn(agent);
    await arrived(stream, '/authorize');
    const link = /http[^"]*\/authorize[^"]*/.exec(JSON.stringify(stream.frames))?.[0] ?? '';
    const signedIn = await chat.signIn('/api/mcp/locked', link);
    await stream.ended;
    return { signedIn, ...received(stream) };
  });

  golden('queued', async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
    const hold = new Gate();
    run.script('main', { text: ['Blue'], hold }, { text: ['Seven'] });
    const started = await chat.start(chat.turn(agent, 'A colour?'));
    const stream = await chat.follow(started);
    await harness.timeline.reached('provider', 'golden-main held');
    /* The app stores a new conversation beside the model call, and queues nothing into one it has
     * not stored. */
    await harness.store.settled(async () => {
      const stored = await harness.store.fresh('conversations');
      return stored.some((row) => row.conversationId === started.conversation);
    });
    const queued = await chat.post('/api/agents/chat/queued-turns/v2', {
      conversationId: started.conversation,
      parentMessageId: text(started.reply.body, 'responseMessageId'),
      clientRequestId: randomUUID(),
      text: 'A number?',
      expectedPredecessorCreatedAt: started.createdAt,
    });
    assert.equal(queued.status, 202, `nothing was queued: ${JSON.stringify(queued.body)}`);
    const tools = new Gate();
    harness.mcp.hold = tools;
    hold.open();
    await stream.ended;
    await harness.timeline.reached('mcp', 'bound initialize', 2);
    const loading = await chat.queue(started.conversation);
    assert.equal(
      at(loading.body, 'queuedTurns', 0, 'status'),
      'claimed',
      'a queued turn is not accepted while its tools load',
    );
    tools.open();
    await harness.timeline.reached('provider', 'golden-main', 2);
    return { queued, loading, ...received(stream) };
  });

  golden('session-handoff', async (run) => {
    const agent = await run.agent('main');
    const other = await run.agent('other', { model: 'other', tools: ['echo_mcp_bound'] });
    run.script('main', { text: ['Blue'] });
    run.script('other', { text: ['It was blue'] });
    const { started } = await chat.run(chat.turn(agent, 'A colour?'));
    const { prompt, reply } = await chat.last(started.conversation);
    const proposed = await chat.post('/api/agents/session-handoff/proposals', {
      conversationId: started.conversation,
      anchor: reply,
      lineage: [prompt, reply],
      targetAgent: other,
      input: 'Which colour was it?',
    });
    const tools = new Gate();
    harness.mcp.hold = tools;
    const confirming = chat.start(
      { id: at(proposed.body, 'id'), input: 'Which colour was it?' },
      '/api/agents/session-handoff/confirmations',
    );
    await harness.timeline.reached('mcp', 'bound initialize');
    /* Long enough for an answer sent before the tools to arrive; none is expected. */
    await new Promise((resolve) => setTimeout(resolve, 300));
    /* The one answer is that of the first turn. */
    assert.equal(
      harness.timeline.count('client', 'start answered'),
      1,
      'a handed over session is accepted once its tools are loaded',
    );
    tools.open();
    const confirmed = await confirming;
    const stream = await chat.follow(confirmed);
    await stream.ended;
    return { proposed, confirmed: confirmed.reply, ...received(stream) };
  });
}
