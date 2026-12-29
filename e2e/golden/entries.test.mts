import type { Case, Seen } from './harness.mts';
import { golden as record, setup } from './harness.mts';
import { ask, Remote, ROUTES } from './remote.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { Gate } from './timeline.mts';
import { check } from './provider.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/**
 * The same agent and the same questions through each entry point, for what the others' own files
 * do not compare. An `Ask` puts one question in the conversation of those before it.
 */
const harness = setup();
const chat = new Chat(harness);
const remote = new Remote(harness);

type Ask = (agent: string, question: string) => Promise<Seen>;

function entries(): Record<string, () => Ask> {
  return {
    chat: () => {
      let conversation = '';
      return async (agent, question) => {
        const place: Json = conversation
          ? {
              conversationId: conversation,
              parentMessageId: (await chat.last(conversation)).reply,
            }
          : {};
        const { started, seen } = await chat.run(chat.turn(agent, question, place));
        conversation = started.conversation;
        return seen;
      };
    },
    completions: () => {
      const messages: Json[] = [];
      return async (agent, question) => {
        messages.push({ role: 'user', content: question });
        const answer = await remote.post('completions', { model: agent, messages });
        messages.push({ role: 'assistant', content: content(answer) });
        return { answer };
      };
    },
    responses: () => {
      let previous: Json = {};
      return async (agent, question) => {
        const body = ask('responses', agent, question, { store: true, ...previous });
        const answer = await remote.post('responses', body);
        previous = { previous_response_id: at(answer.body, 'id') };
        return { answer };
      };
    },
  };
}

function content(answer: Reply): unknown {
  return at(answer.body, 'choices', 0, 'message', 'content') ?? '';
}

for (const [entry, begin] of Object.entries(entries())) {
  const golden = (name: string, run: (current: Case, put: Ask) => Promise<Seen>) =>
    record(harness, `entries/${name}-${entry}`, (current) => run(current, begin()), {
      done: () => chat.idle(),
    });

  golden('linked-prompt', async (run, put) => {
    const { token } = harness.owner;
    const made = await harness.client.expect('/api/prompts', {
      token,
      body: {
        prompt: { prompt: 'Answer in rhyme.', type: 'text' },
        group: { name: `Golden ${entry}` },
      },
    });
    const promptGroupId = text(made, 'prompt', 'groupId');
    const agent = await run.agent('main', {
      instructionsPrompt: {
        source: 'native',
        groupId: promptGroupId,
        selection: { type: 'production' },
      },
    });
    run.script('main', { text: ['Hi, oh my'] });
    const seen = await put(agent, 'Hi');
    const group = await harness.client.expect(`/api/prompts/groups/${promptGroupId}`, { token });
    return { seen, counted: at(group, 'numberOfGenerations') };
  });

  golden('tool-in-an-earlier-turn', async (run, put) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    const tools = [{ name: 'echo_mcp_plain', args: { value: 'one' } }];
    run.script('main', { tools, reasoning: 'A tool helps.' }, { text: ['Done'] });
    run.script('main', { text: ['It said one'] });
    await put(agent, 'Use the tool');
    return { second: await put(agent, 'What did it say?') };
  });

  golden('skill-in-an-earlier-turn', async (run, put) => {
    const skill = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: {
        name: `golden-${entry}`,
        description: 'How to greet',
        body: '# Greeting\n\nAlways greet twice.',
      },
    });
    const agent = await run.agent('main', {
      skills_enabled: true,
      skills: [text(skill, '_id')],
    });
    const tools = [{ name: 'skill', args: { skillName: `golden-${entry}` } }];
    run.script('main', { tools }, { text: ['Hi, hi'] }, { text: ['Bye, bye'] });
    await put(agent, 'Greet me');
    return { second: await put(agent, 'And goodbye?') };
  });

  /* The second turn adds the skill on its own, so the call of the first may not add it again. */
  golden('always-on-skill-in-an-earlier-turn', async (run, put) => {
    const name = `golden-standing-${entry}`;
    const skill = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: {
        name,
        description: 'How to greet',
        body: '---\nalways-apply: true\n---\n\nAlways greet twice.',
      },
    });
    const agent = await run.agent('main', { skills_enabled: true, skills: [text(skill, '_id')] });
    const tools = [{ name: 'skill', args: { skillName: name } }];
    run.script('main', { tools }, { text: ['Hi, hi'] }, { text: ['Bye, bye'] });
    await put(agent, 'Greet me');
    return { second: await put(agent, 'And goodbye?') };
  });

  /* An endpoint can ask for the reasoning of earlier steps, which then goes back with them. */
  golden('reasoning-in-an-earlier-turn', async (run, put) => {
    const agent = await run.agent('main', { model: 'thinker', tools: ['echo_mcp_plain'] });
    const tools = [{ name: 'echo_mcp_plain', args: { value: 'one' } }];
    run.script(
      'thinker',
      { reasoning: 'A tool helps.', tools },
      { reasoning: 'That is all.', text: ['Done'] },
      { text: ['It said one'] },
    );
    await put(agent, 'Use the tool');
    return { second: await put(agent, 'What did it say?') };
  });

  /* The same when only the agent that takes over in the second turn has such an endpoint. */
  golden('reasoning-for-a-handoff-agent', async (run, put) => {
    const other = await run.agent('thinker', { model: 'thinker', description: 'Thinks' });
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    await run.change(agent, { edges: [{ from: agent, to: other, edgeType: 'handoff' }] });
    run.script(
      'main',
      {
        reasoning: 'A tool helps.',
        tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }],
      },
      { reasoning: 'That is all.', text: ['Done'] },
      { tools: [{ name: `lc_transfer_to_${other}`, args: {} }] },
    );
    run.script('thinker', { text: ['It said one'] });
    await put(agent, 'Use the tool');
    return { second: await put(agent, 'What did it say?') };
  });

  golden('tool-that-outlives-the-run', async (run, put) => {
    const agent = await run.agent('main', {
      tools: ['echo_mcp_plain'],
      tool_options: { echo_mcp_plain: { run_in_background: true } },
    });
    const args = { value: 'one', run_in_background: true };
    run.script('main', { tools: [{ name: 'echo_mcp_plain', args }] }, { text: ['It runs'] });
    if (entry === 'chat') run.script('main', { text: ['It has finished'] });
    /* A caller of the API gets no later turn, so its run reads the result and ends its answer. */
    if (entry !== 'chat') {
      run.script('main', { tools: [check(0)] }, { text: ['It said one'] });
      return put(agent, 'Use the tool');
    }
    const hold = new Gate();
    harness.mcp.holdTool = hold;
    const seen = await put(agent, 'Use the tool');
    hold.open();
    await harness.timeline.reached('provider', 'golden-main', 3);
    return seen;
  });

  golden('subagents-that-share-files', async (run, put) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child], shareFiles: true },
    });
    run.script('main', { text: ['Done'] });
    return put(agent, 'Delegate');
  });
}

