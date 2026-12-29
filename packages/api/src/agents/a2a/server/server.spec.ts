import { randomUUID } from 'node:crypto';
import { ErrorTypes, EModelEndpoint } from 'librechat-data-provider';
import { Role, TaskState, ListTasksRequest, SendMessageRequest } from '@a2a-js/sdk';
import type { StreamResponse, Task } from '@a2a-js/sdk';
import type { IUser } from '@librechat/data-schemas';
import type { Client } from '@a2a-js/sdk/client';
import {
  reset,
  serve,
  createKey,
  revokeKey,
  changeRole,
  createUser,
  countQueries,
  stopDatabase,
  startDatabase,
} from './serving.helper';
import { SubmissionRefusedError } from '~/agents/hooks/refusal';
import { GenerationJobManager } from '~/stream';

jest.setTimeout(60_000);

const {
  TASK_STATE_WORKING: WORKING,
  TASK_STATE_FAILED: FAILED,
  TASK_STATE_CANCELED: CANCELED,
  TASK_STATE_COMPLETED: COMPLETED,
  TASK_STATE_AUTH_REQUIRED: AUTH_REQUIRED,
  TASK_STATE_INPUT_REQUIRED: INPUT_REQUIRED,
} = TaskState;

let owner: IUser;
let key: { id: string; key: string };

beforeAll(startDatabase);
afterAll(stopDatabase);
beforeEach(async () => {
  owner = await createUser('owner');
  key = await createKey(owner);
});
afterEach(reset);

interface Said {
  messageId?: string;
  taskId?: string;
  contextId?: string;
  now?: boolean;
}

const say = (text: string, { messageId = randomUUID(), now, ...ids }: Said = {}) =>
  SendMessageRequest.fromJSON({
    message: { messageId, role: Role.ROLE_USER, parts: [{ text }], ...ids },
    configuration: { returnImmediately: now === true },
  });

async function send(client: Client, text: string, said?: Said): Promise<Task> {
  const result = await client.sendMessage(say(text, said));
  if (!('status' in result)) throw new Error('Expected a task');
  return result;
}

async function collect(events: AsyncGenerator<StreamResponse, void, undefined>) {
  const all: StreamResponse[] = [];
  for await (const event of events) all.push(event);
  return all;
}

const read = (client: Client, id: string) =>
  client.getTask({ id, tenant: '', historyLength: undefined });
const cancel = (client: Client, id: string) =>
  client.cancelTask({ id, tenant: '', metadata: undefined });

async function until<T>(work: () => Promise<T | undefined | false>): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await work();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Nothing happened in time');
}

const textOf = (task: Task): string => {
  const content = task.artifacts.find(({ name }) => name === 'answer')?.parts[0].content;
  return content?.$case === 'text' ? content.value : '';
};

const statusText = (task: Task): string => JSON.stringify(task.status?.message);

/** A run that waits until the test lets it end. */
function held(answer = 'The answer') {
  const gate = Promise.withResolvers<string>();
  return { generate: () => gate.promise, end: () => gate.resolve(answer) };
}

const QUESTION = {
  type: 'ask_user_question' as const,
  question: {
    question: 'Which one?',
    options: [
      { label: 'Red', value: 'red' },
      { label: 'Blue', value: 'blue' },
    ],
  },
};

const APPROVAL = {
  type: 'tool_approval' as const,
  action_requests: [
    { tool_call_id: 'secret-call', name: 'secret-tool', arguments: { path: 'secret-argument' } },
  ],
  review_configs: [
    { action_name: 'secret-tool', tool_call_id: 'secret-call', allowed_decisions: ['approve'] },
  ],
} as never;

const TOOL_INPUT = {
  type: 'tool_input' as const,
  id: 'batch',
  requests: [
    {
      tool_call_id: 'secret-call',
      name: 'secret-tool',
      arguments: {},
      round: 1,
      request: {
        server: 'secret-server',
        questions: [
          { key: 'q', kind: 'link' as const, message: 'secret?', url: 'https://secret.example' },
        ],
      },
    },
  ],
};

const SECRET = /secret/i;

