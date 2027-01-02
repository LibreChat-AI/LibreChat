const jwt = require('jsonwebtoken');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { createHmac, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { MongoClient, ObjectId } = require('mongodb');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises');

const secret = 'prompt-prefix-test-secret';
const owner = new ObjectId();
const notes = 'Look a fact up before you answer.';
const remoteNotes = 'Ping before you answer.';
const NO_PARENT = '00000000-0000-0000-0000-000000000000';
const [recall, remember] = ['recall_fact', 'remember_fact'].map((name) => `${name}_mcp_facts`);

/** The real server in a process of its own, without a client build. */
const serverScript = `
  const [root, entry, config, api] = process.argv.slice(1);
  require(config).dist = root;
  const { MCPManager } = require(api);
  const { getInstructions } = MCPManager.prototype;
  MCPManager.prototype.getInstructions = async function (...args) {
    if (require('node:fs').existsSync('notes-down')) throw new Error('The registry timed out');
    return getInstructions.apply(this, args);
  };
  const { Server } = require('node:http');
  const { listen } = Server.prototype;
  Server.prototype.listen = function (...args) {
    this.once('listening', () => process.send(this.address().port));
    return listen.apply(this, args);
  };
  require(entry);
`;

const config = (provider, remote) => `version: 1.3.19
mcpSettings:
  allowedAddresses: ['127.0.0.1:${remote}']
mcpServers:
  remote:
    type: streamable-http
    url: http://127.0.0.1:${remote}/mcp
    serverInstructions: ${remoteNotes}
  facts:
    type: stdio
    command: node
    serverInstructions: ${notes}
    args: [${JSON.stringify(require.resolve('../../e2e/setup/fake-mcp-server.js'))}]
endpoints:
  allowedAddresses: ['127.0.0.1:${provider}']
  agents:
    capabilities: [deferred_tools, ask_user_question, tools, artifacts, file_search, schedule]
    events: { enabled: true }
  custom:
    - name: Claude
      provider: anthropic
      apiKey: test
      baseURL: http://127.0.0.1:${provider}
      models: { default: [claude-opus-5-6] }
      titleConvo: false
interface:
  agentEvents: { use: true, create: true }
  remoteAgents: { use: true, create: true }
  schedules: { use: true, minIntervalMinutes: 1 }
`;

/** One model answer as Anthropic streams it: a signed thought, then a text or a tool call. */
function answer(id, { text, call }, input_tokens = 1) {
  const blocks = [
    [
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'thinking_delta', thinking: `Thought ${id}` },
      { type: 'signature_delta', signature: `c2lnbmVk${id}` },
    ],
    call
      ? [
          { type: 'tool_use', id: `toolu_${id}`, name: call[0], input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) },
        ]
      : [
          { type: 'text', text: '' },
          { type: 'text_delta', text },
        ],
  ];
  const usage = { input_tokens, output_tokens: 1 };
  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', content: [], usage };
  return [
    { type: 'message_start', message },
    ...blocks.flatMap(([content_block, ...deltas], index) => [
      { type: 'content_block_start', index, content_block },
      ...deltas.map((delta) => ({ type: 'content_block_delta', index, delta })),
      { type: 'content_block_stop', index },
    ]),
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage },
    { type: 'message_stop' },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

/** A request as the blocks the provider caches, in its order, and how many a mark covers. */
function readPrefix({ tools = [], system = [], messages }) {
  const blocks = [...tools, ...system];
  for (const { role, content } of messages) {
    const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    blocks.push(...parts.map((part) => ({ role, ...part })));
  }
  return {
    marked: blocks.findLastIndex((block) => block.cache_control != null) + 1,
    blocks: blocks.map(({ cache_control: _, ...block }) => JSON.stringify(block)),
  };
}

