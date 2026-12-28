import assert from 'node:assert/strict';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import type { Case, Seen } from './harness.mts';
import { golden, setup } from './harness.mts';
import { MODELS } from './config.mts';
import { arrived, ask, askAboutFile, ENTRIES, pdfs, received, Remote, ROUTES } from './remote.mts';
import { Gate } from './timeline.mts';
import { at, text } from './json.mts';

/** Chat Completions and Responses, each as one JSON answer and as a stream. */
const harness = setup();
const remote = new Remote(harness);

for (const entry of ENTRIES) {
  const { route, mode } = entry;
  const name = (label: string) => `${route}-${mode}/${label}`;

  golden(harness, name('plain'), async (run) => {
    const agent = await run.agent('main', { instructions: 'Be brief.' });
    run.script('main', { reasoning: 'A greeting.', text: ['Hello', ' there'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Hi')) };
  });

  golden(harness, name('mcp-headers'), async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_bound', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    return { answer: await remote.run(entry, ask(route, agent, 'Use the tool')) };
  });

  golden(harness, name('step-limit'), async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'], recursion_limit: 3 });
    const look = (value: string) => ({ tools: [{ name: 'echo_mcp_plain', args: { value } }] });
    run.script('main', look('one'), look('two'));
    return { answer: await remote.run(entry, ask(route, agent, 'Look around')) };
  });

  golden(harness, name('mcp-parent-header'), async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_parented', 'echo_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_parented', args: { value: 'one' } }] },
      { text: ['Done'] },
    );
    return { answer: await remote.run(entry, ask(route, agent, 'Use the tool')) };
  });

  golden(harness, name('mcp-sign-in'), async (run) => {
    const agent = await run.agent('main', {
      tools: ['echo_mcp_plain', 'sys__all__sys_mcp_locked'],
    });
    run.script('main', { text: ['One server is missing'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Hi')) };
  });

  golden(harness, name('parallel-tools'), async (run) => {
    harness.mcp.together = 2;
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    run.script(
      'main',
      {
        text: ['Looking'],
        tools: [
          { name: 'echo_mcp_plain', args: { value: 'one' } },
          { name: 'echo_mcp_plain', args: { value: 'two' } },
        ],
      },
      { text: ['Done'] },
    );
    return { answer: await remote.run(entry, ask(route, agent, 'Use the tool twice')) };
  });

  golden(harness, name('provider-anthropic'), async (run) => {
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
    return { answer: await remote.run(entry, ask(route, agent, 'Use the tool')) };
  });

  golden(harness, name('file'), async (run) => {
    const agent = await run.agent('native', { model: 'native' });
    run.script('native', { text: ['Green'] });
    return { answer: await remote.run(entry, askAboutFile(route, agent, 'What colour?')) };
  });

  golden(harness, name('approval'), async (run) => {
    const agent = await run.agent('main', { tools: ['guarded_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'guarded_mcp_plain', args: { value: 'one' } }] },
      { text: ['It was refused'] },
    );
    return { answer: await remote.run(entry, ask(route, agent, 'Use the tool')) };
  });

  golden(harness, name('no-answer'), async (run) => {
    const agent = await run.agent('main');
    run.script('main', { finish: 'MALFORMED_FUNCTION_CALL' });
    return { answer: await remote.run(entry, ask(route, agent, 'Say something')) };
  });

  golden(harness, name('question'), async (run) => {
    const agent = await run.agent('main', { tools: ['ask_user_question'] });
    run.script(
      'main',
      { tools: [{ name: 'ask_user_question', args: { question: 'Which colour?' } }] },
      { text: ['I could not ask'] },
    );
    return { answer: await remote.run(entry, ask(route, agent, 'Paint it')) };
  });

  golden(harness, name('picture'), async (run) => {
    const agent = await run.agent('main', { tools: ['draw_mcp_plain'] });
    const question = ask(route, agent, 'Draw');
    const saved = new Gate();
    run.script('main', { tools: [{ name: 'draw_mcp_plain', args: {} }] });
    run.script('main', { text: ['Here it is'], wait: saved });
    if (mode === 'json') {
      saved.open();
      return { answer: await remote.run(entry, question) };
    }
    const stream = await remote.open(route, question);
    /* The picture is saved beside the run, so the answer waits for it to keep one order. */
    await arrived(stream, '_img_');
    saved.open();
    await stream.ended;
    const answer = received(stream);
    if (route !== 'responses') return { answer };
    const event = stream.frames.find((frame) => frame.event === 'librechat:attachment');
    const token = harness.owner.key;
    const { status, type } = await harness.client.send(text(event, 'data', 'attachment', 'url'), {
      token,
    });
    return { answer, download: { status, type } };
  });

  golden(harness, name('error-before-first-token'), async (run) => {
    const agent = await run.agent('main');
    run.script('main', { refuse: { status: 400, message: 'The provider said no' } });
    return { answer: await remote.run(entry, ask(route, agent, 'Hi')) };
  });

  golden(harness, name('error-after-first-token'), async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Half an ans'], cut: true });
    return { answer: await remote.run(entry, ask(route, agent, 'Hi')) };
  });

  golden(harness, name('subagent'), async (run) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    run.script('main', { text: ['Done'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Delegate')) };
  });

  golden(harness, name('subagent-mcp-sign-in'), async (run) => {
    const child = await run.agent('child', {
      model: 'child',
      description: 'Looks things up',
      tools: ['echo_mcp_plain', 'sys__all__sys_mcp_locked'],
    });
    const agent = await run.agent('main', {
      subagents: { enabled: true, allowSelf: false, agent_ids: [child] },
    });
    /* The child loads once it is chosen, so its missing server is found in the middle of the run. */
    run.script(
      'main',
      { tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: child } }] },
      { text: ['Done'] },
    );
    run.script('child', { text: ['One server is missing'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Delegate')) };
  });

  golden(harness, name('subagent-graph'), async (run) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const team = {
      type: 'team',
      name: 'Team',
      description: 'Looks things up',
      agent_ids: [child],
      edges: [],
      entry_agent_id: child,
      result_agent_id: child,
    };
    const agent = await run.agent('main', {
      subagents: { enabled: true, graphsEnabled: true, allowSelf: false, graphs: [team] },
    });
    run.script(
      'main',
      { tools: [{ name: 'subagent', args: { description: 'Look', subagent_type: 'team' } }] },
      { text: ['Done'] },
    );
    run.script('child', { text: ['Found it'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Delegate')) };
  });

  golden(harness, name('handoff'), async (run) => {
    const child = await run.agent('child', { model: 'child', description: 'Looks things up' });
    const agent = await run.agent('main');
    await run.change(agent, { edges: [{ from: agent, to: child, edgeType: 'handoff' }] });
    run.script('main', { tools: [{ name: `lc_transfer_to_${child}`, args: {} }] });
    run.script('child', { text: ['I have it now'] });
    return { answer: await remote.run(entry, ask(route, agent, 'Hand it over')) };
  });

  golden(harness, name('continued'), async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Blue'] }, { text: ['You asked for a colour'] });
    const first = await remote.post(route, ask(route, agent, 'A colour?', { store: true }));
    const id = text(first.body, 'id');
    const second =
      route === 'completions'
        ? {
            model: agent,
            messages: [
              { role: 'user', content: 'A colour?' },
              { role: 'assistant', content: 'Blue' },
              { role: 'user', content: 'What did I ask?' },
            ],
          }
        : ask(route, agent, 'What did I ask?', { store: true, previous_response_id: id });
    return { first, second: await remote.run(entry, second) };
  });
}

for (const route of ROUTES) {
  golden(harness, `${route}-json/caller-leaves`, async (run) => {
    const agent = await run.agent('main');
    /* No text: the caller cannot see how much of it the app has read, and that much is charged. */
    run.script('main', { hold: new Gate() });
    const asked = remote.begin(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('provider', 'golden-main held');
    asked.leave();
    return { answer: await asked.ended };
  });

  for (const allowed of [true, false]) {
    golden(harness, `${route}-json/project${allowed ? '' : '-not-allowed'}`, async (run) => {
      const { token } = harness.owner;
      const agent = await run.agent('main');
      run.script('main', { text: ['Blue'] }, { text: ['Red'] });
      const first = await remote.post('responses', ask('responses', agent, 'Hi', { store: true }));
      const parent = text(first.body, 'id');
      const stored = await harness.store.db.collection('messages').findOne({ messageId: parent });
      const conversation = text(stored, 'conversationId');
      const project = await harness.client.expect('/api/projects', {
        token,
        body: { name: 'Golden', instructions: 'Answer in rhyme.' },
      });
      await harness.client.expect(`/api/projects/conversations/${conversation}`, {
        method: 'PUT',
        token,
        body: { projectId: text(project, '_id') },
      });
      const place =
        route === 'completions'
          ? { conversation_id: conversation, parent_message_id: parent }
          : { previous_response_id: parent };
      await projects(allowed);
      const answer = await remote.post(route, ask(route, agent, 'And now?', place));
      await projects(true);
      return { answer };
    });
  }

  golden(harness, `${route}-stream/caller-leaves`, async (run) => {
    const agent = await run.agent('main');
    run.script('main', { text: ['Half an ans'], hold: new Gate() });
    const stream = await remote.open(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('client', 'answer first event');
    await harness.timeline.reached('provider', 'golden-main held');
    /* The app has read what its caller has, and charges for that much. */
    await arrived(stream, 'Half an ans');
    stream.leave();
    await stream.ended;
    return { answer: { status: stream.status } };
  });

  golden(harness, `${route}-stream/caller-leaves-during-a-tool`, async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    run.script('main', { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] });
    harness.mcp.holdTool = new Gate();
    const stream = await remote.open(route, ask(route, agent, 'Use the tool'));
    await harness.timeline.reached('mcp', 'plain echo');
    stream.leave();
    await stream.ended;
    return { answer: { status: stream.status } };
  });

  golden(harness, `${route}-stream/error-after-a-tool`, async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
    run.script(
      'main',
      { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
      { refuse: { status: 400, message: 'The provider said no' } },
    );
    const stream = await remote.open(route, ask(route, agent, 'Use the tool'));
    await stream.ended;
    return { answer: received(stream) };
  });

  golden(harness, `${route}-stream/text-while-it-is-written`, async (run) => {
    const agent = await run.agent('main');
    const hold = new Gate();
    run.script('main', { text: ['Half an answer'], hold });
    const stream = await remote.open(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('provider', 'golden-main held');
    /* The provider has not finished, so text that only comes with the end never arrives here. */
    await arrived(stream, 'Half an answer');
    hold.open();
    await stream.ended;
    return { answer: received(stream) };
  });

  golden(harness, `${route}-stream/started`, async (run) => {
    const agent = await run.agent('main', { tools: ['echo_mcp_bound'] });
    run.script('main', { text: ['Done'] });
    const hold = new Gate();
    harness.mcp.hold = hold;
    const opening = remote.open(route, ask(route, agent, 'Hi'));
    await harness.timeline.reached('mcp', 'bound initialize');
    /* Long enough for an answer sent before the tools to arrive; none is expected. */
    await new Promise((resolve) => setTimeout(resolve, 300));
    const opened = harness.timeline.count('client');
    hold.open();
    const stream = await opening;
    await stream.ended;
    assert.equal(opened, 0, 'the two API routes answer only once the tools are loaded');
    return { answeredWhileToolsLoad: opened > 0 };
  });
}

golden(harness, 'completions-json/in-a-conversation', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_parented', 'echo_mcp_plain'] });
  run.script(
    'main',
    { text: ['Blue'] },
    { tools: [{ name: 'echo_mcp_parented', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const first = await remote.post('responses', ask('responses', agent, 'Hi', { store: true }));
  const parent = text(first.body, 'id');
  const stored = await harness.store.db.collection('messages').findOne({ messageId: parent });
  return {
    answer: await remote.post(
      'completions',
      ask('completions', agent, 'Use the tool', {
        conversation_id: text(stored, 'conversationId'),
        parent_message_id: parent,
      }),
    ),
  };
});

golden(harness, 'completions-json/tool-history', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script('main', { text: ['Done'] });
  const call = (id: string, value: string) => ({
    id,
    type: 'function',
    function: { name: 'echo_mcp_plain', arguments: JSON.stringify({ value }) },
  });
  const question = { role: 'user', content: 'Use the tool twice' };
  const calls = {
    role: 'assistant',
    content: 'Looking',
    tool_calls: [call('call_a', 'one'), call('call_b', 'two')],
  };
  const one = { role: 'tool', tool_call_id: 'call_a', content: 'plain echo one' };
  const two = { role: 'tool', tool_call_id: 'call_b', content: 'plain echo two' };
  const refusal = { role: 'assistant', content: [{ type: 'refusal', refusal: 'I cannot say' }] };
  const again = { role: 'user', content: 'Why not?' };
  return {
    answer: await remote.post('completions', {
      model: agent,
      messages: [question, calls, one, two, refusal, again],
    }),
    resultMissing: await remote.post('completions', {
      model: agent,
      messages: [question, calls, one, again],
    }),
  };
});

/** A stored completion, read back by its owner and by somebody else. */
async function storedCompletion(run: Case, stream: boolean): Promise<Seen> {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script(
    'main',
    { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const answer = await remote.run(
    { route: 'completions', mode: stream ? 'stream' : 'json' },
    ask('completions', agent, 'Use the tool', { store: true }),
  );
  const id = /chatcmpl-[\w-]+/.exec(JSON.stringify(answer))?.[0];
  assert.ok(id, 'the answer carries the id to read it by');
  const stranger = await harness.register(`stranger-${stream ? 'stream' : 'json'}`);
  const path = `/chat/completions/${id}`;
  return {
    answer,
    read: await remote.get(path),
    messages: await remote.get(`${path}/messages`),
    stranger: [
      await remote.get(path, stranger.key),
      await remote.get(`${path}/messages`, stranger.key),
    ],
  };
}

golden(harness, 'completions-json/stored', (run) => storedCompletion(run, false));
golden(harness, 'completions-stream/stored', (run) => storedCompletion(run, true));

/* The thread a subagent works in belongs to its parent's run; a caller cannot write into it. */
golden(harness, 'completions-json/stored-in-a-subagent-thread', async (run) => {
  const agent = await run.agent('main');
  run.script('main', { text: ['Blue'] }, { text: ['Not stored'] });
  const first = await remote.post('completions', ask('completions', agent, 'Hi', { store: true }));
  const messages = harness.store.db.collection('messages');
  const stored = await messages.findOne({ messageId: text(first.body, 'id') });
  const conversationId = text(stored, 'conversationId');
  await harness.store.db
    .collection('conversations')
    .updateOne(
      { conversationId },
      { $set: { subagentThread: { parentConversationId: 'parent' } } },
    );
  const again = (store: boolean) =>
    remote.post(
      'completions',
      ask('completions', agent, 'Again', { store, conversation_id: conversationId }),
    );
  return { stored: await again(true), notStored: await again(false) };
});

golden(harness, 'completions-json/file-refused', async (run) => {
  const agent = await run.agent('native', { model: 'native' });
  const content = [{ type: 'file', file: { file_id: 'not-mine' } }];
  const question = { role: 'user', content: 'Look it up' };
  const call = { id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const calls = { role: 'assistant', content: null, tool_calls: [call] };
  return {
    notFound: await remote.post('completions', {
      model: agent,
      messages: [{ role: 'user', content }],
    }),
    inAResult: await remote.post('completions', {
      model: agent,
      messages: [question, calls, { role: 'tool', tool_call_id: 'call_a', content }],
    }),
  };
});

golden(harness, 'responses-json/file-refused', async (run) => {
  const agent = await run.agent('native', { model: 'native' });
  const ask = (file: Json) =>
    remote.post('responses', {
      model: agent,
      input: [{ role: 'user', content: [{ type: 'input_file', ...file }] }],
    });
  return {
    notFound: await ask({ file_id: 'not-mine' }),
    /* Downloads are off until the operator names the sites they may come from. */
    download: await ask({ file_url: 'https://example.com/notes.txt' }),
  };
});

/* The model takes 100 pages. An earlier PDF makes room for a later one, and one message alone
 * cannot hold more. */
for (const route of ROUTES) {
  golden(harness, `${route}-json/pdf-pages`, async (run) => {
    const agent = await run.agent('native', {
      model: 'native',
      model_parameters: { maxContextTokens: 400_000 },
    });
    run.script('native', { text: ['Read'] });
    const list = route === 'completions' ? 'messages' : 'input';
    const post = (messages: Json[]) => remote.post(route, { model: agent, [list]: messages });
    return {
      earlier: await post([
        pdfs(route, { first: 60 }),
        { role: 'assistant', content: 'Read' },
        pdfs(route, { second: 60 }),
      ]),
      refused: await post([pdfs(route, { first: 60, second: 60 })]),
    };
  });
}

golden(harness, 'responses-json/file-continued', async (run) => {
  const agent = await run.agent('native', { model: 'native' });
  run.script('native', { text: ['Green'] }, { text: ['Still green'] });
  const first = await remote.post(
    'responses',
    askAboutFile('responses', agent, 'What colour?', { store: true }),
  );
  return {
    first,
    second: await remote.post(
      'responses',
      ask('responses', agent, 'And now?', {
        store: true,
        previous_response_id: text(first.body, 'id'),
      }),
    ),
  };
});

/* Anthropic reads a file that a caller's function returns. Chat Completions has no place for one in
 * a tool result, so the model gets its name. */
for (const model of ['main', 'native'] as const) {
  const file = {
    filename: 'notes.txt',
    file_data: `data:text/plain;base64,${Buffer.from('The sky is green.').toString('base64')}`,
  };
  const name = model === 'main' ? 'file-in-a-result' : 'file-in-a-result-anthropic';

  golden(harness, `responses-json/${name}`, async (run) => {
    const agent = await run.agent(model, { model });
    const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }];
    run.script(model, { tools: [{ name: 'lookup', args: {} }] }, { text: ['Read'] });
    const asked = await remote.post(
      'responses',
      ask('responses', agent, 'Look it up', { store: true, tools }),
    );
    const answered = await remote.post('responses', {
      model: agent,
      store: true,
      tools,
      previous_response_id: text(asked.body, 'id'),
      input: [
        {
          type: 'function_call_output',
          call_id: text(asked.body, 'output', 0, 'call_id'),
          output: [
            { type: 'input_text', text: 'Found' },
            { type: 'input_file', ...file },
          ],
        },
      ],
    });
    return { answered };
  });
}

golden(harness, 'responses-json/stored', async (run) => {
  const agent = await run.agent('main', { tools: ['echo_mcp_plain'] });
  run.script(
    'main',
    { tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }] },
    { text: ['Done'] },
  );
  const body = ask('responses', agent, 'Use the tool', { store: true });
  const answer = await remote.post('responses', body);
  return { answer, read: await remote.get(`/responses/${text(answer.body, 'id')}`) };
});

/* The settings that an answer reports are those of its run, also when it is read again. */
golden(harness, 'responses-json/settings', async (run) => {
  const agent = await run.agent('main', { model_parameters: { temperature: 0.2 } });
  run.script('main', { text: ['Done'] });
  const body = ask('responses', agent, 'Hello', { store: true, max_output_tokens: 500 });
  const answer = await remote.post('responses', body);
  const read = await remote.get(`/responses/${text(answer.body, 'id')}`);
  for (const key of ['temperature', 'max_output_tokens'])
    assert.equal(at(read.body, key), at(answer.body, key), key);
  return { answer, read };
});

/* Claude's signed thinking is only good for the model that wrote it. The second turn sends it back;
 * the third runs on another model, so on the visible history alone. */
golden(harness, 'responses-json/model-changed', async (run) => {
  const agent = await run.agent('native', { model: 'native', tools: ['echo_mcp_plain'] });
  run.script(
    'native',
    {
      reasoning: 'A tool helps.',
      text: ['Looking'],
      tools: [{ name: 'echo_mcp_plain', args: { value: 'one' } }],
    },
    { reasoning: 'That is all.', text: ['Done'] },
    { text: ['Still the same model'] },
  );
  run.script('successor', { text: ['Another model'] });
  const turn = (question: string, previous?: Reply) =>
    remote.post(
      'responses',
      ask('responses', agent, question, {
        store: true,
        ...(previous && { previous_response_id: text(previous.body, 'id') }),
      }),
    );
  const first = await turn('Use the tool');
  const same = await turn('Again?', first);
  await run.change(agent, { model: MODELS.successor });
  return { first, same, changed: await turn('And now?', same) };
});

/* A conversation that has outgrown the agent's window is summarized before the model answers. On
 * Responses the earlier signed thinking goes back with it, which once switched that off. */
for (const route of ROUTES) {
  golden(harness, `${route}-json/long-history`, async (run) => {
    const agent = await run.agent('native', { model: 'native' });
    const questions = ['One', 'Two', 'Three'].map(
      (word) => `${word}? ${'More words. '.repeat(250)}`,
    );
    run.script(
      'native',
      ...questions.map(() => ({ reasoning: 'Let me see.', text: ['Noted'] })),
      { text: ['Three questions were asked.'] },
      { reasoning: 'Easy.', text: ['That is all'] },
      ...(route === 'responses' ? [{ text: ['Still all'] }] : []),
    );
    const messages: Json[] = [];
    let previous: Json = {};
    const turn = async (question: string): Promise<Reply> => {
      messages.push({ role: 'user', content: question });
      const answer = await remote.post(
        route,
        route === 'responses'
          ? ask(route, agent, question, { store: true, ...previous })
          : { model: agent, messages },
      );
      messages.push({ role: 'assistant', content: 'Noted' });
      previous = { previous_response_id: text(answer.body, 'id') };
      return answer;
    };
    for (const question of questions) await turn(question);
    await run.change(agent, { model_parameters: { maxContextTokens: 1500 } });
    const answer = await turn('And now?');
    /** A stored reply keeps the summary, so the next turn makes none. */
    return { answer, ...(route === 'responses' && { next: await turn('Sure?') }) };
  });
}

golden(harness, 'responses-json/function-of-the-caller', async (run) => {
  const agent = await run.agent('main');
  const tools = [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }];
  run.script('main', { tools: [{ name: 'lookup', args: { key: 'a' } }] }, { text: ['It is 42'] });
  const body = ask('responses', agent, 'Look it up', { store: true, tools });
  const asked = await remote.post('responses', body);
  const answered = await remote.post('responses', {
    model: agent,
    store: true,
    tools,
    previous_response_id: text(asked.body, 'id'),
    input: [
      {
        type: 'function_call_output',
        call_id: text(asked.body, 'output', 0, 'call_id'),
        output: '42',
      },
    ],
  });
  return { asked, answered };
});

/** Whether the owner's role may use projects. */
async function projects(use: boolean): Promise<void> {
  await harness.client.expect('/api/admin/roles/ADMIN/permissions', {
    method: 'PATCH',
    token: harness.owner.token,
    body: { permissions: { PROJECTS: { USE: use } } },
  });
}