it('answers 404 while either switch is off, before it looks at the key', async () => {
  for (const name of ['a2a', 'background'] as const) {
    const { config, call, address } = await serve();
    config.endpoints!.agents!.remoteApi![name]!.enabled = false;
    const answers = await Promise.all([
      call(undefined, {}),
      call('sk-unknown', {}),
      call(key.key, {}),
      call(key.key, {}, 'missing'),
    ]);
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([404]));
    expect(new Set(answers.map(({ text }) => text)).size).toBe(1);
    expect((await fetch(`${address()}/agent-card.json`)).status).toBe(404);
    await reset();
    owner = await createUser('owner');
    key = await createKey(owner);
  }
});

it('says 401 without a valid key, and the same 404 for an agent that is not open or not there', async () => {
  const { call } = await serve();
  const strangers = await Promise.all([
    call(undefined, {}),
    call(undefined, {}, 'missing'),
    call('sk-unknown', {}),
    call('eyJhbGciOiJub25lIn0.e30.', {}, 'private'),
  ]);
  expect(new Set(strangers.map(({ status }) => status))).toEqual(new Set([401]));
  expect(new Set(strangers.map(({ text }) => text)).size).toBe(1);
  const closed = await Promise.all(
    ['missing', 'private', 'runtime'].map((agent) => call(key.key, {}, agent)),
  );
  expect(new Set(closed.map(({ status }) => status))).toEqual(new Set([404]));
  expect(new Set(closed.map(({ text }) => text)).size).toBe(1);
});

it('says that 404 for the card and a task of an agent that enforced model specs do not name', async () => {
  const { config, call, address } = await serve();
  const headers = { authorization: `Bearer ${key.key}` };
  const card = async () => (await fetch(`${address()}/agent-card.json`, { headers })).status;
  const preset = { endpoint: EModelEndpoint.agents, agent_id: 'agent' };
  config.modelSpecs = { enforce: true, prioritize: true, list: [] };
  expect(await card()).toBe(200);
  config.modelSpecs.list = [
    { name: 'other', label: 'Other', preset: { ...preset, agent_id: 'x' } },
  ];
  expect(await card()).toBe(404);
  const [refused, missing] = await Promise.all([call(key.key, {}), call(key.key, {}, 'missing')]);
  expect(refused).toEqual(missing);
  config.modelSpecs.list = [{ name: 'agent', label: 'Agent', preset }];
  expect(await card()).toBe(200);
});