/* What is summed up may not gain the skill that each turn of the agent starts with. */
record(
  harness,
  'entries/compact-with-an-always-on-skill-chat',
  async (run) => {
    const skill = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: {
        name: 'golden-always-compact',
        description: 'How to greet',
        body: '---\nalways-apply: true\n---\n\nAlways greet twice.',
      },
    });
    const agent = await run.agent('main', { skills_enabled: true, skills: [text(skill, '_id')] });
    run.script('main', { text: ['Blue'] }, { text: ['Seven'] }, { text: ['Cat'] });
    run.script('main', { text: ['They asked for a colour'] });
    const { conversation } = (await chat.run(chat.turn(agent, 'A colour?'))).started;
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
  },
  { done: () => chat.idle() },
);

type Put = (body: { agent: string; question: string; extra?: Json }) => Promise<Seen>;

/** Accepts a background response and reads it when it is over. */
async function behind(body: Json, headers?: Record<string, string>): Promise<Seen> {
  const { key } = harness.owner;
  const path = '/api/agents/v1/responses';
  const accepted = await harness.client.send(path, { token: key, body, headers });
  return { accepted, read: await remote.poll(text(accepted.body, 'id')) };
}

/** Every way into a run whose agent is set up before its first model call. */
const SETUPS: Record<string, Put> = {
  chat: async ({ agent, question, extra }) =>
    (await chat.run(chat.turn(agent, question, extra))).seen,
  completions: async ({ agent, question, extra }) => ({
    answer: await remote.post('completions', ask('completions', agent, question, extra)),
  }),
  responses: async ({ agent, question, extra }) => ({
    answer: await remote.post('responses', ask('responses', agent, question, extra)),
  }),
  background: ({ agent, question, extra }) =>
    behind(ask('responses', agent, question, { background: true, ...extra })),
  /** As the Slack gateway puts a message: stored, as a list, and with a key for a repeated call. */
  slack: ({ agent, question, extra }) =>
    behind(
      {
        model: agent,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: question }] },
        ],
        store: true,
        stream: false,
        background: true,
        ...extra,
      },
      { 'Idempotency-Key': `golden:${agent}` },
    ),
};