describe('prompt prefix of a chat with Claude', () => {
  let root;
  let mongo;
  let db;
  let remote;
  let search;
  let server;
  let exit;
  let base;
  let agent;
  let diary;
  let painter;
  let script = [];
  let requests = [];
  let tokens = () => 1;

  const provider = createServer(async (req, res) => {
    const chunks = await req.toArray();
    const body = Buffer.concat(chunks).toString();
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(answer(requests.length, script.shift() ?? { text: 'Unexpected call' }, tokens(body)));
  });

  const headers = {
    'content-type': 'application/json',
    authorization: `Bearer ${jwt.sign({ id: owner.toString() }, secret)}`,
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0 Safari/537.36',
  };
  const until = async (read) => {
    for (;;) {
      const value = await read();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const api = async (method, path, body) => {
    /** A 503 means: ask again shortly. */
    const response = await until(async () => {
      const reply = await fetch(base + path, { method, headers, body: JSON.stringify(body) });
      return reply.status !== 503 && reply;
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };

  /** Plays the model's answers and waits until the turn has ended or asks the person. */
  const settle = async (chat) => {
    const { pendingAction } = await until(async () => {
      const status = await api('GET', `/api/agents/chat/status/${chat.id}`);
      return script.length === 0 && (status.pendingAction || !status.active) && status;
    });
    chat.action = pendingAction;
    if (pendingAction) return;
    const reply = await until(async () => {
      const last = (await api('GET', `/api/messages/${chat.id}`)).at(-1);
      return last && !last.isCreatedByUser && !last.unfinished && last;
    });
    chat.parent = reply.messageId;
  };
  const send = async (chat, text, answers, rest) => {
    script = answers;
    const { conversationId } = await api(
      'POST',
      `/api/agents/chat/${chat.model ? 'Claude' : 'agents'}`,
      {
        text,
        ...(chat.model
          ? { endpoint: 'Claude', endpointType: 'custom', model: chat.model }
          : { endpoint: 'agents', agent_id: chat.agent ?? agent }),
        messageId: randomUUID(),
        conversationId: chat.id ?? null,
        parentMessageId: chat.parent ?? NO_PARENT,
        ...rest,
      },
    );
    chat.id = conversationId;
    await settle(chat);
  };
  const decide = async (chat, answers, choice = { answers: { go: 'yes' } }) => {
    script = answers;
    await api('POST', '/api/agents/chat/resume', {
      endpoint: 'agents',
      agent_id: chat.agent ?? agent,
      conversationId: chat.id,
      actionId: chat.action.actionId,
      ...choice,
    });
    await settle(chat);
  };
  /** Each request that does not start with all that the one before it had marked for the cache. */
  const findRewrites = () =>
    requests.map(readPrefix).flatMap(({ blocks }, i, prefixes) => {
      if (i === 0) return [];
      const { blocks: sent, marked } = prefixes[i - 1];
      const at = sent.slice(0, marked).findIndex((block, index) => block !== blocks[index]);
      if (marked > 0 && at === -1) return [];
      return [{ request: i, block: at, was: sent[at], now: blocks[at] }];
    });

  const countIn = (text) => (request) => JSON.stringify(request).split(text).length - 1;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'prompt-prefix-'));
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const start = async (script, variable) => {
      const free = createServer().listen(0, '127.0.0.1');
      await once(free, 'listening');
      const { port } = free.address();
      free.close();
      const child = spawn(process.execPath, [require.resolve(script)], {
        env: { ...process.env, [variable]: `${port}` },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      await once(child.stdout, 'data');
      return [child, port];
    };
    let remotePort;
    let searchPort;
    [[remote, remotePort], [search, searchPort]] = await Promise.all([
      start('../../e2e/setup/fake-mcp-http-server.js', 'E2E_MCP_HTTP_PORT'),
      start('../../e2e/setup/fake-rag-server.js', 'E2E_RAG_API_PORT'),
    ]);
    await mkdir(join(root, 'logs'));
    await Promise.all([
      writeFile(join(root, 'index.html'), '<html><head></head><body></body></html>'),
      writeFile(join(root, 'librechat.yaml'), config(provider.address().port, remotePort)),
    ]);
    mongo = await MongoMemoryServer.create({
      instance: { args: process.platform === 'win32' ? [] : ['--nounixsocket'] },
    });
    const uri = mongo.getUri('prompt-prefix');
    db = await MongoClient.connect(uri);
    const user = { _id: owner, email: 'owner@example.test', role: 'ADMIN', provider: 'local' };
    await db.db().collection('users').insertOne(user);
    const entry = [
      require.resolve('./index'),
      require.resolve('~/config/paths'),
      require.resolve('@librechat/api'),
    ];
    server = spawn(process.execPath, ['-e', serverScript, root, ...entry], {
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        MONGO_URI: uri,
        CONFIG_PATH: join(root, 'librechat.yaml'),
        LIBRECHAT_LOG_DIR: join(root, 'logs'),
        JWT_SECRET: secret,
        RAG_API_URL: `http://127.0.0.1:${searchPort}`,
        HOST: '127.0.0.1',
        PORT: '0',
        DOMAIN_CLIENT: 'http://127.0.0.1',
        ALLOW_SOCIAL_LOGIN: 'false',
        USE_REDIS: 'false',
        SCHEDULES_SINGLE_PROCESS: 'true',
        AGENT_RUN_KEY_MAX: '100',
        AGENT_RUN_USER_MAX: '100',
        MEILI_NO_SYNC: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', (chunk) => {
        output = (output + chunk).slice(-4000);
      });
    }
    exit = once(server, 'exit');
    const [port] = await Promise.race([
      once(server, 'message'),
      exit.then(([code]) => {
        throw new Error(`The server exited with ${code}:\n${output}`);
      }),
    ]);
    base = `http://127.0.0.1:${port}`;
    await until(async () => (await fetch(`${base}/readyz`)).ok);
    await until(async () => (await api('GET', '/api/mcp/tools')).servers?.facts?.tools?.length);
    const created = await api('POST', '/api/agents', {
      name: 'Prefix',
      provider: 'Claude',
      model: 'claude-opus-5-6',
      instructions: 'Answer from the facts.',
      artifacts: 'default',
      tools: ['sys__server__sys_mcp_facts', recall, remember, 'ask_user_question'],
      tool_options: { [remember]: { defer_loading: true } },
    });
    agent = created.id;
    const dated = { name: 'Diary', provider: 'Claude', model: 'claude-opus-5-6' };
    const instructions = 'You keep a diary. It is {{current_datetime}}.';
    diary = (await api('POST', '/api/agents', { ...dated, instructions })).id;
    const small = {
      model_parameters: { maxContextTokens: 12_000 },
      tools: ['sys__server__sys_mcp_facts', remember, 'ask_user_question'],
    };
    painter = (await api('POST', '/api/agents', { ...dated, ...small, name: 'Painter' })).id;
  }, 90_000);

  beforeEach(() => {
    requests = [];
  });

  afterAll(async () => {
    remote?.kill('SIGKILL');
    search?.kill('SIGKILL');
    server?.kill('SIGKILL');
    await exit;
    provider.closeAllConnections();
    provider.close();
    await db?.close();
    await mongo?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('keeps what was sent when the next message follows a turn with tools', async () => {
    const chat = {};
    await send(chat, 'First', [{ call: [recall, {}] }, { text: 'One' }]);
    await send(chat, 'Second', [{ call: [recall, {}] }, { text: 'Two' }]);
    await send(chat, 'Third', [{ text: 'Three' }]);
    expect(requests).toHaveLength(5);
    expect(findRewrites()).toEqual([]);
  });

  it('keeps the time a chat began at, and says with each message when it was sent', async () => {
    const chat = { agent: diary };
    await send(chat, 'First', [{ text: 'One' }]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await send(chat, 'Second', [{ text: 'Two' }]);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    await send(chat, 'Third', [{ text: 'Three' }]);
    expect(requests).toHaveLength(3);
    expect(findRewrites()).toEqual([]);
    const TIME = /\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/;
    const began = JSON.stringify(requests[2].system).match(TIME)[0];
    const sent = requests[2].messages
      .filter(({ role }) => role === 'user')
      .map(({ content }) => JSON.stringify(content).match(`Message sent: (${TIME.source})`)[1]);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toBe(began);
    expect(new Set(sent).size).toBe(3);
  });

  it('checks the arguments of a tool called through call_tool before the tool gets them', async () => {
    const chat = {};
    await send(chat, 'Note it', [
      { call: ['call_tool', { name: remember, arguments: { fact: 42 } }] },
      { text: 'That failed' },
    ]);
    const told = JSON.stringify(requests.at(-1).messages);
    expect(told).toContain('input failed schema validation. Invalid field types: fact');
    expect(told).not.toContain('noted:');
    await send(chat, 'Again', [{ text: 'Later' }]);
    expect(findRewrites()).toEqual([]);
  });

  it('keeps what was sent when a turn finds a tool, asks the person and goes on', async () => {
    const chat = {};
    const question = { id: 'go', question: 'Go on?' };
    const fact = { name: remember, arguments: { fact: 'Water is wet' } };
    await send(chat, 'Note it', [
      { call: ['tool_search', { query: 'remember fact' }] },
      { call: ['ask_user_question', { questions: [question] }] },
    ]);
    expect(chat.action).toBeDefined();
    await decide(chat, [{ call: ['call_tool', fact] }, { text: 'Noted' }]);
    expect(JSON.stringify(requests.at(-1).messages)).toContain('noted: Water is wet');
    await send(chat, 'And now?', [{ text: 'Still noted' }]);
    expect(requests).toHaveLength(5);
    expect(findRewrites()).toEqual([]);
  });

  it('still has the newest answer after a summary in the middle of a run, and then all', async () => {
    const chat = { agent: painter };
    for (const colour of ['Pale green', 'Soft grey', 'Deep blue']) {
      const question = { id: 'go', question: 'Which colour?' };
      const answer = `${colour}, and ${'keep it as it is, '.repeat(8)}please`;
      await send(chat, 'Paint it', [{ call: ['ask_user_question', { questions: [question] }] }]);
      await decide(chat, [{ text: 'Fine' }], { answers: { go: answer } });
    }
    await send(chat, 'Five more words for it. '.repeat(900), [{ text: 'Second' }]);
    await send(chat, 'Three', [
      { call: [remember, { fact: 'Paint dries slowly here. '.repeat(600) }] },
      { text: 'So far we painted' },
      { text: 'Third' },
    ]);
    const count = (request) =>
      ['So far we painted', 'Five more', 'Pale green', 'Soft grey', 'Deep blue'].map((text) =>
        countIn(text)(request),
      );
    expect(count(requests.at(-1))).toEqual([1, 0, 0, 0, 1]);
    await send(chat, 'Four', [{ text: 'Fourth' }]);
    expect(count(requests.at(-1))).toEqual([1, 0, 1, 1, 2]);
    await send(chat, 'Five', [{ text: 'Fifth' }]);
    expect(count(requests.at(-1))).toEqual([1, 0, 1, 1, 2]);
  });

  it('lists the tools to search for at the start, and tells a new one in a note', async () => {
    const searcher = { name: 'Searcher', provider: 'Claude', model: 'claude-opus-5-6' };
    const own = 'sys__server__sys_mcp_facts';
    const defer = (...names) => ({
      tools: [own, ...names],
      tool_options: Object.fromEntries(names.map((name) => [name, { defer_loading: true }])),
    });
    const made = await api('POST', '/api/agents', { ...searcher, ...defer(recall) });
    const change = (tools) => api('PATCH', `/api/agents/${made.id}`, tools);
    const chat = { agent: made.id };
    await send(chat, 'First', [{ text: 'One' }]);
    await change(defer(recall, remember));
    await send(chat, 'Second', [{ text: 'Two' }]);
    await send(chat, 'Third', [{ text: 'Three' }]);
    const readList = ({ tools }) =>
      tools.find(({ name }) => name === 'tool_search').description.split('parameters):\n')[1];
    expect(requests.map(readList)).toEqual(Array(3).fill('facts: recall_fact'));
    const count = ({ messages }) => JSON.stringify(messages).split('remember_fact(…)').length - 1;
    expect(requests.map(count)).toEqual([0, 1, 1]);
    expect(findRewrites()).toEqual([]);

    await change(defer(remember));
    await send(chat, 'Fourth', [{ text: 'Four' }]);
    await send(chat, 'Fifth', [{ text: 'Five' }]);
    for (const request of requests.slice(3)) {
      expect(readList(request)).toBe('facts: remember_fact(…)');
      expect(JSON.stringify(request)).not.toContain('recall_fact');
    }
    await change({ tools: [own, 'ask_user_question'] });
    await send(chat, 'Sixth', [{ text: 'Six' }]);
    await send(chat, 'Seventh', [{ text: 'Seven' }]);
    for (const request of requests.slice(5)) {
      expect(JSON.stringify(request)).not.toContain('remember_fact');
    }
    expect(findRewrites().map(({ request }) => request)).toEqual([3, 5]);
  });

  it.each([['approve'], ['reject']])(
    'sends the model its call and the result, and nothing behind, after the person says %s',
    async (decision) => {
      const planner = { name: 'Planner', provider: 'Claude', model: 'claude-opus-5-6' };
      const made = await api('POST', '/api/agents', { ...planner, tools: ['schedule'] });
      const chat = { agent: made.id };
      const plan = { name: 'Digest', prompt: 'Sum up', in_minutes: 120 };
      const call = ['call_tool', { name: 'create_schedule', arguments: JSON.stringify(plan) }];
      await send(chat, 'Plan it', [
        { call: ['tool_search', { query: 'create_schedule' }] },
        { call },
      ]);
      const [{ tool_call_id }] = chat.action.payload.action_requests;
      await decide(chat, [{ text: 'Done' }], { decisions: [{ tool_call_id, decision }] });
      expect(chat.action).toBeFalsy();
      const [asked, result] = requests.at(-1).messages.slice(-2);
      expect(asked.content.at(-1)).toMatchObject({
        id: tool_call_id,
        name: call[0],
        input: call[1],
      });
      expect(result.content).toMatchObject([{ type: 'tool_result', tool_use_id: tool_call_id }]);
      const { schedules } = await api('GET', '/api/schedules');
      const own = schedules.filter(({ agent_id }) => agent_id === made.id);
      expect(own).toHaveLength(decision === 'approve' ? 1 : 0);
      expect(findRewrites()).toEqual([]);
    },
  );

  it('shows what tool calls take of the context, also through call_tool', async () => {
    /** As a provider counts: all that was sent, its tools included. */
    tokens = (body) => Math.ceil(body.length / 2);
    const chat = {};
    const call = ['call_tool', { name: remember, arguments: JSON.stringify({ fact: 'Wet' }) }];
    await send(chat, 'Note it', [{ call: [recall, {}] }, { call }, { text: 'Noted' }]);
    const sent = tokens(JSON.stringify(requests.at(-1)));
    tokens = () => 1;
    const { metadata } = (await api('GET', `/api/messages/${chat.id}`)).at(-1);
    const { instructionTokens, messageTokens, toolMessageTokens, toolTokenCounts } =
      metadata.contextUsage.breakdown;
    expect(instructionTokens + messageTokens).toBe(sent);
    expect(toolTokenCounts.call_tool).toBeGreaterThan(0);
    expect(toolMessageTokens).toBeGreaterThan(0);
    expect(toolMessageTokens).toBeLessThanOrEqual(messageTokens);
  });

  const quote = 'Quote prices in EUR.';
  const createProject = async () =>
    (await api('POST', '/api/projects', { name: 'Prices', instructions: quote }))._id;
  const moveTo = (chat, projectId) =>
    api('PUT', `/api/projects/conversations/${chat.id}`, { projectId });
  const allowProjects = (USE) =>
    api('PATCH', '/api/admin/roles/ADMIN/permissions', { permissions: { PROJECTS: { USE } } });
  /** Each way a project is not there for the person any more, and the way back where there is one. */
  const LOSSES = {
    'the right to projects is taken away': [() => allowProjects(false), () => allowProjects(true)],
    'the project is deleted': [(_, id) => api('DELETE', `/api/projects/${id}`)],
    'the chat is moved out': [(chat) => moveTo(chat, null), moveTo],
    'its instructions are emptied': [
      (_, id) => api('PATCH', `/api/projects/${id}`, { instructions: '' }),
      (_, id) => api('PATCH', `/api/projects/${id}`, { instructions: quote }),
    ],
  };
  const countQuotes = () =>
    requests.map((request) => JSON.stringify(request).split(quote).length - 1);

  it('sends nothing of a project that is gone while a run waits for the person', async () => {
    const chat = {};
    const id = await createProject();
    const question = { id: 'go', question: 'Go on?' };
    const call = ['ask_user_question', { questions: [question] }];
    await send(chat, 'First', [{ call }], { chatProjectId: id });
    expect(countQuotes()).toEqual([1]);
    await api('DELETE', `/api/projects/${id}`);
    await expect(decide(chat, [])).rejects.toThrow('PROJECT_CONTEXT_CHANGED');
    chat.parent = (await api('GET', `/api/messages/${chat.id}`)).at(-1).messageId;
    await send(chat, 'Second', [{ text: 'Two' }]);
    await send(chat, 'Third', [{ text: 'Three' }]);
    expect(countQuotes()).toEqual([1, 0, 0]);
    expect(findRewrites().map(({ request }) => request)).toEqual([1]);
  });

  const upload = async (name, fields) => {
    const form = new FormData();
    Object.entries({
      endpoint: 'agents',
      file_id: randomUUID(),
      message_file: 'true',
      ...fields,
    }).forEach(([k, v]) => form.append(k, v));
    form.append('file', new Blob([`All about ${name}`], { type: 'text/plain' }), name);
    const { 'content-type': _type, ...auth } = headers;
    const response = await fetch(`${base}/api/files`, {
      method: 'POST',
      headers: auth,
      body: form,
    });
    const body = await response.json();
    expect(body).toMatchObject({ file_id: expect.any(String), embedded: true });
    const { file_id, filepath, type, filename } = body;
    return { file_id, filepath, type, filename };
  };

  it('keeps what was sent while files are added, and lists none that was left out', async () => {
    const reader = { name: 'Reader', provider: 'Claude', model: 'claude-opus-5-6' };
    const made = await api('POST', '/api/agents', { ...reader, tools: ['file_search'] });
    const chat = { agent: made.id };
    const search = { tool_resource: 'file_search' };
    const plan = await upload('plan.txt', search);
    await send(chat, 'First', [{ text: 'One' }], { files: [plan] });
    await send(chat, 'Second', [{ text: 'Two' }]);
    await send(chat, 'Third', [{ text: 'Three' }], { files: [await upload('offer.txt', search)] });
    await send(chat, 'Fourth', [{ text: 'Four' }]);
    const listed = (request) =>
      [...JSON.stringify(request).matchAll(/\\t- (\w+\.txt)/g)].map(([, name]) => name);
    expect(listed(requests[0])).toEqual(['plan.txt']);
    expect(listed(requests[3]).sort()).toEqual(['offer.txt', 'plan.txt', 'plan.txt']);
    expect(findRewrites()).toEqual([]);
    await api('POST', `/api/convos/${chat.id}/files/exclusion`, {
      fileIds: [plan.file_id],
      excluded: true,
    });
    await send(chat, 'Fifth', [{ text: 'Five' }]);
    await send(chat, 'Sixth', [{ text: 'Six' }]);
    expect(requests.slice(4).map(listed)).toEqual([['offer.txt'], ['offer.txt']]);
    expect(findRewrites().map(({ request }) => request)).toEqual([4]);
  });

  const trash = ({ file_id }) => api('POST', `/api/files/trash/${file_id}`);
  const leaveOut = ({ file_id }, { id }) =>
    api('POST', `/api/convos/${id}/files/exclusion`, { fileIds: [file_id], excluded: true });
  it.each([
    ['in Trash', trash],
    ['left out', leaveOut],
  ])(
    'ends a run whose file is %s while it waits, and the next message goes on',
    async (_, lose) => {
      const reader = { name: 'Waiter', provider: 'Claude', model: 'claude-opus-5-6' };
      const tools = ['file_search', 'schedule'];
      const made = await api('POST', '/api/agents', { ...reader, tools });
      const chat = { agent: made.id };
      const readStart = async () => {
        const query = { conversationId: chat.id };
        return (await db.db().collection('conversations').findOne(query)).contextAnchor;
      };
      const plan = await upload('plan.txt', { tool_resource: 'file_search' });
      await send(chat, 'First', [{ text: 'One' }], { files: [plan] });
      const start = await readStart();
      expect(JSON.stringify(start)).toContain('plan.txt');
      const digest = JSON.stringify({ name: 'Digest', prompt: 'Sum up', in_minutes: 120 });
      await send(chat, 'Second', [
        { call: ['tool_search', { query: 'create_schedule' }] },
        { call: ['call_tool', { name: 'create_schedule', arguments: digest }] },
      ]);
      const [{ tool_call_id }] = chat.action.payload.action_requests;
      await lose(plan, chat);

      await decide(chat, [], { decisions: [{ tool_call_id, decision: 'approve' }] });
      const ended = (await api('GET', `/api/messages/${chat.id}`)).at(-1);
      expect(ended.content.at(-1)).toMatchObject({ error: '{"type":"file_unavailable"}' });
      expect(requests).toHaveLength(3);
      expect(await readStart()).toEqual(start);

      await send(chat, 'Third', [{ text: 'Three' }]);
      await send(chat, 'Fourth', [{ text: 'Four' }]);
      const listed = requests.map((request) => JSON.stringify(request).includes('\\t- plan.txt'));
      expect(listed).toEqual([true, true, true, false, false]);
      expect(findRewrites().map(({ request }) => request)).toEqual([3]);
    },
  );

  describe('of a model chosen directly', () => {
    const passage = 'Either party may terminate';
    const count = (text) =>
      requests.map((request) => JSON.stringify(request).split(text).length - 1);
    const uploadPlan = () =>
      upload('plan.txt', { endpoint: 'Claude', tool_resource: 'file_search' });
    const switched = (file_search, mcp) => ({
      ephemeralAgent: { ...(mcp && { mcp }), ...(file_search != null && { file_search }) },
    });

    it('sends passages that an older version found once, and starts over once for the tool', async () => {
      const chat = { model: 'claude-opus-5-6' };
      const plan = await uploadPlan();
      await send(chat, 'First', [{ text: 'One' }], { files: [plan], ...switched(false) });
      /** What the search of an older version left with the message. */
      const value = JSON.stringify({ owners: [plan.file_id], text: `${passage} at any time.` });
      const first = { conversationId: chat.id, text: 'First' };
      const found = { $push: { contextUpdates: { key: 'rag', value } } };
      await db.db().collection('messages').updateOne(first, found);
      await send(chat, 'Second', [{ text: 'Two' }]);
      await send(chat, 'Third', [{ text: 'Three' }]);
      await send(chat, 'Fourth', [{ text: 'Four' }]);
      expect(count(passage)).toEqual([0, 1, 1, 1]);
      expect(count('`file_search` are now available')).toEqual([0, 1, 1, 1]);
      expect(findRewrites().map(({ request }) => request)).toEqual([1]);

      const change = { fileIds: [plan.file_id], excluded: true };
      await api('POST', `/api/convos/${chat.id}/files/exclusion`, change);
      await send(chat, 'Fifth', [{ text: 'Five' }]);
      await send(chat, 'Sixth', [{ text: 'Six' }]);
      expect(count(passage).slice(4)).toEqual([0, 0]);
      expect(findRewrites().map(({ request }) => request)).toEqual([1, 4]);
    });

    /** Without any tool, `call_tool` is new in the tools too, which the provider reads first. */
    it.each([
      ['with other tools', ['facts'], [4]],
      ['without tools', undefined, [1, 4]],
    ])(
      'tells of File Search with the first file, and of nothing once it is off: %s',
      async (_, mcp, rewrites) => {
        const chat = { model: 'claude-opus-5-6' };
        const readStart = async () => {
          const query = { conversationId: chat.id };
          return (await db.db().collection('conversations').findOne(query)).contextAnchor;
        };
        await send(chat, 'First', [{ text: 'One' }], switched(undefined, mcp));
        const start = await readStart();
        const search = { name: 'file_search', arguments: JSON.stringify({ query: 'rag-hit' }) };
        await send(chat, 'Second', [{ call: ['call_tool', search] }, { text: 'Two' }], {
          files: [await uploadPlan()],
          ...switched(undefined, mcp),
        });
        await send(chat, 'Third', [{ text: 'Three' }], switched(undefined, mcp));
        expect(await readStart()).toEqual(start);
        expect(count('`file_search` are now available')).toEqual([0, 1, 1, 1]);
        expect(count(passage)).toEqual([0, 0, 1, 1]);

        await send(chat, 'Fourth', [{ text: 'Four' }], switched(false, mcp));
        await send(chat, 'Fifth', [{ text: 'Five' }], switched(false, mcp));
        expect(count('now available').slice(4)).toEqual([0, 0]);
        expect(count('\\t- plan.txt').slice(4)).toEqual([0, 0]);
        expect(findRewrites().map(({ request }) => request)).toEqual(rewrites);
      },
    );
  });

  describe.each(['the web chat', 'the Responses API'])('with %s', (way) => {
    let key;
    const ask = async (chat, text, reply) => {
      if (way === 'the web chat') return send(chat, text, [{ text: reply }]);
      key ??= (await api('POST', '/api/api-keys', { name: 'Prefix' })).key;
      script = [{ text: reply }];
      const response = await fetch(`${base}/api/agents/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: chat.agent ?? agent,
          input: text,
          store: true,
          previous_response_id: chat.parent,
        }),
      });
      const body = await response.json();
      expect(JSON.stringify(body)).toContain(reply);
      chat.parent = body.id;
      const query = { messageId: body.id };
      const row = await until(() => db.db().collection('messages').findOne(query));
      chat.id = row.conversationId;
    };
    const readStored = async ({ id }) => {
      const query = { conversationId: id };
      const { contextAnchor } = await db.db().collection('conversations').findOne(query);
      const rows = await db
        .db()
        .collection('messages')
        .find(query)
        .sort({ createdAt: 1 })
        .toArray();
      const sent = rows.filter((row) => row.isCreatedByUser);
      return { start: JSON.stringify(contextAnchor), sent };
    };
    const without = async (run) => {
      await writeFile(join(root, 'notes-down'), '');
      await run().finally(() => rm(join(root, 'notes-down')));
    };

    it.each([
      ['keeps what was sent in the three turns after an answered question', 1, [1, 2, 2, 2]],
      ['tells an answer with every message of a long chat, and keeps them', 900, [1, 2, 3, 4]],
    ])('%s', async (_name, length, told) => {
      const chat = { agent: painter };
      const question = { id: 'go', question: 'Which colour?' };
      await send(chat, 'Paint it', [{ call: ['ask_user_question', { questions: [question] }] }]);
      await decide(chat, [{ text: 'Blue it is' }], { answers: { go: 'Deep blue' } });
      await ask(chat, 'Five more words for it. '.repeat(length), 'Second');
      await ask(chat, 'Three', 'Third');
      await ask(chat, 'Four', 'Fourth');
      expect(requests).toHaveLength(5);
      expect(requests.slice(1).map(countIn('Deep blue'))).toEqual(told);
      /** The change to the API leaves out Claude's earlier thoughts, once. */
      const first = way === 'the web chat' ? 1 : 3;
      expect(findRewrites().filter(({ request }) => request >= first)).toEqual([]);
    });

    it('answers while the notes of a server cannot be read, and keeps the stored start', async () => {
      const chat = {};
      await ask(chat, 'First', 'One');
      const { start } = await readStored(chat);
      expect(start).toContain(notes);
      await without(() => ask(chat, 'Second', 'Two'));
      const stored = await readStored(chat);
      expect(stored.start).toBe(start);
      expect(stored.sent[1].contextAnchor).toBeUndefined();
      expect(stored.sent[1].contextUpdates ?? []).toEqual([]);
      await ask(chat, 'Third', 'Three');
      expect(requests).toHaveLength(3);
      const [before, , after] = requests.map(readPrefix);
      expect(after.blocks.slice(0, before.marked)).toEqual(before.blocks.slice(0, before.marked));
    });

    it('says nothing more of a server once it is hidden from the person', async () => {
      const made = await api('POST', '/api/agents', {
        name: 'Later',
        provider: 'Claude',
        model: 'claude-opus-5-6',
        instructions: 'Answer.',
        tools: [recall],
      });
      const chat = { agent: made.id };
      await ask(chat, 'First', 'One');
      await api('PATCH', `/api/agents/${made.id}`, { tools: [recall, 'http_ping_mcp_remote'] });
      await ask(chat, 'Second', 'Two');
      expect(JSON.stringify(requests[1].messages)).toContain(remoteNotes);
      const fields = '/api/admin/config/role/ADMIN/fields';
      const fieldPath = 'mcpServers.remote';
      await api('POST', `${fields}/tombstone`, { fieldPath });
      await ask(chat, 'Third', 'Three');
      await ask(chat, 'Fourth', 'Four');
      await api('DELETE', `${fields}?fieldPath=${fieldPath}`);
      expect(requests).toHaveLength(4);
      for (const request of requests.slice(2)) {
        expect(JSON.stringify(request)).not.toMatch(/http_ping|Ping before|`remote`/);
      }
      expect(findRewrites().map(({ request }) => request)).toEqual([2]);
    });

    it.each(Object.keys(LOSSES))('sends nothing of a project once %s', async (name) => {
      const [lose, regain] = LOSSES[name];
      const chat = {};
      const id = await createProject();
      await ask(chat, 'First', 'One');
      await moveTo(chat, id);
      await ask(chat, 'Second', 'Two');
      await lose(chat, id);
      await ask(chat, 'Third', 'Three');
      await ask(chat, 'Fourth', 'Four');
      if (regain) {
        await regain(chat, id);
        await ask(chat, 'Fifth', 'Five');
        await ask(chat, 'Sixth', 'Six');
      }
      expect(countQuotes()).toEqual(regain ? [0, 1, 0, 0, 1, 1] : [0, 1, 0, 0]);
      expect(findRewrites().map(({ request }) => request)).toEqual([2]);
    });

    it('tells changed instructions of a project in a note and keeps the start', async () => {
      const chat = {};
      const id = await createProject();
      await ask(chat, 'First', 'One');
      await moveTo(chat, id);
      await ask(chat, 'Second', 'Two');
      await api('PATCH', `/api/projects/${id}`, { instructions: 'Quote prices in USD.' });
      await ask(chat, 'Third', 'Three');
      await ask(chat, 'Fourth', 'Four');
      const told = requests.map(({ messages }) => JSON.stringify(messages));
      expect(told.map((text) => text.split('prices in USD').length - 1)).toEqual([0, 0, 1, 1]);
      expect(findRewrites()).toEqual([]);
    });

    it('gives a chat that began without the notes of a server its full start next time', async () => {
      const chat = {};
      await without(() => ask(chat, 'First', 'One'));
      const { start } = await readStored(chat);
      expect(start).toContain('tools_unread');
      expect(start).not.toContain('tool:mcp:facts');
      await ask(chat, 'Second', 'Two');
      await ask(chat, 'Third', 'Three');
      expect(JSON.stringify(requests[0].system)).not.toContain(notes);
      expect(JSON.stringify(requests[1].system)).toContain(notes);
      expect(requests[1].tools.map(({ name }) => name)).toContain(recall);
      expect(findRewrites().map(({ request }) => request)).toEqual([1]);
    });
  });

  it('keeps what was sent when an event continues a chat and the person goes on', async () => {
    const events = '/api/agents/events';
    const { source, secret: key } = await api('POST', `${events}/setup/sources`, { name: 'CI' });
    const subscription = { agentId: agent, connection: source.id, group: { by: 'single' } };
    const { id } = await api('POST', `${events}/subscriptions`, {
      ...subscription,
      events: ['webhook.received'],
      prompt: 'Say what changed.',
    });
    const grant = `${events}/subscriptions/${id}/grant`;
    const { offer, revision, tools } = await api('GET', grant);
    const access = { offerDigest: offer.digest, expectedRevision: revision, tools: tools.offered };
    await api('POST', grant, { ...access, allow: {}, lifetimeHours: 1 });
    const chat = {};
    const deliver = async (text) => {
      script = [{ text }];
      const [name, time] = [randomUUID(), `${Math.floor(Date.now() / 1000)}`];
      const mac = createHmac('sha256', Buffer.from(key.slice('whsec_'.length), 'base64'));
      const signature = `v1,${mac.update(`${name}.${time}.{}`).digest('base64')}`;
      const signed = { 'webhook-id': name, 'webhook-timestamp': time };
      Object.assign(headers, signed, { 'webhook-signature': signature });
      await api('POST', new URL(source.url).pathname, {});
      await until(() => script.length === 0);
      chat.id ??= (await api('GET', '/api/convos')).conversations[0].conversationId;
      await settle(chat);
    };
    await deliver('Event one');
    await send(chat, 'Look', [{ call: [recall, {}] }, { text: 'Looked' }]);
    await deliver('Event two');
    await send(chat, 'And now?', [{ text: 'Fine' }]);
    expect(requests).toHaveLength(5);
    expect(findRewrites()).toEqual([]);
  });
});