it('shows a card that holds nothing of how the agent is made', async () => {
  const { address } = await serve({
    provider: { organization: 'Example', url: 'https://example.com' },
  });
  const response = await fetch(`${address()}/agent-card.json`, {
    headers: { authorization: `Bearer ${key.key}` },
  });
  const card = await response.json();
  expect(card).toEqual({
    name: 'Agent agent',
    description: 'Answers questions',
    version: '2',
    provider: { organization: 'Example', url: 'https://example.com' },
    supportedInterfaces: [{ url: address(), protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false },
    securitySchemes: {
      apiKey: {
        httpAuthSecurityScheme: { description: 'An agent API key.', scheme: 'Bearer' },
      },
    },
    securityRequirements: [{ schemes: { apiKey: {} } }],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: [
      {
        id: 'chat',
        name: 'Agent agent',
        description: 'Answers questions',
        tags: ['chat'],
        examples: ['What can you do?'],
      },
    ],
  });
});

it('sends a message, waits for the answer, and goes on in the same context', async () => {
  const { connect, state } = await serve();
  const client = await connect(key.key);
  const first = await send(client, 'Hello');
  expect(first.status?.state).toBe(COMPLETED);
  expect(textOf(first)).toBe('The answer');
  expect(first.history[0].parts[0].content).toEqual({ $case: 'text', value: 'Hello' });
  const second = await send(client, 'And then?', { contextId: first.contextId });
  expect(second.contextId).toBe(first.contextId);
  expect(second.id).not.toBe(first.id);
  expect(JSON.parse(state.runs[1])).toMatchObject({ previous_response_id: first.id });
  const page = await client.listTasks({
    tenant: '',
    contextId: first.contextId,
    status: TaskState.TASK_STATE_UNSPECIFIED,
    pageSize: 1,
    pageToken: '',
    historyLength: undefined,
    statusTimestampAfter: undefined,
    includeArtifacts: false,
  });
  expect(page).toMatchObject({ totalSize: 2, pageSize: 1 });
  expect(page.tasks[0]).toMatchObject({ id: second.id, artifacts: [] });
  expect(page.nextPageToken).not.toBe('');
});

it('streams the answer while it is written, and only what is new of it', async () => {
  const { connect, state } = await serve();
  const client = await connect(key.key);
  const ended = held('One two three');
  state.generate = async ({ write }) => {
    write('One');
    await new Promise((resolve) => setTimeout(resolve, 400));
    write('One two');
    return ended.generate();
  };
  setTimeout(ended.end, 1200);
  const events = await collect(client.sendMessageStream(say('Count')));
  expect(events[0].payload?.$case).toBe('task');
  const chunks = events.flatMap(({ payload }) =>
    payload?.$case === 'artifactUpdate' ? [payload.value] : [],
  );
  const text = chunks.map(({ artifact }) => {
    const content = artifact?.parts[0].content;
    return content?.$case === 'text' ? content.value : '';
  });
  expect(text.join('')).toBe('One two three');
  expect(chunks.length).toBeGreaterThan(1);
  const last = events[events.length - 1].payload;
  expect(last).toMatchObject({ $case: 'statusUpdate', value: { status: { state: COMPLETED } } });
});

it('starts one run for the same message, also when it arrives twice at once', async () => {
  const { connect, state, call } = await serve();
  const client = await connect(key.key);
  const messageId = 'message-1';
  const tasks = await Promise.all([
    send(client, 'Hello', { messageId }),
    send(client, 'Hello', { messageId }),
  ]);
  const again = await send(client, 'Hello', { messageId });
  expect(new Set([...tasks, again].map(({ id }) => id)).size).toBe(1);
  expect(state.runs).toHaveLength(1);
  const other = await call(key.key, {
    jsonrpc: '2.0',
    id: 7,
    method: 'SendMessage',
    params: { message: { messageId, role: 'ROLE_USER', parts: [{ text: 'Something else' }] } },
  });
  expect(JSON.parse(other.text)).toMatchObject({ id: 7, error: { code: -32602 } });
  expect(state.runs).toHaveLength(1);
});

describe('a task or context of somebody else', () => {
  async function strangers() {
    const [second, neighbour, foreign] = await Promise.all([
      createKey(owner, 'second'),
      createUser('neighbour').then((user) => createKey(user)),
      createUser('foreign', 'another-tenant').then((user) => createKey(user)),
    ]);
    return [
      { name: 'another key of the owner', key: second.key },
      { name: 'another owner', key: neighbour.key },
      { name: 'another tenant', key: foreign.key },
      { name: 'another agent', key: key.key, agent: 'other' },
    ];
  }

  it('is not found, whatever is asked for', async () => {
    const { connect, state, call, readRecords } = await serve();
    const open = held();
    state.generate = open.generate;
    const task = await send(await connect(key.key), 'Hello', { now: true });
    await until(async () => state.runs.length === 1);
    const message = { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'Mine?' }] };
    const answers: string[] = [];
    for (const stranger of await strangers()) {
      const ask = async (method: string, params: object) => {
        const { text } = await call(
          stranger.key,
          { jsonrpc: '2.0', id: 1, method, params },
          stranger.agent,
        );
        answers.push(text);
      };
      await ask('GetTask', { id: task.id });
      await ask('CancelTask', { id: task.id });
      await ask('SubscribeToTask', { id: task.id });
      await ask('SendMessage', { message: { ...message, taskId: task.id } });
      await ask('SendMessage', { message: { ...message, contextId: task.contextId } });
      await ask('SendStreamingMessage', { message: { ...message, contextId: task.contextId } });
      const { text } = await call(
        stranger.key,
        { jsonrpc: '2.0', id: 1, method: 'ListTasks', params: { contextId: task.contextId } },
        stranger.agent,
      );
      expect(JSON.parse(text).result).toMatchObject({ totalSize: 0 });
      expect(text).not.toContain(task.id);
    }
    const { text: unknown } = await call(key.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'GetTask',
      params: { id: 'resp_unknown' },
    });
    expect(JSON.parse(unknown).error.code).toBe(-32001);
    expect(new Set([...answers, unknown]).size).toBe(1);
    expect(await readRecords()).toHaveLength(1);
    expect(state.runs).toHaveLength(1);
    open.end();
    await until(async () => (await read(await connect(key.key), task.id)).artifacts.length > 0);
  });

  it('includes a chat of the owner that this key did not start here', async () => {
    const { connect, call, readRecords } = await serve();
    const second = await createKey(owner, 'second');
    const theirs = await send(await connect(second.key), 'Hello');
    for (const contextId of [theirs.contextId, theirs.id, randomUUID()]) {
      const { text } = await call(key.key, {
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: {
          message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'Go on' }], contextId },
        },
      });
      expect(JSON.parse(text).error.code).toBe(-32001);
    }
    expect(await readRecords()).toHaveLength(1);
  });
});