for (const [entry, put] of Object.entries(SETUPS)) {
  const golden = (name: string, run: (current: Case) => Promise<Seen>) =>
    record(harness, `setup/${name}-${entry}`, run, { done: () => chat.idle() });

  async function skill(label: string, body: string): Promise<{ id: string; name: string }> {
    const name = `golden-${label}-${entry}`;
    const made = await harness.client.expect('/api/skills', {
      token: harness.owner.token,
      body: { name, description: `About ${label}`, body },
    });
    return { id: text(made, '_id'), name };
  }

  /* One agent with a bit of everything that is loaded for it, and a handoff to another such one. */
  golden('full', async (run) => {
    const always = await skill('always', '---\nalways-apply: true\n---\n\nAlways greet twice.');
    const picked = await skill('picked', 'Speak of the weather.');
    const other = await skill('other', 'Say goodbye twice.');
    const prompt = await harness.client.expect('/api/prompts', {
      token: harness.owner.token,
      body: {
        prompt: { prompt: 'Answer in rhyme.', type: 'text' },
        group: { name: `Golden setup ${entry}` },
      },
    });
    const child = await run.agent('child', {
      model: 'child',
      description: 'Looks things up',
      instructions: 'Look it up.',
      tools: ['echo_mcp_plain'],
      skills_enabled: true,
      skills: [other.id],
    });
    const agent = await run.agent('main', {
      tools: ['echo_mcp_bound', 'ask_user_question'],
      skills_enabled: true,
      skills: [always.id, picked.id],
      instructionsPrompt: {
        source: 'native',
        groupId: text(prompt, 'prompt', 'groupId'),
        selection: { type: 'production' },
      },
    });
    await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] },
      { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] },
    );
    run.script(
      'child',
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'two' } }] },
      { text: ['It said two'] },
    );
    return put({ agent, question: 'Hand it over', extra: { manualSkills: [picked.name] } });
  });

  /* A handoff that gets none of its tools refuses the whole run, before the first model call. */
  golden('handoff-without-its-server', async (run) => {
    const child = await run.agent('child', { model: 'child', tools: ['echo_mcp_gone'] });
    const agent = await run.agent('main');
    await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    return put({ agent, question: 'Hand it over' });
  });
}

/** One call of a subagent, as a turn of the model. */
const delegate = (to: string) => ({
  tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: to } }],
});

for (const entry of ['chat', 'completions', 'responses']) {
  const golden = (name: string, run: (current: Case) => Promise<Seen>) =>
    record(harness, `subagents/${name}-${entry}`, run, { done: () => chat.idle() });

  golden('child-of-a-child', async (run) => {
    const last = await run.agent('last', { model: 'other', description: 'Knows it' });
    const child = await run.agent('child', {
      model: 'child',
      description: 'Asks around',
      subagents: { enabled: true, allowSelf: false, agent_ids: [last] },
    });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script('main', delegate(child), { text: ['Done'] });
    run.script('child', delegate(last), { text: ['They know it'] });
    run.script('other', { text: ['I know it'] });
    return SETUPS[entry]({ agent, question: 'Delegate' });
  });

  /* A team runs only when all of its agents can be read. */
  golden('team-without-a-member', async (run) => {
    const there = await run.agent('there', { model: 'other', description: 'Is there' });
    const gone = await run.agent('gone', { model: 'other', description: 'Is not' });
    const team = {
      type: 'team',
      name: 'Team',
      description: 'Looks things up',
      agent_ids: [there, gone],
      edges: [{ from: there, to: gone, edgeType: 'direct' }],
      entry_agent_id: there,
      result_agent_id: gone,
    };
    const child = await run.agent('child', {
      model: 'child',
      description: 'Has a team',
      subagents: { enabled: true, graphsEnabled: true, allowSelf: false, graphs: [team] },
    });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    await harness.client.expect(`/api/agents/${gone}`, {
      method: 'DELETE',
      token: harness.owner.token,
    });
    run.script('main', delegate(child), { text: ['Done'] });
    run.script('child', { text: ['I have no team'] });
    return SETUPS[entry]({ agent, question: 'Delegate' });
  });
}

/** Lets another account see an agent in the app, or also use it through the API. */
async function share(agent: string, user: string, types: Record<string, string>): Promise<void> {
  const stored = await harness.store.db.collection('agents').findOne({ id: agent });
  for (const [type, accessRoleId] of Object.entries(types)) {
    await harness.client.expect(`/api/permissions/${type}/${String(stored?._id)}`, {
      method: 'PUT',
      token: harness.owner.token,
      body: { updated: [{ type: 'user', id: user, accessRoleId }], removed: [] },
    });
  }
}

for (const route of ROUTES) {
  /* The caller sees the second agent in the app only, so a run through the API goes on without it. */
  record(harness, `entries/handoff-not-for-the-api-${route}`, async (run) => {
    const guest = await harness.register(`guest-${route}`);
    run.names.name(guest.id, 'guest');
    const child = await run.agent('child', { model: 'child', tools: ['echo_mcp_plain'] });
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    await share(child, guest.id, { agent: 'agent_viewer' });
    await share(agent, guest.id, { agent: 'agent_viewer', remoteAgent: 'remoteAgent_viewer' });
    run.script(
      'main',
      { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] },
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
      { text: ['I did it myself'] },
    );
    return { answer: await remote.post(route, ask(route, agent, 'Hand it over'), guest.key) };
  });

  /* The run goes on at its first agent, which can start nothing itself and still reads the result. */
  record(harness, `entries/handoff-with-a-background-tool-${route}`, async (run) => {
    const child = await run.agent('child', {
      model: 'child',
      tools: ['echo_mcp_plain'],
      tool_options: { echo_mcp_plain: { run_in_background: true } },
    });
    const agent = await run.agent('main');
    await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    const args = { value: 'one', run_in_background: true };
    run.script('main', { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] });
    run.script('child', { tools: [{ name: 'echo_mcp_plain', args }] }, { text: ['It runs. '] });
    run.script('main', { tools: [check(0)] }, { text: ['It said one'] });
    return { answer: await remote.post(route, ask(route, agent, 'Hand it over')) };
  });
}
