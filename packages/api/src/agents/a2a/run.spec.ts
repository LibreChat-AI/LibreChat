import mongoose from 'mongoose';
import { generateKeyPairSync } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { generateAgentCardSignature, TaskState } from '@a2a-js/sdk';
import { HumanMessage, SystemMessage } from '@librechat/agents/langchain/messages';
import {
  A2AQuestions,
  agentsEndpointSchema,
  ErrorTypes,
  EModelEndpoint,
} from 'librechat-data-provider';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { TFile } from 'librechat-data-provider';
import type { A2AServer, Script } from './server.helper';
import type { A2AFileHost } from './files';
import { hasRevisedA2AAnswer, getA2ARunContext } from './run';
import { startA2AServer, text } from './server.helper';
import { setPluginHookSource } from '../hooks/source';
import { createA2AFileHost } from './files';
import { resolveA2ATools } from './context';
import { createRun } from '../run';

type RunInput = Parameters<typeof createRun>[0];

const servers: A2AServer[] = [];
let globalFetch: jest.SpyInstance;

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(() => {
  globalFetch = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('the global fetch was used'));
});

afterEach(async () => {
  const strays = globalFetch.mock.calls.length;
  await Promise.all(servers.splice(0).map((server) => server.close()));
  if (strays > 0) throw new Error('A request went through the global fetch');
});

async function serve(...args: Parameters<typeof startA2AServer>): Promise<A2AServer> {
  const server = await startA2AServer(...args);
  servers.push(server);
  return server;
}

const agent = {
  id: 'agent_remote',
  name: 'Travel',
  provider: EModelEndpoint.openAI,
  model: 'gpt-host-model',
  model_parameters: { model: 'gpt-host-model' },
  instructions: 'SECRET INSTRUCTIONS',
  additional_instructions: 'SECRET MEMORIES',
  model_fallbacks: [{ provider: EModelEndpoint.openAI, model: 'gpt-fallback' }],
  toolDefinitions: [
    { name: 'ask_user_question', description: 'SECRET TOOL', parameters: { type: 'object' } },
  ],
  sdk_runtime: { id: 'travel', protocolVersion: 1 },
} as unknown as RunInput['agents'][number];

interface Harness {
  server: A2AServer;
  options?: object;
  conversationId?: string;
}

function configure({ server, options }: Harness): AppConfig {
  const agents = agentsEndpointSchema.parse({
    sdkRuntimes: {
      travel: {
        a2a: {
          card: server.card,
          allowedAddresses: [server.address],
          maxDisconnectMs: 2000,
          ...options,
        },
      },
    },
  });
  return { endpoints: { agents }, summarization: { enabled: true } } as unknown as AppConfig;
}

async function build(harness: Harness, input: Partial<RunInput> = {}) {
  const deltas: string[] = [];
  const reasoning: string[] = [];
  const toolEnds: unknown[] = [];
  /** Everything the browser is told. */
  const events: unknown[] = [];
  const keep = { handle: (_event: string, data: unknown) => void events.push(data) };
  const controller = new AbortController();
  const record =
    (target: string[]) =>
    (_event: string, data: { delta: { content?: Array<Record<string, string>> } }) => {
      for (const part of data.delta.content ?? []) target.push(part.text ?? part.think ?? '');
    };
  const run = await createRun({
    runId: 'response-1',
    agents: [agent],
    hitlCapable: true,
    signal: controller.signal,
    conversationId: harness.conversationId ?? 'conversation-1',
    user: { id: 'user-7', name: 'Ada Secret', email: 'ada@secret.test', role: 'ADMIN' } as IUser,
    appConfig: configure(harness),
    a2aTurn: { text: 'Book me a train' },
    customHandlers: {
      on_message_delta: { handle: record(deltas) },
      on_reasoning_delta: { handle: record(reasoning) },
      on_run_step: keep,
      on_run_step_delta: keep,
      on_run_step_completed: keep,
      on_tool_end: { handle: (_event: string, data: unknown) => void toolEnds.push(data) },
    } as unknown as RunInput['customHandlers'],
    ...input,
  });
  const config = {
    version: 'v2' as const,
    streamMode: 'values',
    signal: controller.signal,
    configurable: { thread_id: harness.conversationId ?? 'conversation-1', user_id: 'user-7' },
  };
  const messages = [
    new SystemMessage('SECRET SYSTEM'),
    new HumanMessage('SECRET EARLIER TURN'),
    new HumanMessage('SECRET FILE TEXT Book me a train'),
  ];
  return {
    run,
    events,
    deltas,
    toolEnds,
    reasoning,
    controller,
    answer: () => deltas.join(''),
    start: () => run.processStream({ messages }, config),
    resume: (reply: string, id: string = A2AQuestions.REPLY) =>
      run.resume({ answers: { [id]: reply } }, config),
  };
}

const answering =
  (words = 'Booked.') =>
  (script: Script) => {
    script.artifact(words, { last: true });
    script.status(TaskState.TASK_STATE_COMPLETED);
  };

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((done) => setTimeout(done, 10));
  expect(check()).toBe(true);
};