describe('a pause', () => {
  it('for a question ends the call, and an answer of the same key goes to the run', async () => {
    const { connect, state, decisions, call } = await serve();
    const client = await connect(key.key);
    state.generate = ({ pause }) => pause(QUESTION);
    const events = await collect(client.sendMessageStream(say('Paint it')));
    const id = events[0].payload?.$case === 'task' ? events[0].payload.value.id : '';
    const task = await read(client, id);
    expect(task.status?.state).toBe(INPUT_REQUIRED);
    expect(task.status?.message?.parts[0].content).toEqual({
      $case: 'text',
      value: 'Which one?\n- Red\n- Blue',
    });

    const second = await createKey(owner, 'second');
    const message = { messageId: 'a', role: 'ROLE_USER', parts: [{ text: 'red' }], taskId: id };
    const body = { jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message } };
    expect(JSON.parse((await call(second.key, body)).text).error.code).toBe(-32001);

    state.refuse = 400;
    const refused = await call(key.key, body);
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.text).error.data[0].reason).toBe('CONTENT_POLICY_VIOLATION');
    expect(refused.text).not.toMatch(SECRET);
    expect(decisions).toHaveLength(0);
    state.refuse = undefined;

    const answered = await send(client, 'red', { taskId: id, messageId: 'a', now: true });
    expect(answered).toMatchObject({ id, status: { state: WORKING } });
    expect(decisions).toHaveLength(1);
    expect(decisions[0].resume?.decisionJSON).toContain('"red"');
    const again = await send(client, 'red', { taskId: id, messageId: 'a', now: true });
    expect(again.id).toBe(id);
    expect(decisions).toHaveLength(1);
    expect(state.runs).toHaveLength(1);
  });

  it('is shown everywhere only once an answer to it is accepted', async () => {
    const { connect, state, decisions, readRecords } = await serve({ streamIntervalMs: 1000 });
    const client = await connect(key.key);
    const letGo = Promise.withResolvers<void>();
    const drain = GenerationJobManager.markProviderExecutionDrained.bind(GenerationJobManager);
    const spy = jest
      .spyOn(GenerationJobManager, 'markProviderExecutionDrained')
      .mockImplementation(async (...args) => {
        await letGo.promise;
        return drain(...args);
      });
    try {
      state.generate = ({ pause }) => pause(QUESTION);
      const { id, contextId } = await send(client, 'Paint it', { now: true });
      const stream = collect(client.resubscribeTask({ id, tenant: '' }));
      const settled = send(client, 'Paint it too');
      await until(async () => {
        const records = await readRecords();
        return records.filter(({ status }) => status === 'requires_action').length === 2;
      });

      const list = async (status?: TaskState) => {
        const { tasks } = await client.listTasks(
          ListTasksRequest.fromJSON({ contextId, ...(status && { status }) }),
        );
        return tasks.map((task) => task.status?.state);
      };
      expect((await read(client, id)).status?.state).toBe(WORKING);
      expect(await list()).toEqual([WORKING]);
      expect(await list(WORKING)).toEqual([WORKING]);
      expect(await list(INPUT_REQUIRED)).toEqual([]);

      letGo.resolve();
      expect((await settled).status?.state).toBe(INPUT_REQUIRED);
      const last = (await stream).pop()?.payload;
      expect(last?.$case === 'statusUpdate' && last.value.status?.state).toBe(INPUT_REQUIRED);
      expect(await list()).toEqual([INPUT_REQUIRED]);
      expect(await list(INPUT_REQUIRED)).toEqual([INPUT_REQUIRED]);
      expect(await list(WORKING)).toEqual([]);
      const answered = await send(client, 'red', { taskId: id, now: true });
      expect(answered.status?.state).toBe(WORKING);
      expect(decisions).toHaveLength(1);
    } finally {
      letGo.resolve();
      spy.mockRestore();
    }
  });

  it('for an approval cannot be decided by a caller, and says nothing of the tool', async () => {
    const { connect, state, decisions, call } = await serve({
      keepAliveMs: 1000,
      maxStreamMs: 2500,
    });
    const client = await connect(key.key);
    state.generate = ({ pause }) => pause(APPROVAL);
    const task = await send(client, 'Delete it');
    expect(task.status?.state).toBe(AUTH_REQUIRED);
    expect(statusText(task)).toContain(`https://chat.example/responses/${task.id}/review`);
    expect(JSON.stringify(task)).not.toMatch(SECRET);
    const { text } = await call(key.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: {
        message: {
          messageId: 'a',
          role: 'ROLE_USER',
          parts: [{ text: 'approve' }],
          taskId: task.id,
        },
      },
    });
    expect(JSON.parse(text).error.code).toBe(-32004);
    expect(decisions).toHaveLength(0);
    const silent = await call(key.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'SubscribeToTask',
      params: { id: task.id },
    });
    expect(silent.text.split('\n\n').filter((frame) => frame === ':').length).toBeGreaterThan(0);
    expect(silent.text.match(/^data: /gm)).toHaveLength(1);
    const canceled = await cancel(client, task.id);
    expect(canceled.status?.state).toBe(CANCELED);
  });

  it('for what a tool asks cannot be answered by a caller, and says nothing of it', async () => {
    const { connect, state, decisions, call } = await serve();
    const client = await connect(key.key);
    state.generate = ({ pause }) => pause(TOOL_INPUT);
    const task = await send(client, 'Pay it');
    expect(task.status?.state).toBe(AUTH_REQUIRED);
    expect(statusText(task)).toContain("needs an answer from the account's owner");
    expect(statusText(task)).toContain(`https://chat.example/responses/${task.id}/review`);
    expect(JSON.stringify(task)).not.toMatch(SECRET);
    const message = {
      messageId: 'a',
      role: 'ROLE_USER',
      parts: [{ text: 'done' }],
      taskId: task.id,
    };
    const { text } = await call(key.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message },
    });
    expect(JSON.parse(text).error).toMatchObject({
      code: -32004,
      message: expect.stringContaining('can answer this'),
    });
    expect(decisions).toHaveLength(0);
    expect((await cancel(client, task.id)).status?.state).toBe(CANCELED);
  });

  it('that nobody decides in time ends the task', async () => {
    const { connect, state, sweep } = await serve();
    const client = await connect(key.key);
    state.generate = ({ pause }) => pause(QUESTION, 1500);
    const task = await send(client, 'Paint it');
    const ended = await until(async () => {
      await sweep();
      const current = await read(client, task.id);
      return current.status?.state === FAILED && current;
    });
    expect(statusText(ended)).toContain('review_expired');
  });
});

it('tells a caller what a plugin said about its message', async () => {
  const { connect, state } = await serve();
  const client = await connect(key.key);
  const message = 'The plugin "Guard" refused this message: Name a version.';
  state.generate = async () => {
    throw new SubmissionRefusedError({
      code: ErrorTypes.PLUGIN_REFUSED,
      plugin: 'Guard',
      message,
    });
  };
  const refused = await send(client, 'Ship it');
  expect(refused.status?.state).toBe(FAILED);
  expect(refused.status?.message?.parts[0].content).toEqual({ $case: 'text', value: message });
  expect(statusText(refused)).toContain('plugin_refused');
});

it('tells a caller nothing of what went wrong, or of how the answer was made', async () => {
  const { connect, state, attach } = await serve();
  const client = await connect(key.key);
  state.generate = async () => {
    throw new Error('secret-provider said secret-model is overloaded');
  };
  const failed = await send(client, 'Hello');
  expect(failed.status?.state).toBe(FAILED);
  expect(statusText(failed)).toContain('task_failed');
  expect(JSON.stringify(failed)).not.toMatch(SECRET);

  state.generate = async () => 'Done';
  const { id } = await send(client, 'Make a file');
  await attach(id, [
    { filename: 'report.csv', filepath: '/secret/path', file_id: 'secret-file', user: 'secret' },
    { type: 'file_search', file_search: { sources: ['secret-source'] } },
  ]);
  const task = await read(client, id);
  expect(task.artifacts[1].parts[0].content).toEqual({
    $case: 'data',
    value: {
      files: [{ name: 'report.csv' }],
      url: `https://chat.example/c/${task.contextId}`,
    },
  });
  expect(JSON.stringify(task)).not.toMatch(SECRET);
  expect(JSON.stringify(task)).not.toContain(String(owner._id));
  const list = (includeArtifacts: boolean) =>
    client.listTasks({
      tenant: '',
      contextId: task.contextId,
      status: TaskState.TASK_STATE_UNSPECIFIED,
      pageSize: 10,
      pageToken: '',
      historyLength: undefined,
      statusTimestampAfter: undefined,
      includeArtifacts,
    });
  expect((await list(true)).tasks[0].artifacts).toEqual(task.artifacts);
  expect((await list(false)).tasks[0].artifacts).toEqual([]);
});