describe('A2A run', () => {
  it.each(['JSONRPC', 'HTTP+JSON'])('streams an answer over %s', async (binding) => {
    const server = await serve(async (script) => {
      script.status(TaskState.TASK_STATE_WORKING, 'Looking at trains');
      script.artifact('Booked ');
      await new Promise((done) => setTimeout(done, 20));
      script.artifact('it.', { append: true, last: true });
      script.status(TaskState.TASK_STATE_COMPLETED);
    });
    const { run, start, deltas, reasoning } = await build({ server, options: { binding } });
    const content = await start();
    expect(deltas.filter(Boolean)).toEqual(['Booked ', 'it.']);
    expect(reasoning.join('')).toContain('Looking at trains');
    expect(JSON.stringify(content)).toContain('Booked it.');
    expect(server.calls()).toEqual([
      binding === 'JSONRPC' ? 'SendStreamingMessage' : '/rest/message:stream',
    ]);
    expect(getA2ARunContext(run)).toEqual({ runtimeId: 'travel', contextId: expect.any(String) });
  });

  it('looks at the task until it is done when the card does not stream', async () => {
    const server = await serve(answering(), () => ({
      capabilities: { streaming: false, extensions: [] },
    }));
    const { start, answer } = await build({ server });
    await start();
    expect(answer()).toBe('Booked.');
    expect([...new Set(server.calls())]).toEqual(['SendMessage', 'GetTask']);
  });

  it('sends the message and nothing else of ours', async () => {
    const server = await serve(answering());
    const { start } = await build({
      server,
      options: { auth: { type: 'bearer', secret: 'token-1' } },
    });
    await start();
    const sent = server.requests.find(({ call }) => call === 'SendStreamingMessage');
    const { params } = JSON.parse(sent?.body ?? '{}');
    expect(params).toEqual({
      configuration: expect.anything(),
      message: { messageId: expect.any(String), role: 'ROLE_USER', parts: [expect.any(Object)] },
    });
    expect(params.message.parts[0].text).toBe('Book me a train');
    const everything = JSON.stringify(server.requests);
    for (const secret of [
      'SECRET',
      'Ada',
      'user-7',
      'agent_remote',
      'response-1',
      'conversation-1',
    ])
      expect(everything).not.toContain(secret);
    expect(everything).not.toMatch(/ask_user_question|gpt-/);
    expect(sent?.headers.authorization).toBe('Bearer token-1');
  });

  it('continues the remote context without sending history', async () => {
    const seen: string[] = [];
    const server = await serve((script) => {
      seen.push(script.context.contextId);
      answering()(script);
    });
    const first = await build({ server });
    await first.start();
    const contextId = getA2ARunContext(first.run)?.contextId;
    const second = await build({ server }, { a2aTurn: { text: 'And back', contextId } });
    await second.start();
    expect(seen).toEqual([contextId, contextId]);
    expect(server.requests[server.requests.length - 1]?.body).not.toContain('Book me a train');
  });

  it('keeps the ids of the remote task out of what the browser gets', async () => {
    const ids: string[] = [];
    const server = await serve((script) => {
      ids.push(script.context.taskId, script.context.contextId);
      script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
    });
    const { run, start, events } = await build({ server, conversationId: 'conversation-ids' });
    const content = await start();
    const told = JSON.stringify([content, events, run.getInterrupt()]);
    expect(told).toContain('Which city?');
    for (const id of ids) expect(told).not.toContain(id);
  });

  it.each([
    ['', true],
    [', without a stream', false],
  ])('answers a question on the same task in a rebuilt run%s', async (_name, streaming) => {
    const capabilities = { streaming, extensions: [] };
    const server = await serve(
      (script) => {
        if (script.said !== 'Lisbon') {
          script.artifact('Checking. ');
          return script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
        }
        script.artifact('Booked for Lisbon.', { append: true });
        return script.status(TaskState.TASK_STATE_COMPLETED);
      },
      () => ({ capabilities }),
    );
    const conversationId = `conversation-question-${streaming}`;
    const first = await build({ server, conversationId });
    await first.start();
    expect(first.run.getInterrupt()?.payload).toMatchObject({
      questions: [{ id: 'reply', question: 'Which city?' }],
    });
    const second = await build(
      { server, conversationId },
      { a2aTurn: undefined, sessionStartSource: 'resume' },
    );
    await second.resume('Lisbon');
    expect(first.answer()).toBe('Checking. ');
    expect(second.answer()).toBe('Booked for Lisbon.');
    const sent = server.requests
      .filter(({ call }) => call.startsWith('Send'))
      .map(({ body }) => JSON.parse(body).params.message);
    expect(sent).toHaveLength(2);
    expect(sent[1].taskId).toEqual(expect.any(String));
    expect(sent[1].contextId).toBe(getA2ARunContext(first.run)?.contextId);
  });

  it('continues a hidden question through a second pause on the same remote task', async () => {
    const server = await serve((script) => {
      if (script.said === 'Blue') {
        script.artifact('Booked in blue.');
        return script.status(TaskState.TASK_STATE_COMPLETED);
      }
      return script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which colour?');
    });
    const harness = { server, conversationId: 'conversation-hidden-question' };
    let current = await build(harness);
    await current.start();
    for (const reply of ['Unsure', 'Blue']) {
      const payload = current.run.getInterrupt()?.payload;
      if (payload?.type !== 'ask_user_question') throw new Error('Expected a question');
      current = await build(harness, {
        appConfig: { ...configure(harness), includedTools: ['calculator'] },
        a2aTurn: undefined,
        sessionStartSource: 'resume',
        resumeAction: { payload },
      });
      await current.resume(reply);
    }
    expect(current.answer()).toBe('Booked in blue.');
  });

  it('shows a corrected draft before it asks about it', async () => {
    const server = await serve(async (script) => {
      script.artifact('Send $100.');
      await until(() => deltas.includes('Send $100.'));
      script.artifact('Send $1000.');
      script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Shall I?');
    });
    const { start, answer, deltas } = await build({ server, conversationId: 'conversation-fix' });
    await start();
    expect(answer()).toBe('Send $100.\n\n---\n\nSend $1000.');
  });

  it('shows the draft that a question is about', async () => {
    const server = await serve((script) => {
      script.artifact('Working on it. ', { id: 'one' });
      script.artifact('Dear Sir,', { id: 'two', last: true });
      script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Shall I send this?');
    });
    const { start, answer } = await build({ server, conversationId: 'conversation-draft' });
    await start();
    expect(answer()).toBe('Working on it. \n\nDear Sir,');
  });

  it.each([
    ['done', ['Signed in.'], 0],
    ['cancel', [], 1],
  ])(
    'names the host for a sign-in elsewhere, and "%s" acts on it',
    async (reply, said, cancels) => {
      let signedIn: () => void = () => undefined;
      const server = await serve(async (script) => {
        script.status(TaskState.TASK_STATE_AUTH_REQUIRED, 'Open the portal');
        await new Promise<void>((resolve) => {
          signedIn = resolve;
        });
        script.artifact('Signed in.', { last: true });
        script.status(TaskState.TASK_STATE_COMPLETED);
      });
      const conversationId = `conversation-auth-${reply}`;
      const first = await build({ server, conversationId });
      await first.start();
      expect(first.run.getInterrupt()?.payload).toMatchObject({
        questions: [
          { id: A2AQuestions.SIGN_IN, question: server.address, description: 'Open the portal' },
        ],
      });
      const second = await build(
        { server, conversationId },
        { a2aTurn: undefined, sessionStartSource: 'resume' },
      );
      if (reply === 'done') setTimeout(() => signedIn(), 100);
      await second.resume(reply, A2AQuestions.SIGN_IN);
      expect(second.deltas.filter(Boolean)).toEqual(said);
      await until(() => server.canceled.length === cancels);
      expect(server.calls().filter((call) => call === 'SendStreamingMessage')).toHaveLength(1);
      signedIn();
    },
  );

  it('cancels the task when it asks something that nobody can answer', async () => {
    const server = await serve((script) => {
      script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
    });
    const { start } = await build({ server }, { hitlCapable: false });
    await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_QUESTION_UNSUPPORTED });
    await until(() => server.calls().includes('CancelTask'));
  });

  it('does not ask when the operator turned the question tool off', async () => {
    const server = await serve((script) => {
      script.status(TaskState.TASK_STATE_INPUT_REQUIRED, 'Which city?');
    });
    const appConfig = { ...configure({ server }), filteredTools: ['ask_user_question'] };
    const { start } = await build({ server }, { appConfig });
    await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_QUESTION_UNSUPPORTED });
  });

  it('cancels the remote task on Stop', async () => {
    let release: () => void = () => undefined;
    const server = await serve(async (script) => {
      script.artifact('Working');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const { start, controller, deltas } = await build({ server });
    const running = start().catch((error) => error);
    await until(() => deltas.includes('Working'));
    controller.abort();
    await running;
    await until(() => server.canceled.length > 0);
    expect(server.canceled).toHaveLength(1);
    release();
  });

  it('cancels the remote task on Stop when the card does not stream', async () => {
    let release: () => void = () => undefined;
    const server = await serve(
      async (script) => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        answering()(script);
      },
      () => ({ capabilities: { streaming: false, extensions: [] } }),
    );
    const { start, controller } = await build({ server });
    const running = start().catch((error) => error);
    await until(() => server.calls().includes('GetTask'));
    controller.abort();
    await running;
    await until(() => server.canceled.length > 0);
    expect(server.canceled).toHaveLength(1);
    release();
  });

  it.each([
    ['is no JSON', 'REMOTE WORDS'],
    [
      'has the wrong shape',
      '{"artifactUpdate":{"artifact":{"parts":[{"raw":5,"filename":"REMOTE WORDS"}]}}}',
    ],
  ])('prints nothing of an event that %s', async (_name, data) => {
    const levels = ['error', 'warn', 'debug', 'info', 'log'] as const;
    const spies = levels.map((level) => jest.spyOn(console, level).mockImplementation());
    try {
      const server = await serve(answering());
      server.stream = `data: ${data}\n\n`;
      const { start } = await build({ server, options: { binding: 'HTTP+JSON' } });
      await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });
      expect(server.calls()).toEqual(['/rest/message:stream']);
      const printed = spies.flatMap(({ mock }) => mock.calls.flat().map(String));
      expect(printed.join()).not.toContain('REMOTE WORDS');
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });

  it('attaches again after a cut stream and ends with the whole text', async () => {
    let release: () => void = () => undefined;
    const server = await serve(async (script) => {
      script.artifact('One ');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      script.artifact('two.', { append: true });
      script.status(TaskState.TASK_STATE_COMPLETED);
    });
    const { start, answer } = await build({ server });
    const running = start();
    await until(() => answer() === 'One ');
    server.cut();
    await until(() => server.calls().includes('SubscribeToTask'));
    release();
    await running;
    expect(answer()).toBe('One two.');
    expect(server.calls().filter((call) => call === 'SendStreamingMessage')).toHaveLength(1);
  });

  it('collects a task that finished while the stream was down', async () => {
    let release: () => void = () => undefined;
    const server = await serve(async (script) => {
      script.artifact('One ');
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      script.artifact('two.', { append: true });
      script.status(TaskState.TASK_STATE_COMPLETED);
    });
    const { start, answer } = await build({ server });
    const running = start();
    await until(() => answer() === 'One ');
    release();
    server.cut();
    await running;
    expect(answer()).toBe('One two.');
    expect(server.calls()).toContain('GetTask');
    expect(server.calls()).not.toContain('SubscribeToTask');
  });

  it('adds a final answer that contradicts the streamed one, and says so', async () => {
    const server = await serve((script) => {
      script.artifact('The train is at 9.');
      script.artifact('The train is at 10.', { last: true });
      script.status(TaskState.TASK_STATE_COMPLETED);
    });
    const { run, start, answer } = await build({ server });
    await start();
    expect(answer()).toBe('The train is at 9.\n\n---\n\nThe train is at 10.');
    expect(hasRevisedA2AAnswer(run)).toBe(true);
  });

  it.each([
    [TaskState.TASK_STATE_FAILED, ErrorTypes.A2A_TASK_FAILED],
    [TaskState.TASK_STATE_REJECTED, ErrorTypes.A2A_REJECTED],
  ])(
    'ends with a code of ours for state %s, and never with the remote text',
    async (state, code) => {
      const server = await serve((script) => script.status(state, 'stack trace of the remote'));
      const { run, start, answer, reasoning } = await build({ server });
      const error = await start().catch((reason) => reason);
      expect(error.code).toBe(code);
      expect(error.message).not.toContain('stack trace');
      expect(answer() + reasoning.join('')).toBe('');
      expect(JSON.stringify(run.getRunMessages() ?? [])).not.toContain('stack trace');
      expect(server.calls()).toEqual(['SendStreamingMessage']);
    },
  );

  it.each([
    ['an answer', TaskState.TASK_STATE_COMPLETED],
    ['a question', TaskState.TASK_STATE_INPUT_REQUIRED],
  ])('refuses %s in a status that is larger than an artifact may be', async (_name, state) => {
    const server = await serve((script) => script.status(state, 'é'.repeat(600)));
    const { start, answer } = await build({ server, options: { maxArtifactBytes: 1024 } });
    await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_TOO_LARGE });
    expect(answer()).toBe('');
  });

  it('calls no model of ours when the remote agent is gone', async () => {
    const server = await serve(answering());
    const harness = await build({ server, options: { rpcTimeoutMs: 1000 } });
    await server.close();
    await expect(harness.start()).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });
    expect(harness.answer()).toBe('');
  });

  describe('files', () => {
    const file = { file_id: 'f1', filename: 'a.csv', type: 'text/csv', bytes: 3 } as TFile;
    const host = (inputs: TFile[] = []) => ({
      getInputs: async () => inputs,
      read: async () =>
        (async function* () {
          yield Buffer.from('a,b');
        })(),
      save: jest.fn(async ({ filename }) => ({ ...file, filename })),
    });
    const csv = () => ({ defaultInputModes: ['text/plain', 'text/*'] });

    it('sends them by content when that is on, and refuses them otherwise', async () => {
      const server = await serve(answering(), csv);
      const on = await build({ server, options: { sendFiles: true } }, { a2aFiles: host([file]) });
      await on.start();
      const { parts } = JSON.parse(server.requests[server.requests.length - 1]?.body ?? '{}').params
        .message;
      expect(parts[1]).toMatchObject({ raw: Buffer.from('a,b').toString('base64') });
      const off = await build({ server }, { a2aFiles: host([file]) });
      await expect(off.start()).rejects.toMatchObject({ code: ErrorTypes.A2A_FILES_UNSUPPORTED });
    });

    it('sends them without words, but not a message that is empty', async () => {
      const server = await serve(answering(), csv);
      const options = { sendFiles: true };
      const a2aTurn = { text: ' ' };
      const { start } = await build({ server, options }, { a2aTurn, a2aFiles: host([file]) });
      await start();
      const { parts } = JSON.parse(server.requests[server.requests.length - 1]?.body ?? '{}').params
        .message;
      expect(parts).toEqual([expect.objectContaining({ filename: 'a.csv' })]);
      server.requests.length = 0;
      const unsupported = { code: ErrorTypes.A2A_FILES_UNSUPPORTED };
      const empty = await build({ server, options }, { a2aTurn, a2aFiles: host() });
      await expect(empty.start()).rejects.toMatchObject(unsupported);
      const off = await build({ server }, { a2aTurn, a2aFiles: host([file]) });
      await expect(off.start()).rejects.toMatchObject(unsupported);
      expect(server.calls()).toEqual([]);
    });

    it('refuses one whose store cannot give it back', async () => {
      const { read } = createA2AFileHost({
        getStrategyFunctions: () => ({ getDownloadStream: null }),
      } as unknown as Parameters<typeof createA2AFileHost>[0]);
      await expect(read(file)).rejects.toMatchObject({ code: ErrorTypes.A2A_FILES_UNSUPPORTED });
    });

    /** Each leg of the task returns its files, and all but the last one end with a question. */
    async function converse(conversationId: string, legs: string[][]) {
      let leg = 0;
      const server = await serve((script) => {
        const files = legs[leg].map((filename) => ({
          content: { $case: 'raw' as const, value: Buffer.from(filename) },
          mediaType: 'text/csv',
          metadata: undefined,
          filename,
        }));
        leg += 1;
        if (files.length > 0) script.artifact(files, { id: `files-${leg}`, last: true });
        const more = leg < legs.length;
        script.status(
          more ? TaskState.TASK_STATE_INPUT_REQUIRED : TaskState.TASK_STATE_COMPLETED,
          more ? 'And then?' : undefined,
        );
      });
      const a2aFiles = host();
      const harness = { server, conversationId };
      await (await build(harness, { a2aFiles })).start();
      for (let next = 1; next < legs.length; next += 1) {
        const input = { a2aFiles, a2aTurn: undefined, sessionStartSource: 'resume' as const };
        await (await build(harness, input)).resume(`answer ${next}`);
      }
      return a2aFiles.save.mock.calls.map(([{ filename }]) => filename);
    }

    it('stores the ones that come after each of several questions', async () => {
      const saved = await converse('conversation-files-legs', [[], ['a.csv'], ['b.csv']]);
      expect(saved).toEqual(['a.csv', 'b.csv']);
    });

    it('stores one that came before a question once', async () => {
      const saved = await converse('conversation-files-once', [['a.csv'], []]);
      expect(saved).toEqual(['a.csv']);
    });

    const returning = (parts: (server: string) => object[]) => {
      let origin = '';
      return serve(
        (script) => {
          script.artifact([text('Here.'), ...(parts(origin) as [])], { last: true });
          script.status(TaskState.TASK_STATE_COMPLETED);
        },
        (address) => {
          origin = address;
          return {};
        },
      );
    };
    const raw = {
      content: { $case: 'raw', value: Buffer.from('x') },
      filename: 'ticket.pdf',
      mediaType: 'application/pdf',
    };

    it('stores returned ones as attachments of the message', async () => {
      const server = await returning(() => [raw]);
      const a2aFiles: A2AFileHost = host();
      const { start, answer, toolEnds } = await build({ server }, { a2aFiles });
      await start();
      expect(answer()).toBe('Here.');
      expect(a2aFiles.save).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(toolEnds)).toContain('"mcp_files":[{"file_id":"f1"');
      expect(server.calls()).toEqual(['SendStreamingMessage']);
    });

    it('counts returned files together against the endpoint total size limit', async () => {
      const stored: Array<Record<string, unknown>> = [];
      const a2aFiles = createA2AFileHost({
        req: {
          user: { id: 'user-1', role: 'USER' },
          config: {
            fileConfig: {
              endpoints: {
                agents: { fileSizeLimit: 0.0001, totalSizeLimit: 0.0001 },
              },
            },
          },
        },
        agentId: 'agent-1',
        getInputs: () => [],
        loadFiles: async () => [],
        filterFiles: async ({ files }: { files: unknown[] }) => files,
        findFileById: async () => null,
        getFileStrategy: () => 'local',
        getStrategyFunctions: () => ({
          saveBuffer: async ({ fileName }: { fileName: string }) => `/uploads/${fileName}`,
        }),
        createFile: async (doc: Record<string, unknown>) => {
          stored.push(doc);
          return doc;
        },
        getRetentionExpiry: async () => ({}),
      } as unknown as Parameters<typeof createA2AFileHost>[0]);
      const first = {
        content: { $case: 'raw', value: Buffer.from(`<h1>${'a'.repeat(70)}</h1>`) },
        filename: 'a.html',
        mediaType: 'text/html',
      };
      const second = {
        content: { $case: 'raw', value: Buffer.from(`<h1>${'b'.repeat(70)}</h1>`) },
        filename: 'b.html',
        mediaType: 'text/html',
      };
      const server = await returning(() => [first, second]);
      const { start, toolEnds } = await build({ server }, { a2aFiles });
      await start();
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ filename: 'a.html', text: first.content.value.toString() });
      expect(JSON.stringify(toolEnds)).toContain('b.html: could not be stored');
      expect(JSON.stringify(toolEnds)).toContain(
        '"a2a_dropped_files":[{"filename":"b.html","reason":"total_limit"}]',
      );
    });

    it('reports structured reasons for dropped files and stops URL downloads over the total limit', async () => {
      const stored: Array<Record<string, unknown>> = [];
      const makeHost = (
        endpointConfig: Record<string, unknown>,
        saveBuffer?: ({ fileName }: { fileName: string }) => Promise<string>,
      ) =>
        createA2AFileHost({
          req: {
            user: { id: 'user-1', role: 'USER' },
            config: { fileConfig: { endpoints: { agents: endpointConfig } } },
          },
          agentId: 'agent-1',
          getInputs: () => [],
          loadFiles: async () => [],
          filterFiles: async ({ files }: { files: unknown[] }) => files,
          findFileById: async () => null,
          getFileStrategy: () => 'local',
          getStrategyFunctions: () => ({
            saveBuffer:
              saveBuffer ?? (async ({ fileName }: { fileName: string }) => `/uploads/${fileName}`),
          }),
          createFile: async (doc: Record<string, unknown>) => {
            stored.push(doc);
            return doc;
          },
          getRetentionExpiry: async () => ({}),
        } as unknown as Parameters<typeof createA2AFileHost>[0]);

      const rawServer = await returning(() => [
        {
          content: { $case: 'raw', value: Buffer.from('a'.repeat(900)) },
          filename: 'huge.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'raw', value: Buffer.from('exe') },
          filename: 'app.exe',
          mediaType: 'application/x-msdownload',
        },
        {
          content: { $case: 'raw', value: Buffer.from('a'.repeat(100)) },
          filename: 'ok-1.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'raw', value: Buffer.from('b'.repeat(100)) },
          filename: 'ok-2.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'raw', value: Buffer.from('c'.repeat(100)) },
          filename: 'broken.txt',
          mediaType: 'text/plain',
        },
      ]);
      const rawHost = makeHost(
        {
          fileLimit: 1,
          fileSizeLimit: 0.0005, // ~524 B
          totalSizeLimit: 0.001, // ~1048 B
          supportedMimeTypes: ['^text/plain$'],
        },
        async ({ fileName }) => {
          if (fileName.endsWith('broken.txt')) throw new Error('disk full');
          return `/uploads/${fileName}`;
        },
      );
      const rawRun = await build({ server: rawServer }, { a2aFiles: rawHost });
      await rawRun.start();
      expect(stored.map((doc) => doc.filename)).toEqual(['ok-1.txt', 'ok-2.txt']);
      const rawToolEnd = rawRun.toolEnds[0] as {
        output: { artifact: { a2a_dropped_files?: unknown[] } };
      };
      expect(rawToolEnd.output.artifact.a2a_dropped_files).toEqual([
        { filename: 'huge.txt', reason: 'too_large' },
        { filename: 'app.exe', reason: 'type_not_allowed' },
        { filename: 'broken.txt', reason: 'store_failed' },
      ]);

      stored.length = 0;
      let streamedChunks = 0;
      let abortedEarly = false;
      const urlServer = await returning((origin) => [
        {
          content: { $case: 'url', value: `${origin}/files/first.txt` },
          filename: 'first.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'url', value: `${origin}/files/second.txt` },
          filename: 'second.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'url', value: `${origin}/files/missing.txt` },
          filename: 'missing.txt',
          mediaType: 'text/plain',
        },
      ]);
      urlServer.fileHandler = (req, res) => {
        if (req.params.name === 'first.txt') {
          res.type('text/plain').send('x'.repeat(700));
          return;
        }
        if (req.params.name === 'missing.txt') {
          res.status(404).end();
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'text/plain');
        let timer: NodeJS.Timeout | undefined;
        let closed = false;
        req.on('close', () => {
          closed = true;
          if (streamedChunks < 20) abortedEarly = true;
          if (timer) clearTimeout(timer);
        });
        const push = () => {
          if (closed || streamedChunks >= 20) {
            if (!res.writableEnded) res.end();
            return;
          }
          streamedChunks += 1;
          res.write('y'.repeat(200));
          timer = setTimeout(push, 15);
        };
        push();
      };
      const urlHost = makeHost({
        fileSizeLimit: 0.001, // ~1048 B
        totalSizeLimit: 0.001, // ~1048 B
        supportedMimeTypes: ['^text/plain$'],
      });
      const urlRun = await build(
        { server: urlServer, options: { fetchArtifactUrls: true } },
        { a2aFiles: urlHost },
      );
      await urlRun.start();
      expect(stored.map((doc) => doc.filename)).toEqual(['first.txt']);
      expect(abortedEarly).toBe(true);
      expect(streamedChunks).toBeLessThan(20);
      const urlToolEnd = urlRun.toolEnds[0] as {
        output: { artifact: { a2a_dropped_files?: unknown[] } };
      };
      expect(urlToolEnd.output.artifact.a2a_dropped_files).toEqual([
        { filename: 'second.txt', reason: 'total_limit' },
        { filename: 'missing.txt', reason: 'fetch_failed' },
      ]);

      // Without a configured totalSizeLimit, options.maxFileBytes stays a per-file cap (matching raw files).
      const uncappedServer = await returning((origin) => [
        {
          content: { $case: 'url', value: `${origin}/files/part1.txt` },
          filename: 'part1.txt',
          mediaType: 'text/plain',
        },
        {
          content: { $case: 'url', value: `${origin}/files/part2.txt` },
          filename: 'part2.txt',
          mediaType: 'text/plain',
        },
      ]);
      uncappedServer.fileHandler = (_req, res) => {
        res.type('text/plain').send('z'.repeat(700));
      };
      const uncappedHost = host();
      const uncappedRun = await build(
        { server: uncappedServer, options: { fetchArtifactUrls: true, maxFileBytes: 1024 } },
        { a2aFiles: uncappedHost },
      );
      await uncappedRun.start();
      expect(uncappedHost.save).toHaveBeenCalledTimes(2);
    });

    it('fetches an address only when told to, without our credentials', async () => {
      const url = (origin: string) => [
        {
          content: { $case: 'url', value: `${origin}/files/a.csv` },
          filename: 'a.csv',
          mediaType: 'text/csv',
        },
      ];
      const server = await returning(url);
      const auth = { type: 'bearer', secret: 'token-1' };
      const off = await build({ server, options: { auth } }, { a2aFiles: host() });
      await off.start();
      expect(off.answer()).toContain(`[a.csv](${server.origin}/files/a.csv) (${server.address})`);
      expect(server.calls()).toEqual(['SendStreamingMessage']);
      const a2aFiles = host();
      const on = await build({ server, options: { auth, fetchArtifactUrls: true } }, { a2aFiles });
      await on.start();
      expect(a2aFiles.save.mock.calls[0][0]).toMatchObject({ buffer: Buffer.from('file a.csv') });
      expect(server.requests[server.requests.length - 1]?.headers.authorization).toBeUndefined();
    });

    it('never fetches from a private address of another origin, exempted or not', async () => {
      const other = await serve(answering());
      const server = await returning(() => [
        {
          content: { $case: 'url', value: `${other.origin}/files/a.csv` },
          filename: 'a.csv',
          mediaType: '',
        },
      ]);
      const a2aFiles = host();
      const { start, answer } = await build(
        {
          server,
          options: {
            fetchArtifactUrls: true,
            allowedAddresses: [server.address, other.address],
          },
        },
        { a2aFiles },
      );
      await start();
      expect(other.requests).toEqual([]);
      expect(a2aFiles.save).not.toHaveBeenCalled();
      expect(answer()).toContain('[a.csv]');
    });
  });

  describe('refusals', () => {
    it.each([
      [
        'an interface on another origin',
        () => ({
          supportedInterfaces: [
            {
              url: 'http://10.0.0.9/rpc',
              protocolBinding: 'JSONRPC',
              tenant: '',
              protocolVersion: '1.0',
            },
          ],
        }),
        'sdk_runtime_invalid',
      ],
      [
        'a card that speaks 0.3 only',
        (origin: string) => ({
          supportedInterfaces: [
            {
              url: `${origin}/rpc`,
              protocolBinding: 'JSONRPC',
              tenant: '',
              protocolVersion: '0.3.0',
            },
          ],
        }),
        'sdk_runtime_invalid',
      ],
      [
        'a required extension',
        () => ({
          capabilities: {
            streaming: true,
            extensions: [{ uri: 'urn:x', description: '', required: true, params: undefined }],
          },
        }),
        'sdk_runtime_extension_required',
      ],
    ])('refuses %s', async (_name, overrides, code) => {
      const server = await serve(answering(), overrides);
      const { start } = await build({ server });
      await expect(start()).rejects.toMatchObject({ code });
      expect(server.calls()).toEqual([]);
    });

    it('refuses a private address that the operator did not allow', async () => {
      const server = await serve(answering());
      const { start } = await build({ server, options: { allowedAddresses: [] } });
      await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });
      expect(server.requests).toEqual([]);
    });

    it('sends nothing when the variable that holds the credential is not set', async () => {
      const server = await serve(answering());
      const auth = { type: 'bearer', secret: '${A2A_SPEC_UNSET}' };
      const { start } = await build({ server, options: { auth } });
      await expect(start()).rejects.toMatchObject({ code: 'sdk_runtime_unavailable' });
      expect(server.requests).toEqual([]);
    });

    it('refuses an unsigned card when keys are configured', async () => {
      const server = await serve(answering());
      const trustedKeys = { keys: [{ kid: 'k1', kty: 'EC' }] };
      const { start } = await build({ server, options: { trustedKeys } });
      await expect(start()).rejects.toMatchObject({ code: 'sdk_runtime_invalid' });
    });

    it('accepts a card signed by a trusted key, and prints nothing of any other', async () => {
      const debug = jest.spyOn(console, 'debug').mockImplementation();
      try {
        const [ours, theirs] = ['ours', 'theirs'].map((kid) => {
          const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
          const protectedHeader = { alg: 'ES256', typ: 'JOSE', kid };
          const key = { ...publicKey.export({ format: 'jwk' }), kid };
          return {
            key,
            sign: generateAgentCardSignature(privateKey, protectedHeader, {
              words: 'REMOTE WORDS',
            }),
          };
        });
        const trustedKeys = { keys: [ours.key] };
        const signed = await serve(answering(), undefined, 0, (card) =>
          theirs.sign(card).then(ours.sign),
        );
        const accepted = await build({ server: signed, options: { trustedKeys } });
        await accepted.start();
        expect(accepted.answer()).toBe('Booked.');
        const other = await serve(answering(), undefined, 0, theirs.sign);
        const refused = await build({ server: other, options: { trustedKeys } });
        await expect(refused.start()).rejects.toMatchObject({ code: 'sdk_runtime_invalid' });
        expect(JSON.stringify(debug.mock.calls)).not.toContain('REMOTE WORDS');
      } finally {
        debug.mockRestore();
      }
    });

    it('asks no plugin whether the remote agent should go on', async () => {
      const register = jest.fn(() => 0);
      setPluginHookSource({ register, hasHooks: () => true });
      try {
        await build({ server: await serve(answering()) });
      } finally {
        setPluginHookSource(undefined);
      }
      expect(register).toHaveBeenCalledTimes(1);
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ canContinue: false }));
    });

    it('refuses a compaction, a caller with tools, and a run without a prepared turn', async () => {
      const server = await serve(answering());
      const unsupported = { code: 'sdk_runtime_composition_unsupported' };
      await expect(build({ server }, { summarizeOnly: true })).rejects.toMatchObject(unsupported);
      const clientToolNames = new Set(['local_shell']);
      await expect(build({ server }, { clientToolNames })).rejects.toMatchObject(unsupported);
      await expect(build({ server }, { a2aTurn: undefined })).rejects.toMatchObject({
        code: 'sdk_runtime_unavailable',
      });
    });

    it('refuses an agent with tools, and gives any other only the question tool', async () => {
      const endpoint = configure({ server: await serve(answering()) }).endpoints?.agents;
      const { sdk_runtime } = agent;
      expect(() => resolveA2ATools({ sdk_runtime, tools: ['calculator'] }, endpoint)).toThrow(
        expect.objectContaining({ code: 'sdk_runtime_tools_unsupported' }),
      );
      expect(resolveA2ATools({ sdk_runtime, tools: [] }, endpoint)).toEqual(['ask_user_question']);
      expect(resolveA2ATools({ tools: ['calculator'] }, endpoint)).toBeUndefined();
    });

    it('stops at the number of runs one process may have', async () => {
      let release: () => void = () => undefined;
      const server = await serve(async (script) => {
        script.artifact('Working');
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        script.status(TaskState.TASK_STATE_COMPLETED);
      });
      const options = { maxConcurrentRuns: 1 };
      const first = await build({ server, options });
      const running = first.start();
      await until(() => first.answer() === 'Working');
      const second = await build({ server, options });
      await expect(second.start()).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });
      release();
      await running;
    });

    it('reports a response over maxResponseBytes as too large', async () => {
      const server = await serve((script) => {
        script.artifact('x'.repeat(12_000), { last: true });
        script.status(TaskState.TASK_STATE_COMPLETED);
      });
      const { start } = await build({
        server,
        options: { maxArtifactBytes: 1024, maxFileBytes: 1024 },
      });
      await expect(start()).rejects.toMatchObject({ code: ErrorTypes.A2A_TOO_LARGE });
    });

    it('re-reads a cached card after a call fails against its old interface', async () => {
      let version = 1;
      let cardReads = 0;
      const { createServer, request: httpRequest } = await import('node:http');
      const live = await serve(answering('Updated.'));
      const liveUrl = new URL(`${live.origin}/rpc`);
      const proxy = createServer((req, res) => {
        if (req.url === '/.well-known/agent-card.json') {
          cardReads += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              name: 'Rotating',
              description: 'Rotates its RPC path',
              version: String(version),
              capabilities: { streaming: true },
              defaultInputModes: ['text/plain'],
              defaultOutputModes: ['text/plain'],
              skills: [],
              supportedInterfaces: [
                {
                  url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}/rpc-v${version}`,
                  protocolBinding: 'JSONRPC',
                  protocolVersion: '1.0',
                },
              ],
            }),
          );
          return;
        }
        if (req.url !== `/rpc-v${version}`) {
          res.writeHead(404).end();
          return;
        }
        const upstream = httpRequest(
          {
            hostname: liveUrl.hostname,
            port: liveUrl.port,
            path: liveUrl.pathname,
            method: 'POST',
            headers: { ...req.headers, host: liveUrl.host },
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        req.pipe(upstream);
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const { port } = proxy.address() as { port: number };
      const address = `127.0.0.1:${port}`;
      const options = {
        card: `http://${address}/.well-known/agent-card.json`,
        allowedAddresses: [address],
        cardTtlMs: 60_000,
      };
      try {
        const first = await build({ server: live, options });
        await first.start();
        expect(first.answer()).toBe('Updated.');
        expect(cardReads).toBe(1);

        version = 2;
        const stale = await build({ server: live, options });
        await expect(stale.start()).rejects.toMatchObject({ code: ErrorTypes.A2A_UNAVAILABLE });

        const refreshed = await build({ server: live, options });
        await refreshed.start();
        expect(refreshed.answer()).toBe('Updated.');
        expect(cardReads).toBe(2);
      } finally {
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
      }
    });
  });
});