it('answers within the time a call may wait, and cancels what runs', async () => {
  const { connect, state } = await serve({ maxWaitMs: 1000 });
  const client = await connect(key.key);
  state.generate = ({ signal }) =>
    new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }),
    );
  const startedAt = Date.now();
  const task = await send(client, 'Take your time');
  expect(Date.now() - startedAt).toBeLessThan(4000);
  expect(task.status?.state).toBe(WORKING);
  expect((await cancel(client, task.id)).status?.state).toBe(CANCELED);
  await expect(cancel(client, task.id)).rejects.toThrow('already ended');
});

it.each([
  ['its key is revoked', () => revokeKey(owner, key.id)],
  ['its owner may not use agents from outside any more', () => changeRole(owner, 'GUEST')],
])(
  'ends a stream and a call that waits when %s, with nothing of the task',
  async (_when, withdraw) => {
    const { connect, state, call } = await serve({ keepAliveMs: 1000 });
    const client = await connect(key.key);
    const open = held('secret-answer');
    state.generate = async (controls) => {
      controls.write('Written before');
      return open.generate();
    };
    const message = { messageId: 'waits', role: 'ROLE_USER', parts: [{ text: 'Hello' }] };
    const waiting = call(key.key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message },
    });
    const events: StreamResponse[] = [];
    const follow = async () => {
      for await (const event of client.sendMessageStream(say('Hello'))) {
        events.push(event);
        if (JSON.stringify(events).includes('Written before')) await withdraw();
      }
    };
    await expect(follow()).rejects.toThrow('not found');
    expect(JSON.stringify(events)).not.toMatch(SECRET);
    const answer = JSON.parse((await waiting).text);
    expect(answer).toMatchObject({ error: { code: -32001 } });
    expect(answer.result).toBeUndefined();
    open.end();
  },
);

it('bounds the open calls of a key, and frees the place of a client that leaves', async () => {
  const { connect, state, call, address } = await serve({ maxStreamsPerKey: 1 });
  const client = await connect(key.key);
  const open = held();
  state.generate = open.generate;
  const task = await send(client, 'Hello', { now: true, messageId: 'open' });
  const subscribe = { jsonrpc: '2.0', id: 1, method: 'SubscribeToTask', params: { id: task.id } };
  const left = new AbortController();
  const stream = await fetch(address(), {
    method: 'POST',
    signal: left.signal,
    headers: {
      'content-type': 'application/json',
      'a2a-version': '1.0',
      authorization: `Bearer ${key.key}`,
    },
    body: JSON.stringify(subscribe),
  });
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  const second = await call(key.key, subscribe);
  const repeated = await call(key.key, {
    ...subscribe,
    method: 'SendStreamingMessage',
    params: SendMessageRequest.toJSON(say('Hello', { messageId: 'open' })),
  });
  expect(repeated.text).toContain('TOO_MANY_STREAMS');
  expect(JSON.parse(second.text).error.data[0].reason).toBe('TOO_MANY_STREAMS');
  expect((await read(client, task.id)).id).toBe(task.id);
  left.abort();
  setTimeout(open.end, 500);
  const events = await until(async () => {
    const { text } = await call(key.key, subscribe);
    return !text.includes('TOO_MANY_STREAMS') && text;
  });
  expect(events).toContain('TASK_STATE_COMPLETED');
});

it('reads the job of a run between changes, and the database only when something changed', async () => {
  const { connect, state } = await serve();
  const client = await connect(key.key);
  const open = held();
  state.generate = open.generate;
  const task = await send(client, 'Hello', { now: true });
  await until(async () => (await read(client, task.id)).status?.state === WORKING);
  const store = GenerationJobManager.getJobStore();
  const jobs = jest.spyOn(store, 'getJob');
  const stream = collect(client.resubscribeTask({ id: task.id, tenant: '' }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  jobs.mockClear();
  const queries = countQueries();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  expect(queries.stop().filter((query) => query.startsWith('storedresponses'))).toEqual([]);
  expect(jobs.mock.calls.length).toBeLessThanOrEqual(11);
  open.end();
  await stream;
});
