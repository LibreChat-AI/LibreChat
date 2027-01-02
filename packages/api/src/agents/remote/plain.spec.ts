import { Keyv } from 'keyv';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { createServer } from 'node:http';
import { tool } from '@langchain/core/tools';
import { createHash, randomUUID } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, logger, runAsSystem } from '@librechat/data-schemas';
import {
  Constants,
  ContentTypes,
  FileContext,
  FileSources,
  PermissionBits,
} from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Response } from 'express';
import type { Server } from 'node:http';
import type {
  RemoteAgentHost,
  RemoteChatOutput,
  RemoteAgentServices,
  RemoteResponsesOutput,
} from './ports';
import type { RemoteAgentPorts, RemoteAgentWiring, RemoteRequest } from './express';
import type { ChatCompletionRunEnvelope, ResponsesRunEnvelope } from '../envelope';
import type { ResponseTitleHost } from '../responses/title';
import type { ServerRequest } from '~/types/http';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createStoredForegroundResponseReader } from '../responses/stored';
import { createChatCompletionOutput } from '../openai/output';
import { createCodeApiUploadRegistry } from '~/utils/code';
import { createRemoteAgentExecutor } from './executor';
import { createTitleService } from '~/titles/service';
import { createAgentRunEnvelope } from '../envelope';
import { createRemoteAgentPorts } from './express';
import { FlowStateManager } from '~/flow/manager';
import { GenerationJobManager } from '~/stream';

const TENANT = 'tenant-1';
const appConfig = { endpoints: { agents: { capabilities: [] } } } as unknown as AppConfig;

let mongo: MongoMemoryServer;
let model: Server;
let ports: RemoteAgentPorts;
let user: RemoteRequest['user'];
/** The skills that the caller may see. */
let visible: object[] = [];
/** What the model was asked, without what only names the run. */
let asked: {
  messages: { role: string; content: string }[];
  name: string;
  stream?: boolean;
  system?: object[];
}[] = [];
/** The other fields of each model request. */
let sent: object[] = [];
/** What the model does instead of answering. */
let failure: 'refuse' | 'cut' | undefined;
/** Why the provider says that an answer ended. */
let finish = 'stop';
/** How the title model answers; `hang` never does. */
let naming: 'answer' | 'refuse' | 'hang' = 'answer';
/** Titles the conversations of the runs, for the tests that turn it on. */
let titles: ResponseTitleHost | undefined;
const TITLE_MODEL = 'title-model';
const env = { ...process.env };
/** The Responses run that was asked for last, until it has stored its turn. */
let settled: Promise<unknown> | undefined;
/** The run that was opened last, and the files that its tools save. */
let runId = '';
let saveFiles: () => ReturnType<typeof saveFile>[] = () => [];
/** Whether the model runs one command before it answers. */
let command = false;
/** When the next request arrives, for the tests of what a prompt is dated by. */
let now: number | undefined;
/** Whether the model never stops asking for another command. */
let loops = false;
/** The tools each request to the model offered, by name. */
let offered: string[][] = [];
/** Lets every tool a run asks for exist. */
let anyTool = false;
/** The files each command was given, by name. */
let commandFiles: string[][] = [];

const bashTool = tool(
  async (_args, config) => {
    const { _injected_files: files = [] } = config.toolCall as { _injected_files?: object[] };
    commandFiles.push(files.map((file) => (file as { name: string }).name));
    return 'done';
  },
  {
    name: 'bash_tool',
    description: 'Runs a command',
    schema: { type: 'object', properties: { command: { type: 'string' } } },
  },
);
const methods = () => createMethods(mongoose);

/** Stores a file as code execution does, and gives back what a run gets for it. */
async function saveFile(
  conversationId: string,
  { file_id, text = file_id }: { file_id: string; text?: string },
) {
  const file = {
    file_id,
    user: user.id,
    conversationId,
    messageId: runId,
    filename: `${file_id}.txt`,
    filepath: `/uploads/${file_id}.txt`,
    bytes: text.length,
    type: 'text/plain',
    source: FileSources.local,
    context: FileContext.execute_code_snapshot,
    text,
    metadata: {
      codeOutput: {
        messageId: runId,
        sha256: createHash('sha256').update(text).digest('hex'),
      },
    },
  };
  await mongoose.models.File.create(file);
  return { ...file, toolCallId: 'call_1' };
}

const collectFiles = ({ artifactPromises }: { artifactPromises: Promise<unknown>[] }) => {
  artifactPromises.push(...saveFiles());
  return async () => undefined;
};

beforeAll(async () => {
  model = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const { messages, model: name, stream, system, tools = [], ...settings } = JSON.parse(body);
      sent.push(settings);
      const turn = asked.push({ messages, name, stream, ...(system && { system }) });
      offered.push(tools.map((entry: { function?: { name: string } }) => entry.function?.name));
      if (req.url?.endsWith('/messages')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        const error = { type: 'invalid_request_error', message: 'Only the prompt matters' };
        return res.end(JSON.stringify({ type: 'error', error }));
      }
      if (name === TITLE_MODEL && naming === 'hang') return;
      if (name === TITLE_MODEL && naming === 'answer') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const message = { role: 'assistant', content: 'A Friendly Greeting' };
        return res.end(
          JSON.stringify({
            id: 'title',
            object: 'chat.completion',
            created: 1,
            model: name,
            choices: [{ index: 0, message, finish_reason: 'stop' }],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }),
        );
      }
      if (failure === 'refuse' || name === TITLE_MODEL) {
        res.writeHead(400, { 'content-type': 'application/json' });
        const error = { message: 'The model said no', code: 'refused' };
        return res.end(JSON.stringify({ error }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (delta: object, finish_reason: string | null = null, usage?: object) =>
        res.write(
          `data: ${JSON.stringify({
            /** The graph takes a second answer with the same id for a new version of the first. */
            id: `completion-${turn}`,
            object: 'chat.completion.chunk',
            created: 1,
            model: name,
            choices: [{ index: 0, delta, finish_reason }],
            usage,
          })}\n\n`,
        );
      chunk({ role: 'assistant', content: 'Hello from ' });
      if (failure === 'cut') return setTimeout(() => res.destroy(), 50);
      const transfer = tools
        .map((entry: { function: { name: string } }) => entry.function.name)
        .find((entry: string) => entry.startsWith(Constants.LC_TRANSFER_TO_));
      /** Agents that can hand over to each other do so once, not until the run is out of steps. */
      const answered =
        messages.some(({ role }: { role: string }) => role === 'tool') ||
        (transfer != null && asked.length > 1);
      if (command && (loops || !answered)) {
        const delegates = tools.some(
          (entry: { function: { name: string } }) => entry.function.name === 'subagent',
        );
        const task = { description: 'Run it', subagent_type: 'agent_coder' };
        let call = { name: 'bash_tool', arguments: '{"command":"ls"}' };
        if (delegates) call = { name: 'subagent', arguments: JSON.stringify(task) };
        else if (transfer) call = { name: transfer, arguments: '{}' };
        chunk({
          tool_calls: [{ index: 0, id: `call_bash_${turn}`, type: 'function', function: call }],
        });
        chunk({}, 'tool_calls');
        return res.end('data: [DONE]\n\n');
      }
      chunk({ content: 'the model.' });
      chunk({}, finish, { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((resolve) => model.listen(0, '127.0.0.1', resolve));
  const { port } = model.address() as AddressInfo;
  process.env.OPENAI_API_KEY = 'test-key';
  process.env.OPENAI_REVERSE_PROXY = `http://127.0.0.1:${port}/v1`;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  process.env.ANTHROPIC_REVERSE_PROXY = `http://127.0.0.1:${port}`;

  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  const db = createMethods(mongoose);
  await runAsSystem(async () => {
    const owner = await mongoose.models.User.create({
      email: 'plain@example.test',
      role: 'USER',
      tenantId: TENANT,
    });
    user = { id: String(owner._id), role: 'USER', tenantId: TENANT } as RemoteRequest['user'];
    await mongoose.models.Agent.create({
      id: 'agent_plain',
      name: 'Plain',
      author: owner._id,
      tenantId: TENANT,
      provider: 'openAI',
      model: 'gpt-4o-mini',
      instructions: 'Answer briefly.',
    });
  });
  ports = createRemoteAgentPorts({
    db,
    get titles() {
      return titles;
    },
    keyRuns: {
      open: (_req: object, run: { runId: string }) => {
        runId = run.runId;
      },
    },
    balance: { admit: async () => undefined, takeDecision: async () => undefined },
    prepareGrant: async () => undefined,
    canCreateSkill: async () => false,
    getEndpointModels: async () => ({
      openAI: ['gpt-4o-mini', 'gpt-5'],
      anthropic: ['claude-sonnet-4-5'],
    }),
    getEndpointsConfig: async () => ({
      openAI: {
        order: 0,
        userProvide: false,
        modelReasoningEfforts: { 'gpt-5': ['low', 'medium', 'high'] },
      },
    }),
    getEffectivePermissions: async () => PermissionBits.VIEW,
    getConfigServers: async () => undefined,
    loadToolDefinitions: async ({ agent }: { agent: { tools: string[] } }) =>
      anyTool
        ? {
            tools: [],
            toolContextMap: {},
            toolDefinitions: agent.tools.map((name) => ({
              name,
              description: name,
              parameters: { type: 'object', properties: {} },
            })),
          }
        : undefined,
    loadTools: async () => ({ loadedTools: command ? [bashTool] : [] }),
    enrichTools: async ({ result }: { result: object }) => result,
    provisionFiles: () => async () => undefined,
    toolEnd: collectFiles,
    streamToolEnd: collectFiles,
    summarization: () => ({}),
    getSkillMethods: () => db,
    getKeptCalls: () => new FlowStateManager<string>(new Keyv(), { ttl: 60_000, ci: true }),
    getSkillToolDeps: () => ({
      /* Access is faked by `findAccessibleResources`; the use check has its own table. */
      checkSkillUse: () => ({ user: async () => null, accept: async () => true }),
      getSkillByName: db.getSkillByName,
      listSkillFiles: db.listSkillFiles,
      uploadRegistry: createCodeApiUploadRegistry(),
      getStrategyFunctions: () => ({
        getDownloadStream: async () => Readable.from(Buffer.from('print')),
      }),
      batchUploadCodeEnvFiles: async ({
        id,
        files,
      }: {
        id: string;
        files: { filename: string }[];
      }) => ({
        storage_session_id: `session-${id}`,
        files: files.map(({ filename }) => ({ fileId: `uploaded-${id}`, filename })),
      }),
    }),
    buildAgentToolContext: ({
      agent,
      config,
    }: {
      agent: object;
      config: { toolDefinitions?: object[] };
    }) => ({ agent, toolDefinitions: config.toolDefinitions }),
    resolveMemoryAvailability: () => true,
    getLinkedInstructionsResolver: () => async () => undefined,
    findAccessibleResources: async () => visible,
    findPluginSkillIds: async () => [],
    withDeploymentSkillIds: (ids: object[]) => ids,
    getTokenConfigStore: () => undefined,
    getMCPManager: () => ({}),
    getOwnerText: () => undefined,
    getUsageKey: () => undefined,
    agentLogHandler: { handle: () => undefined },
    contextualizeModelUsage: (usage: object) => usage,
  } as unknown as RemoteAgentWiring);
});

afterAll(async () => {
  process.env = env;
  await mongoose.disconnect();
  await mongo.stop();
  await new Promise((resolve) => model.close(resolve));
});

beforeEach(() => {
  asked = [];
  finish = 'stop';
  loops = false;
  sent = [];
  failure = undefined;
  naming = 'answer';
  visible = [];
  saveFiles = () => [];
  command = false;
  offered = [];
  anyTool = false;
  commandFiles = [];
  now = undefined;
  GenerationJobManager.configure({
    jobStore: new InMemoryJobStore(),
    eventTransport: new InMemoryEventTransport(),
  });
});

afterEach(() => GenerationJobManager.destroy());

const base = () => ({ requestId: 'request-1', receivedAt: now ?? Date.now(), principal: user });

/** What a caller inside the process may use: plain values, and no request behind any of them. */
function createServices(): RemoteAgentServices {
  const turn: RemoteAgentServices['turn'] = { user, config: appConfig };
  /** Context and files still name a request. They read only its caller and its config. */
  const bare = turn as ServerRequest;
  const unused = () => {
    throw new Error('not used by an agent without tools');
  };
  return {
    user,
    appConfig,
    tenantId: TENANT,
    turn,
    toolApprovals: methods(),
    get hasResolvedConversation() {
      return 'resolvedConversation' in turn;
    },
    publish: (facts) => {
      Object.assign(turn, facts);
    },
    openRecord: () => undefined,
    openSdkFiles: () => undefined,
    openRunFiles: () => undefined,
    balance: { admit: async () => undefined, takeDecision: async () => undefined },
    prepareGrant: async () => undefined,
    isGranted: () => false,
    isTemporary: () => false,
    resolveMCPStrict: async () => false,
    checkMCPLoad: () => undefined,
    resolveToolRoleGrants: async () => ({
      runCode: false,
      fileSearch: false,
      webSearch: false,
      skills: false,
    }),
    canCreateSkill: async () => false,
    primeSkills: async () => ({}),
    getEndpointModels: async () => ({ openAI: ['gpt-4o-mini'] }),
    prewarmCode: () => undefined,
    resolveParameters: async () => undefined,
    getConfigServers: async () => undefined,
    loadToolDefinitions: async () => null,
    loadTools: unused,
    enrichTools: unused,
    provisionFiles: () => unused,
    discoverConnectedAgents: async () => ({
      edges: [],
      agentConfigs: new Map(),
      skippedAgentIds: new Set(),
    }),
    resolveSubagents: async ({ primaryConfig, agentToolContexts }) => ({
      agentToolContexts,
      runAgents: [primaryConfig],
      handoffAgentConfigs: new Map(),
      userMCPAuthMap: undefined,
      getToolContext: () => agentToolContexts.get(primaryConfig.id)!,
    }),
    buildScopedContext: async () => new Map(),
    openMemories: () => ({
      load: async () => undefined,
      read: async () => ({ contents: [] }),
      rights: async () => ({ allowed: false, reader: 'key' }),
    }),
    openTurnContext: async () => undefined,
    applyContext: (apply, params, deps) => apply({ ...params, req: bare }, deps),
    files: (host) => ({ ...host, req: bare }),
  };
}

function chatOutput(): { output: RemoteChatOutput; answers: unknown[]; frames: string[] } {
  const answers: unknown[] = [];
  const frames: string[] = [];
  const writer = { write: (frame: string) => frames.push(frame) > 0 };
  const output: RemoteChatOutput = {
    writer,
    connection: { isClosed: () => false, onClose: () => () => undefined },
    beginStream: () => undefined,
    end: () => undefined,
    json: (body) => {
      answers.push(body);
    },
    error: (status, message) => {
      throw new Error(`${status}: ${message}`);
    },
    executionError: (error) => {
      throw error;
    },
    toolEnd: () => async () => undefined,
    attachments: () => () => undefined,
    summarization: () => ({}),
    createCompletion: (options) =>
      createChatCompletionOutput({
        ...options,
        req: {} as Parameters<typeof createChatCompletionOutput>[0]['req'],
        writer,
        storage: {} as Parameters<typeof createChatCompletionOutput>[0]['storage'],
      }),
  };
  return { output, answers, frames };
}

function responsesOutput(): { output: RemoteResponsesOutput; answers: unknown[] } {
  const answers: unknown[] = [];
  /** The transport and writer are typed as an HTTP response. A plain answer uses only `json`. */
  const response = {
    json: (body: unknown) => {
      answers.push(body);
      return response;
    },
  } as Partial<Response> as Response;
  const output: RemoteResponsesOutput = {
    writer: response,
    beginStream: () => undefined,
    error: (status, message) => {
      throw new Error(`${status}: ${message}`);
    },
    executionError: (error) => {
      throw error;
    },
    retire: async () => undefined,
    toolEnd: () => async () => undefined,
    attachments: () => () => undefined,
    streamToolEnd: () => async () => undefined,
    streamAttachments: () => () => undefined,
    summarization: () => ({}),
    createRuntime: ({ generateResponseId }) => ({
      background: false,
      responseId: generateResponseId?.() ?? 'resp_plain',
      failed: (failed) => ({ ...failed, status: 'failed' }),
      hooks: {},
      inputChain: (chain) => ({ ...chain, lastStoredId: chain.parentMessageId }),
      graphOptions: async () => ({}),
      graphMessages: (messages) => messages,
      pausedSkills: () => [],
      pausedContextMeta: () => undefined,
      holdFiles: async () => undefined,
      keepAuthoredSkills: () => undefined,
      seedAggregator: () => undefined,
      composeResponse: (value) => value,
      composeFiles: async (files) => files,
      visibleOutputTokens: (tokens) => tokens,
      completeTurn: (_input, complete) => complete(),
      toolContext: () => ({ streamId: null }),
      processRun: (run, ...args) => run.processStream(...args),
      resolveContinuation: async () => ({
        conversationId: 'conversation-plain',
        parentMessageId: 'parent-plain',
      }),
    }),
    transport: () => ({ type: 'json', response }),
  };
  return { output, answers };
}

/** The route as the app builds it: the same executor, with a host bound to a request. */
function createApp(config = appConfig) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { user, config, tenantId: TENANT });
    next();
  });
  const executor = createRemoteAgentExecutor(ports.deps);
  app.post('/chat', async (req, res) => {
    const envelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'chat.completions',
      payload: req.body,
    });
    await executor.chat(envelope, ports.chat(envelope, { req: req as RemoteRequest, res }));
  });
  app.post('/responses', async (req, res) => {
    const envelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'responses',
      payload: req.body,
    });
    settled = executor.responses(
      envelope,
      ports.responses(envelope, { req: req as RemoteRequest, res }),
    );
    await settled;
  });
  return app;
}

/** An answer without its ids and times, which differ between any two runs. */
const stable = (value: unknown) =>
  JSON.parse(
    JSON.stringify(value, (key, inner) =>
      ['id', 'created', 'created_at', 'completed_at'].includes(key) ? undefined : inner,
    ),
  );

describe('a remote agent run without Express', () => {
  const chat = { model: 'agent_plain', messages: [{ role: 'user' as const, content: 'Hi' }] };
  const responses = { model: 'agent_plain', input: 'Hi', store: false };

  it('answers Chat Completions as the route does', async () => {
    const http = await request(createApp()).post('/chat').send(chat).expect(200);
    const { output, answers } = chatOutput();
    const envelope: ChatCompletionRunEnvelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'chat.completions',
      payload: chat,
    });
    const host: RemoteAgentHost<RemoteChatOutput> = { services: createServices(), output };

    await createRemoteAgentExecutor(ports.deps).chat(envelope, host);

    expect(http.body.choices[0].message.content).toBe('Hello from the model.');
    expect(answers.map(stable)).toEqual([stable(http.body)]);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toEqual(asked[0]);
  });

  it('streams Chat Completions as the route does', async () => {
    const payload = { ...chat, stream: true };
    const http = await request(createApp()).post('/chat').send(payload).expect(200);
    const { output, frames } = chatOutput();
    const envelope: ChatCompletionRunEnvelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'chat.completions',
      payload,
    });

    await createRemoteAgentExecutor(ports.deps).chat(envelope, {
      services: createServices(),
      output,
    });

    const events = (text: string) =>
      text
        .split('\n\n')
        .filter((frame) => frame.startsWith('data: {'))
        .map((frame) => stable(JSON.parse(frame.slice('data: '.length))));
    expect(events(http.text).length).toBeGreaterThan(2);
    expect(events(frames.join(''))).toEqual(events(http.text));
  });

  it.each([
    ['kept', true],
    ['not kept', false],
  ])('starts the sandbox early for a conversation that is %s: %s', async (_case, store) => {
    const prewarmCode = jest.fn();
    const envelope: ResponsesRunEnvelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'responses',
      payload: { ...responses, store },
    });

    await createRemoteAgentExecutor(ports.deps).responses(envelope, {
      services: { ...createServices(), prewarmCode },
      output: responsesOutput().output,
    });

    const run = {
      conversationId: 'conversation-plain',
      agents: [expect.objectContaining({ id: responses.model })],
    };
    expect(prewarmCode.mock.calls).toEqual(store ? [[run]] : []);
  });

  it('answers Responses as the route does', async () => {
    const http = await request(createApp()).post('/responses').send(responses).expect(200);
    const { output, answers } = responsesOutput();
    const envelope: ResponsesRunEnvelope = createAgentRunEnvelope({
      ...base(),
      protocol: 'responses',
      payload: responses,
    });
    const host: RemoteAgentHost<RemoteResponsesOutput> = { services: createServices(), output };

    await createRemoteAgentExecutor(ports.deps).responses(envelope, host);

    expect(http.body).toMatchObject({ object: 'response', status: 'completed' });
    expect(answers.map(stable)).toEqual([stable(http.body)]);
    expect(asked[1]).toEqual(asked[0]);
  });
});

describe('a streamed Responses run that fails', () => {
  const ask = async () => {
    const payload = { model: 'agent_plain', input: 'Hi', store: false, stream: true };
    const { text } = await request(createApp()).post('/responses').send(payload).expect(200);
    const frames = text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice('data: '.length));
    expect(frames.pop()).toBe('[DONE]');
    return frames.map((frame) => JSON.parse(frame));
  };
  const ends = ['response.completed', 'response.failed', 'error'];

  it.each(['refuse', 'cut'] as const)('says so once, as the last event (%s)', async (kind) => {
    failure = kind;
    const events = await ask();
    const last = events[events.length - 1];
    expect(events.filter(({ type }) => ends.includes(type))).toEqual([last]);
    expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, index) => index));
    expect(last).toMatchObject({
      type: 'response.failed',
      response: { id: events[0].response.id, status: 'failed', completed_at: null, usage: null },
    });
  });

  it('gives the error the JSON answer gives', async () => {
    failure = 'refuse';
    const payload = { model: 'agent_plain', input: 'Hi', store: false };
    const json = await request(createApp()).post('/responses').send(payload).expect(400);
    const events = await ask();
    const { error } = events[events.length - 1].response;
    const { type, message, code } = json.body.error;
    expect(message).toContain('The model said no');
    const [failed, refused] = [events[0].response.id, message.match(/resp_\w+/)[0]];
    expect(error).toEqual({ type, message: message.replace(refused, failed), code });
  });

  it('keeps what the caller has already received, as incomplete', async () => {
    failure = 'cut';
    const events = await ask();
    expect(events[events.length - 1].response.output).toEqual([
      expect.objectContaining({
        type: 'message',
        status: 'incomplete',
        content: [expect.objectContaining({ type: 'output_text', text: 'Hello from ' })],
      }),
    ]);
  });
});

describe('what a Responses caller asks of the model', () => {
  const ask = (payload: object, model = 'agent_plain') =>
    request(createApp())
      .post('/responses')
      .send({ model, input: 'Hi', store: false, ...payload });
  const system = () => asked.map(({ messages }) => messages[0].content);
  /** What the owner of the agent allows, until the end of the test. */
  const close = (switches: object) =>
    mongoose.models.Agent.updateOne({ id: 'agent_plain' }, { $set: switches });

  afterEach(() =>
    mongoose.models.Agent.updateOne(
      { id: 'agent_plain' },
      { $unset: { allow_parameter_overrides: 1, allow_caller_instructions: 1 } },
    ),
  );

  beforeAll(() =>
    runAsSystem(() =>
      mongoose.models.Agent.create({
        id: 'agent_thinker',
        name: 'Thinker',
        author: user.id,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-5',
        model_parameters: { reasoning_effort: 'low' },
      }),
    ),
  );

  it.each([false, true])(
    'adds its instructions to those of the agent (stream: %s)',
    async (stream) => {
      await ask({ instructions: 'Answer in French.', stream }).expect(200);
      expect(system()).toEqual(['Answer briefly.\n\nAnswer in French.']);
    },
  );

  it('puts them before a system message in the input', async () => {
    const input = [
      { type: 'message', role: 'system', content: 'Use capitals.' },
      { type: 'message', role: 'user', content: 'Hi' },
    ];
    await ask({ instructions: 'Answer in French.', input }).expect(200);
    expect(system()).toEqual(['Answer briefly.\n\nAnswer in French.\n\nUse capitals.']);
  });

  it('does not keep them for the next response, as the official API does not', async () => {
    const first = await ask({ instructions: 'Answer in French.', store: true }).expect(200);
    await ask({ previous_response_id: first.body.id, store: true }).expect(200);
    expect(system()).toEqual(['Answer briefly.\n\nAnswer in French.', 'Answer briefly.']);
  });

  it('uses its reasoning effort in place of the one of the agent, and reports it', async () => {
    const { body } = await ask({ reasoning: { effort: 'high' } }, 'agent_thinker').expect(200);
    expect(sent).toEqual([expect.objectContaining({ reasoning_effort: 'high' })]);
    expect(body.reasoning).toEqual({ effort: 'high' });
  });

  it.each([
    ['asks for none', { summary: 'auto' }],
    ['asks for one that its model does not take', { effort: 'xhigh' }],
  ])('keeps and reports the effort of the agent when it %s', async (_, reasoning) => {
    const { body } = await ask({ reasoning }, 'agent_thinker').expect(200);
    expect(sent).toEqual([expect.objectContaining({ reasoning_effort: 'low' })]);
    expect(body.reasoning).toEqual({ effort: 'low' });
  });

  it('answers without an effort when the model of the agent takes none', async () => {
    const { body } = await ask({ reasoning: { effort: 'high' } }).expect(200);
    expect(sent).toEqual([expect.not.objectContaining({ reasoning_effort: expect.anything() })]);
    expect(body.reasoning).toBeNull();
  });

  it.each([
    ['none, for a runtime with a model of its own', {}, null],
    ['its own, for a runtime that calls the model through us', { hostModel: true }, 'low'],
  ])('reports the effort of an agent in a remote runtime: %s', async (_, options, effort) => {
    const remote = { url: 'ws://127.0.0.1:1/sdk', secret: 's'.repeat(32), ...options };
    const agents = { capabilities: [], sdkRuntimes: { away: { remote, roles: ['USER'] } } };
    const runtime = { id: 'away', protocolVersion: 1 };
    await mongoose.models.Agent.updateOne({ id: 'agent_thinker' }, { sdk_runtime: runtime });
    try {
      /** Nobody listens there. What the stream says first is enough. */
      const { text } = await request(createApp({ endpoints: { agents } } as unknown as AppConfig))
        .post('/responses')
        .send({ model: 'agent_thinker', input: 'Hi', store: false, stream: true });
      const [, opening] = /^data: (.*"response\.created".*)$/m.exec(text) ?? [];
      expect(JSON.parse(opening).response.reasoning).toEqual(effort && { effort });
    } finally {
      await mongoose.models.Agent.updateOne(
        { id: 'agent_thinker' },
        { $unset: { sdk_runtime: 1 } },
      );
    }
  });

  it('uses the parameters of the caller, but no higher limit, and reports what was used', async () => {
    await mongoose.models.Agent.updateOne(
      { id: 'agent_plain' },
      { $set: { model_parameters: { temperature: 0.2, max_tokens: 500 } } },
    );
    try {
      const asks = { temperature: 0.9, top_p: 0.5, max_output_tokens: 900 };
      const used = { temperature: 0.9, top_p: 0.5, max_output_tokens: 500 };
      expect((await ask(asks).expect(200)).body).toMatchObject(used);

      await close({ allow_parameter_overrides: false });
      const own = { temperature: 0.2, top_p: 1, max_output_tokens: 500 };
      expect((await ask(asks).expect(200)).body).toMatchObject(own);
      expect(sent).toEqual([
        expect.objectContaining({ temperature: 0.9, top_p: 0.5, max_tokens: 500 }),
        expect.objectContaining({ temperature: 0.2, max_tokens: 500 }),
      ]);
      expect(sent[1]).not.toHaveProperty('top_p');
    } finally {
      await mongoose.models.Agent.updateOne(
        { id: 'agent_plain' },
        { $unset: { model_parameters: 1 } },
      );
    }
  });

  describe('of an agent that takes no instructions of others', () => {
    const input = [
      { type: 'message', role: 'system', content: 'Use capitals.' },
      { type: 'message', role: 'user', content: 'Hi' },
      { type: 'message', role: 'developer', content: 'Use rhymes.' },
      { type: 'message', role: 'user', content: 'Go' },
    ];
    const roles = (messages: { role: string }[]) => messages.map(({ role }) => role);

    beforeEach(() => close({ allow_caller_instructions: false }));

    it('leaves them out, says so, and reads system messages as those of the person', async () => {
      const { body } = await ask({ instructions: 'Answer in French.', input }).expect(200);
      expect(body.instructions).toBeNull();
      const [{ messages }] = asked;
      expect(messages[0].content).toBe('Answer briefly.');
      expect(roles(messages)).not.toContain('developer');
      expect(roles(messages).lastIndexOf('system')).toBe(0);
      expect(JSON.stringify(messages.slice(1))).toMatch(/Use capitals.*Hi.*Use rhymes.*Go/);
    });

    it('does the same with a system message that an earlier response stored', async () => {
      await close({ allow_caller_instructions: true });
      const first = await ask({ input, store: true }).expect(200);
      await close({ allow_caller_instructions: false });
      await ask({ previous_response_id: first.body.id, store: true }).expect(200);
      expect(system()).toEqual(['Answer briefly.\n\nUse capitals.', 'Answer briefly.']);
      expect(roles(asked[1].messages).lastIndexOf('system')).toBe(0);
      expect(JSON.stringify(asked[1].messages)).toContain('Use capitals.');
    });

    it('does the same in Chat Completions', async () => {
      const messages = input.map(({ role, content }) => ({ role, content }));
      await request(createApp()).post('/chat').send({ model: 'agent_plain', messages }).expect(200);
      expect(system()).toEqual(['Answer briefly.']);
      expect(roles(asked[0].messages).lastIndexOf('system')).toBe(0);
      expect(JSON.stringify(asked[0].messages)).toMatch(/Use capitals.*Hi.*Use rhymes.*Go/);
    });
  });

  it('applies the parameters of a Chat Completions caller, the lower limit of two', async () => {
    const send = (model: string, asks: object) =>
      request(createApp())
        .post('/chat')
        .send({ model, messages: [{ role: 'user', content: 'Hi' }], ...asks });
    await send('agent_plain', {
      temperature: 0.9,
      max_tokens: 90,
      max_completion_tokens: 80,
    }).expect(200);
    await send('agent_thinker', { reasoning_effort: 'high' }).expect(200);
    expect(sent).toEqual([
      expect.objectContaining({ temperature: 0.9, max_tokens: 80 }),
      expect.objectContaining({ reasoning_effort: 'high' }),
    ]);
  });
});

describe('instructions that hold the time, with a stable context', () => {
  const config = {
    endpoints: { agents: { capabilities: [], promptCache: { stableContext: true } } },
  } as unknown as AppConfig;
  const days = ['2026-03-09', '2026-03-10'];
  const at = (day: string, time = '10:00:00') => Date.parse(`${day}T${time}.000Z`);

  beforeAll(() =>
    runAsSystem(async () => {
      const agent = {
        author: user.id,
        tenantId: TENANT,
        instructions: 'You keep a diary. It is {{iso_datetime}}.',
      };
      await mongoose.models.Agent.create({
        ...agent,
        id: 'agent_dated',
        name: 'Dated',
        provider: 'openAI',
        model: 'gpt-4o-mini',
      });
      await mongoose.models.Agent.create({
        ...agent,
        id: 'agent_dated_cache',
        name: 'Dated and cached',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      });
      await mongoose.models.Agent.create({
        ...agent,
        id: 'agent_local',
        name: 'Dated for the person',
        instructions: 'You keep a diary. Today is {{current_date}}.',
        provider: 'openAI',
        model: 'gpt-4o-mini',
      });
    }),
  );

  it.each([
    ['/chat', { messages: [{ role: 'user', content: 'Which day is it?' }] }],
    ['/responses', { input: 'Which day is it?' }],
  ])('tells the date in the time zone of the caller (%s)', async (path, payload) => {
    now = at(days[0], '23:30:00');
    for (const zone of [{}, { timezone: 'Asia/Tokyo' }]) {
      await request(createApp(config))
        .post(path)
        .send({ model: 'agent_local', ...payload, ...zone })
        .expect(200);
    }
    const [server, person] = asked.map(({ messages }) => JSON.stringify(messages));
    expect(server).toContain(`Today is ${days[0]}`);
    expect(person).toContain(`Today is ${days[1]}`);
  });

  it.each([
    ['/chat', (messages: object[]) => ({ messages })],
    ['/responses', (messages: object[]) => ({ input: messages, store: false })],
  ])('keeps the time behind a history that the caller sends (%s)', async (path, body) => {
    const history = [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'user', content: 'Second question' },
    ];
    for (const [time, messages] of [
      ['10:00:00', history.slice(0, 1)],
      ['10:05:00', history],
    ] as const) {
      now = at(days[0], time);
      await request(createApp(config))
        .post(path)
        .send({ model: 'agent_dated_cache', ...body([...messages]) });
    }

    const [first, second] = asked;
    expect(second.system).toEqual(first.system);
    const told = second.messages.map((message) => JSON.stringify(message));
    expect(told[0]).toContain('First question');
    expect(told.findIndex((text) => text.includes('T10:05:00.000Z'))).toBeGreaterThan(
      told.findIndex((text) => text.includes('First answer')),
    );
  });

  it.each([
    ['tells the date once the day has changed', days[1], true],
    ['tells no date on the same day', days[0], false],
  ])('%s in a stored conversation', async (_label, day, told) => {
    const ask = async (time: number, payload: object) => {
      now = time;
      const { body } = await request(createApp(config))
        .post('/responses')
        .send({ model: 'agent_dated', store: true, ...payload })
        .expect(200);
      return body.id;
    };
    const first = await ask(at(days[0]), { input: 'First question' });
    await ask(at(day, '11:00:00'), { input: 'Second question', previous_response_id: first });

    const [before, after] = asked.map(({ messages }) => messages[0].content);
    expect(before).toContain(`It is ${days[0]}T10:00:00.000Z.`);
    expect(after).toContain(`It is ${days[0]}T10:00:00.000Z.`);
    expect(before).not.toContain('Current date for this run');
    expect(after.includes(`Current date for this run: ${day}`)).toBe(told);
  });
});

describe('a skill that an earlier turn of a stored response used', () => {
  const agents = { capabilities: ['skills'] };
  const config = { endpoints: { agents } } as unknown as AppConfig;
  const body = 'Always greet twice.';
  let skillId: object;

  beforeAll(() =>
    runAsSystem(async () => {
      const skill = await mongoose.models.Skill.create({
        name: 'greeting',
        description: 'How to greet',
        body,
        author: user.id,
        authorName: 'Owner',
        tenantId: TENANT,
      });
      skillId = skill._id;
      await mongoose.models.Agent.create({
        id: 'agent_skilled',
        name: 'Skilled',
        author: user.id,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        skills_enabled: true,
      });
    }),
  );

  /** Answers a first turn, lets its stored answer use the skill, and continues from it. */
  async function continueTurn(payload: object = {}) {
    const app = createApp(config);
    const turn = { model: 'agent_skilled', store: true };
    const first = await request(app)
      .post('/responses')
      .send({ ...turn, input: 'Greet me' })
      .expect(200);
    const tool_call = {
      id: 'call_1',
      name: 'skill',
      args: JSON.stringify({ skillName: 'greeting' }),
      output: 'Skill loaded',
      type: 'tool_call',
      progress: 1,
    };
    const stored = await mongoose.models.Message.collection.updateOne(
      { messageId: first.body.id },
      { $push: { content: { $each: [{ type: 'tool_call', tool_call }], $position: 0 } } } as object,
    );
    expect(stored.modifiedCount).toBe(1);
    await request(app)
      .post('/responses')
      .send({ ...turn, input: 'And goodbye?', previous_response_id: first.body.id, ...payload })
      .expect(200);
    return asked.map((turn) => JSON.stringify(turn).split(body).length - 1);
  }

  it('gives the model its instructions again, once', async () => {
    visible = [skillId];
    expect(await continueTurn()).toEqual([0, 1]);
  });

  it('leaves them out when the caller may no longer see the skill', async () => {
    expect(await continueTurn()).toEqual([0, 0]);
  });

  it('adds them once when the new turn asks for the skill as well', async () => {
    visible = [skillId];
    expect(await continueTurn({ manualSkills: ['greeting'] })).toEqual([0, 1]);
  });
});

describe('the skills of a run whose caller has a role with or without them', () => {
  const agents = { capabilities: ['skills'] };
  const config = { endpoints: { agents } } as unknown as AppConfig;
  const texts = {
    catalog: 'How to sign a letter',
    manual: 'Sign with initials.',
    always: 'Write in plain words.',
  };
  let skillIds: object[] = [];

  beforeAll(() =>
    runAsSystem(async () => {
      const owned = { author: user.id, authorName: 'Owner', tenantId: TENANT };
      const skills = await mongoose.models.Skill.create([
        { ...owned, name: 'signing', description: texts.catalog, body: texts.manual },
        {
          ...owned,
          name: 'plain-words',
          description: 'How to write',
          body: texts.always,
          alwaysApply: true,
        },
      ]);
      skillIds = skills.map((skill: { _id: object }) => skill._id);
      await mongoose.models.Role.create(
        [true, false].map((USE) => ({
          name: USE ? 'WITH_SKILLS' : 'WITHOUT_SKILLS',
          tenantId: TENANT,
          permissions: { SKILLS: { USE } },
        })),
      );
      await mongoose.models.Agent.create({
        id: 'agent_writer',
        name: 'Writer',
        author: user.id,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        skills_enabled: true,
      });
    }),
  );

  it.each([
    ['WITH_SKILLS', { catalog: true, manual: true, always: true }],
    ['WITHOUT_SKILLS', { catalog: false, manual: false, always: false }],
  ])('reach the model as the role %s allows', async (role, expected) => {
    visible = skillIds;
    const caller = user;
    user = { ...user, role } as RemoteRequest['user'];
    try {
      await request(createApp(config))
        .post('/responses')
        .send({ model: 'agent_writer', input: 'Hi', store: false, manualSkills: ['signing'] })
        .expect(200);
    } finally {
      user = caller;
    }
    expect(asked).toHaveLength(1);
    const sent = JSON.stringify(asked[0]);
    expect({
      catalog: sent.includes(texts.catalog),
      manual: sent.includes(texts.manual),
      always: sent.includes(texts.always),
    }).toEqual(expected);
  });
});

describe('a skill of someone else that the creator of an agent picked for it', () => {
  const agents = { capabilities: ['skills'] };
  const config = { endpoints: { agents } } as unknown as AppConfig;
  const texts = {
    catalog: 'How to close a deal',
    manual: 'Close with a handshake.',
    always: 'Never promise a date.',
  };
  const every = { catalog: true, manual: true, always: true };
  const none = { catalog: false, manual: false, always: false };
  let skillIds: object[] = [];

  beforeAll(() =>
    runAsSystem(async () => {
      const shared = {
        author: new mongoose.Types.ObjectId(),
        authorName: 'Creator',
        tenantId: TENANT,
      };
      const skills = await mongoose.models.Skill.create([
        {
          ...shared,
          name: 'closing',
          description: texts.catalog,
          body: texts.manual,
          allowedTools: ['closing_tool'],
        },
        {
          ...shared,
          name: 'promises',
          description: 'What to promise',
          body: texts.always,
          alwaysApply: true,
          allowedTools: ['agent_tool', 'promises_tool'],
        },
      ]);
      skillIds = skills.map((skill: { _id: object }) => skill._id);
      await mongoose.models.Role.create(
        [true, false].map((USE) => ({
          name: USE ? 'MAY_USE' : 'MAY_NOT_USE',
          tenantId: TENANT,
          permissions: { SKILLS: { USE } },
        })),
      );
      const agent = {
        author: shared.author,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        tools: ['agent_tool'],
        skills: skillIds.map(String),
        skills_enabled: true,
      };
      const handoff = (from: string, to: string) => [{ from, to, edgeType: 'handoff' }];
      await mongoose.models.Agent.create([
        { ...agent, id: 'agent_legacy', name: 'Legacy' },
        { ...agent, id: 'agent_off', name: 'Off', skills_enabled: false },
        {
          ...agent,
          id: 'agent_picked',
          name: 'Picked',
          skills_scope: 'selected',
          edges: handoff('agent_picked', 'agent_all'),
        },
        {
          ...agent,
          id: 'agent_all',
          name: 'All',
          skills_scope: 'all',
          edges: handoff('agent_all', 'agent_picked'),
        },
      ]);
    }),
  );

  afterEach(() =>
    runAsSystem(() =>
      mongoose.models.User.updateOne({ _id: user.id }, { $unset: { skillStates: 1 } }),
    ),
  );

  async function run(
    agent: string,
    {
      role = 'MAY_USE',
      state,
      pick = true,
    }: { role?: string; state?: boolean; pick?: boolean } = {},
  ) {
    if (state !== undefined) {
      const skillStates = Object.fromEntries(skillIds.map((id) => [String(id), state]));
      await runAsSystem(() =>
        mongoose.models.User.updateOne({ _id: user.id }, { $set: { skillStates } }),
      );
    }
    const caller = user;
    user = { ...user, role } as RemoteRequest['user'];
    try {
      await request(createApp(config))
        .post('/responses')
        .send({
          model: agent,
          input: 'Hi',
          store: false,
          ...(pick && { manualSkills: ['closing'] }),
        })
        .expect(200);
    } finally {
      user = caller;
    }
    return asked.map((turn) => {
      const sent = JSON.stringify(turn);
      return {
        catalog: sent.includes(texts.catalog),
        manual: sent.includes(texts.manual),
        always: sent.includes(texts.always),
      };
    });
  }

  it.each([
    ['runs in an agent that selected it', 'agent_picked', {}, every],
    ['runs in an older agent that lists it', 'agent_legacy', {}, every],
    ['stays out once the caller turned it off', 'agent_picked', { state: false }, none],
    ['stays out for a role without skills', 'agent_picked', { role: 'MAY_NOT_USE' }, none],
    ['stays out of an agent set to Off that kept its list', 'agent_off', {}, none],
    ['stays out of an agent set to All that kept its list', 'agent_all', {}, none],
    ['runs in an agent set to All once turned on', 'agent_all', { state: true }, every],
  ])('%s', async (_name, agent, caller, expected) => {
    visible = skillIds;
    expect(await run(agent, caller)).toEqual([expected]);
  });

  it.each([
    ['none while they are on only through the agent', { pick: false }, []],
    ['those of a skill the caller picked', {}, ['closing_tool']],
    ['those of a skill the caller turned on', { pick: false, state: true }, ['promises_tool']],
  ])('brings its own tools: %s', async (_name, caller, own) => {
    visible = skillIds;
    anyTool = true;
    const [turn] = await run('agent_picked', caller);
    expect(turn).toMatchObject({ catalog: true, always: true });
    expect(offered[0].filter((name) => name.endsWith('_tool')).sort()).toEqual(
      ['agent_tool', ...own].sort(),
    );
  });

  it('stays out for a caller who has no access to it', async () => {
    expect(await run('agent_picked')).toEqual([none]);
  });

  it.each([
    ['agent_picked', [true, false]],
    ['agent_all', [false, true]],
  ])('is on only for the agent that selected it when %s hands over', async (first, expected) => {
    visible = skillIds;
    command = true;
    const turns = await run(first);
    /** A handoff passes the conversation on, so only the catalog tells what each agent may use. */
    expect(turns.map(({ catalog }) => catalog)).toEqual(expected);
  });
});

describe('what the model of an API run is told about the person', () => {
  const config = { ...appConfig, memory: { personalize: true } } as unknown as AppConfig;

  beforeAll(() =>
    runAsSystem(async () => {
      await mongoose.models.Role.create(
        [true, false].map((USE) => ({
          name: USE ? 'WITH_MEMORIES' : 'WITHOUT_MEMORIES',
          tenantId: TENANT,
          permissions: { MEMORIES: { USE } },
        })),
      );
      await mongoose.models.MemoryEntry.create({
        userId: user.id,
        tenantId: TENANT,
        key: 'colour',
        value: 'They like green paint',
      });
    }),
  );

  const choose = (memory_access: string | null = null, tools: string[] = []) =>
    runAsSystem(async () => {
      await mongoose.models.Agent.updateOne({ id: 'agent_plain' }, { memory_access, tools });
    });
  afterAll(() => choose());

  const told = async (path: string, body: object = {}, caller: object = {}) => {
    const before = user;
    user = { ...user, role: 'WITH_MEMORIES', ...caller } as RemoteRequest['user'];
    const input =
      path === '/chat' ? { messages: [{ role: 'user', content: 'Hi' }] } : { input: 'Hi' };
    try {
      await request(createApp(config))
        .post(path)
        .send({ model: 'agent_plain', store: false, ...input, ...body })
        .expect(200);
    } finally {
      user = before;
    }
    expect(asked).toHaveLength(1);
    return JSON.stringify([asked, sent]);
  };

  describe.each(['/chat', '/responses'])('on %s', (path) => {
    it('is what the owner of the agent chose, and nothing before that', async () => {
      await choose();
      expect(await told(path)).not.toContain('green paint');
      asked = [];
      await choose('read');
      expect(await told(path)).toContain('green paint');
      asked = [];
      await choose('none', ['memory']);
      const text = await told(path);
      expect(text).not.toContain('green paint');
      expect(text).not.toContain('set_memory');
    });

    it('is also what an agent that can change memories needs for that', async () => {
      await choose(undefined, ['memory']);
      expect(await told(path)).toContain('colour');
    });

    it.each([
      ['the person turned memories off', {}, { personalization: { memories: false } }],
      ['their role may not use them', {}, { role: 'WITHOUT_MEMORIES' }],
      ['the caller keeps them out', { memory: 'none' }, {}],
    ])('is nothing when %s', async (_why, body, caller) => {
      await choose('read');
      expect(await told(path, body, caller)).not.toContain('green paint');
    });
  });
});

describe('the bundled files of the skills a run loads itself', () => {
  const agents = { capabilities: ['skills', 'execute_code', 'subagents'] };
  const config = { endpoints: { agents } } as unknown as AppConfig;
  let skillIds: object[] = [];

  beforeAll(() =>
    runAsSystem(async () => {
      const owned = { author: user.id, authorName: 'Owner', tenantId: TENANT };
      const skills = await mongoose.models.Skill.create(
        ['sign-letter', 'house-style'].map((name) => ({
          ...owned,
          name,
          description: `Use ${name}`,
          body: 'Run scripts/run.py',
          alwaysApply: name === 'house-style',
          fileCount: 1,
        })),
      );
      skillIds = skills.map((skill: { _id: object }) => skill._id);
      await mongoose.models.SkillFile.create(
        skills.map((skill: { _id: object }) => ({
          ...owned,
          skillId: skill._id,
          relativePath: 'scripts/run.py',
          file_id: `file-${skill._id}`,
          filename: 'run.py',
          filepath: `/storage/${skill._id}/run.py`,
          source: 'local',
          mimeType: 'text/x-python',
          bytes: 5,
        })),
      );
      await mongoose.models.Role.create({
        name: 'CODER',
        tenantId: TENANT,
        permissions: { SKILLS: { USE: true }, RUN_CODE: { USE: true } },
      });
      await mongoose.models.Agent.create({
        id: 'agent_coder',
        name: 'Coder',
        author: user.id,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        tools: ['execute_code'],
        skills_enabled: true,
      });
      await mongoose.models.Agent.create({
        id: 'agent_lead',
        name: 'Lead',
        author: user.id,
        tenantId: TENANT,
        provider: 'openAI',
        model: 'gpt-4o-mini',
        subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_coder'] },
      });
    }),
  );

  it.each([
    ['/chat', { messages: [{ role: 'user', content: 'Run it' }] }],
    ['/responses', { input: 'Run it', store: false }],
  ])('are there for the first command on %s', async (path, input) => {
    visible = skillIds;
    command = true;
    const caller = user;
    user = { ...user, role: 'CODER' } as RemoteRequest['user'];
    try {
      await request(createApp(config))
        .post(path)
        .send({ model: 'agent_coder', manualSkills: ['sign-letter'], ...input })
        .expect(200);
    } finally {
      user = caller;
    }

    expect(commandFiles).toHaveLength(1);
    expect(commandFiles[0]).toEqual(
      expect.arrayContaining([
        'skills/sign-letter/scripts/run.py',
        'skills/house-style/scripts/run.py',
      ]),
    );
  });

  it.each([
    ['/chat', { messages: [{ role: 'user', content: 'Run it' }] }],
    ['/responses', { input: 'Run it', store: false }],
  ])('are there for the first command of a subagent on %s', async (path, input) => {
    visible = skillIds;
    command = true;
    const caller = user;
    user = { ...user, role: 'CODER' } as RemoteRequest['user'];
    try {
      await request(createApp(config))
        .post(path)
        .send({ model: 'agent_lead', ...input })
        .expect(200);
    } finally {
      user = caller;
    }

    expect(commandFiles).toEqual([['skills/house-style/scripts/run.py']]);
  });

  it.each([false, true])(
    'and a stored response keeps what its subagent did (stream: %s)',
    async (stream) => {
      visible = skillIds;
      command = true;
      const caller = user;
      user = { ...user, role: 'CODER' } as RemoteRequest['user'];
      try {
        await request(createApp(config))
          .post('/responses')
          .send({ model: 'agent_lead', input: 'Run it', store: true, stream })
          .expect(200);
        await settled;
      } finally {
        user = caller;
      }
      const [reply] = await runAsSystem(() =>
        mongoose.models.Message.find({ isCreatedByUser: false }).sort({ _id: -1 }).limit(1).lean(),
      );
      expect(reply.content[1].tool_call).toMatchObject({
        name: 'subagent',
        subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_coder' },
        subagent_content: expect.arrayContaining([
          expect.objectContaining({ type: 'tool_call' }),
          expect.objectContaining({ type: 'text' }),
        ]),
      });
    },
  );
});

describe('a call that needs an approval', () => {
  const settings = (toolApproval: object) =>
    ({
      endpoints: { agents: { capabilities: ['execute_code', 'subagents'], toolApproval } },
    }) as unknown as AppConfig;
  const asks = settings({ enabled: true, mode: 'bypass', ask: ['bash_tool'] });

  /** The answer, or the last event of a stream that has more to say than that it is over. */
  async function send(path: string, config: AppConfig, payload: object) {
    command = true;
    const input =
      path === '/chat' ? { messages: [{ role: 'user', content: 'Run it' }] } : { input: 'Run it' };
    const caller = user;
    user = { ...user, role: 'CODER' } as RemoteRequest['user'];
    try {
      const { body, text } = await request(createApp(config))
        .post(path)
        .send({ model: 'agent_coder', store: false, ...input, ...payload })
        .expect(200);
      if (!('stream' in payload) || !payload.stream) return body;
      const events = text.split('\n').filter((line) => line.startsWith('data: {'));
      const last = JSON.parse(events[events.length - 1].slice('data: '.length));
      return last.response ?? last;
    } finally {
      user = caller;
    }
  }

  describe.each([
    ['/chat', false],
    ['/chat', true],
    ['/responses', false],
    ['/responses', true],
  ])('on %s (stream: %s)', (path, stream) => {
    it('is refused and listed, and the run goes on', async () => {
      const answer = await send(path, asks, { stream });
      expect(commandFiles).toEqual([]);
      expect(answer.refused_calls).toEqual([
        { call_id: 'call_bash_1', name: 'bash_tool', reason: 'approval_required' },
      ]);
      expect(asked).toHaveLength(2);
      expect(JSON.stringify(asked[1].messages)).toContain('bash_tool needs approval');
    });

    it('is refused and listed when a subagent makes it', async () => {
      const answer = await send(path, asks, { stream, model: 'agent_lead' });
      expect(commandFiles).toEqual([]);
      expect(answer.refused_calls).toEqual([
        { call_id: 'call_bash_2', name: 'bash_tool', reason: 'approval_required' },
      ]);
    });

    it('is listed as denied where a rule forbids it', async () => {
      const denies = settings({ enabled: true, mode: 'bypass', deny: ['bash_tool'] });
      const answer = await send(path, denies, { stream });
      expect(commandFiles).toEqual([]);
      expect(answer.refused_calls).toMatchObject([{ name: 'bash_tool', reason: 'denied' }]);
    });

    it('leaves nothing to list where the call is allowed', async () => {
      const answer = await send(path, settings({ enabled: true, mode: 'bypass' }), { stream });
      expect(commandFiles).toHaveLength(1);
      expect(answer).not.toHaveProperty('refused_calls');
    });
  });
});

describe('a run that ends early', () => {
  /** An agent with a command it may repeat until its steps are used up. */
  const config = {
    endpoints: { agents: { capabilities: ['execute_code'], recursionLimit: 5 } },
    transactions: { enabled: true },
  } as unknown as AppConfig;
  const read = async (path: string, payload: object, status = 200) => {
    const caller = user;
    user = { ...user, role: 'CODER' } as RemoteRequest['user'];
    try {
      return await request(createApp(config)).post(path).send(payload).expect(status);
    } finally {
      user = caller;
    }
  };
  const frames = (text: string) =>
    text
      .split('\n')
      .filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)));
  const respond = async (payload: object) => {
    const { body, text } = await read('/responses', { input: 'Run it', ...payload });
    await settled;
    if (!('stream' in payload) || !payload.stream) return { body, types: [], items: [] };
    const events = frames(text);
    return {
      body: events[events.length - 1].response,
      types: events.map(({ type }) => type),
      /** The items a caller was told of, each with what it heard about it last. */
      items: events
        .filter(({ type }) => type === 'response.output_item.added')
        .map(({ item }) => events.filter((event) => event.item?.id === item.id).pop()),
    };
  };
  const complete = async (payload: object) => {
    const { body, text } = await read('/chat', {
      messages: [{ role: 'user', content: 'Run it' }],
      ...payload,
    });
    if (!('stream' in payload) || !payload.stream) return body.choices[0].finish_reason;
    return frames(text)
      .flatMap(({ choices }) => choices.map((choice: { finish_reason: string }) => choice))
      .map(({ finish_reason }) => finish_reason)
      .filter(Boolean);
  };

  describe.each([
    ['length', 'max_output_tokens', 'length'],
    ['content_filter', 'content_filter', 'content_filter'],
  ])('because of the model (%s)', (reason, incomplete, expected) => {
    beforeEach(() => {
      finish = reason;
    });

    it('says so on /chat', async () => {
      const model = 'agent_plain';
      expect(await complete({ model })).toBe(expected);
      expect(await complete({ model, stream: true })).toEqual([expected]);
    });

    it.each([false, true])('says so on /responses (stream: %s)', async (stream) => {
      const { body, types } = await respond({ model: 'agent_plain', store: true, stream });
      expect(body).toMatchObject({
        status: 'incomplete',
        completed_at: null,
        incomplete_details: { reason: incomplete },
        usage: { input_tokens: 11, output_tokens: 4 },
        output: [{ type: 'message', status: 'incomplete' }],
      });
      if (stream) {
        expect(types[types.length - 1]).toBe('response.incomplete');
        expect(types).not.toContain('response.completed');
      }
      const reply = await methods().getMessage({ user: user.id, messageId: runId });
      expect(reply).toMatchObject({ finish_reason: expected, text: 'Hello from the model.' });
      expect(reply?.unfinished).toBe(false);
    });

    it('still says so when the stored response is read', async () => {
      const { body } = await respond({ model: 'agent_plain', store: true });
      const { getConvo, getMessage, getMessages } = methods();
      const app = express();
      app.use((req, _res, next) => {
        Object.assign(req, { user });
        next();
      });
      const deps = { getConvo, getMessage, getMessages, logger };
      app.get('/responses/:id', createStoredForegroundResponseReader(deps));
      const read = await request(app).get(`/responses/${body.id}`).expect(200);
      expect(read.body).toMatchObject({
        status: 'incomplete',
        completed_at: null,
        incomplete_details: { reason: incomplete },
      });
      expect(read.body.output).toEqual(body.output);
    });
  });

  describe('because its agent used up its steps', () => {
    beforeEach(() => {
      command = true;
      loops = true;
    });
    const charges = () =>
      mongoose.models.Transaction.find({ user: user.id, messageId: runId }).lean<
        { tokenType: string }[]
      >();

    it('says so on /chat', async () => {
      const model = 'agent_coder';
      expect(await complete({ model })).toBe('length');
      expect(await complete({ model, stream: true })).toEqual(['length']);
    });

    it.each([false, true])(
      'keeps its work, and is charged once, on /responses (stream: %s)',
      async (stream) => {
        const { body, items } = await respond({ model: 'agent_coder', store: true, stream });
        for (const { type, item } of items) {
          expect(type).toBe('response.output_item.done');
          const kept = body.output.some(({ id }: { id: string }) => id === item.id);
          expect(item.status).toBe(kept ? 'completed' : 'incomplete');
        }
        expect(items.length > body.output.length).toBe(stream);
        expect(body).toMatchObject({
          status: 'incomplete',
          incomplete_details: { reason: 'max_tool_calls' },
          error: null,
        });
        const calls = body.output.filter(({ type }: { type: string }) => type === 'function_call');
        const results = body.output.filter(
          ({ type }: { type: string }) => type === 'function_call_output',
        );
        expect(calls.length).toBeGreaterThan(0);
        expect(results.map(({ call_id }: { call_id: string }) => call_id)).toEqual(
          calls.map(({ call_id }: { call_id: string }) => call_id),
        );

        const reply = await methods().getMessage({ user: user.id, messageId: runId });
        expect(reply).toMatchObject({ unfinished: true, finish_reason: 'tool_call_limit' });
        expect(reply?.content).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'tool_call' })]),
        );
        const spent = await charges();
        expect(spent.map(({ tokenType }) => tokenType).sort()).toEqual(['completion', 'prompt']);

        loops = false;
        const next = await respond({ model: 'agent_coder', previous_response_id: runId });
        expect(next.body.status).toBe('completed');
      },
    );
  });
});

describe('the files that a stored Responses run made', () => {
  const ask = async (previous?: string, payload: object = {}) => {
    await request(createApp())
      .post('/responses')
      .send({
        model: 'agent_plain',
        input: 'Hi',
        store: true,
        previous_response_id: previous,
        ...payload,
      })
      .expect(200);
    const reply = await methods().getMessage({ user: user.id, messageId: runId });
    return { id: runId, conversationId: reply!.conversationId };
  };
  const list = async (
    { id, conversationId }: { id: string; conversationId: string },
    userId = user.id,
  ) => {
    const files = await methods().readResponseArtifacts(
      { userId, tenantId: TENANT, conversationId, runId: id },
      { kind: 'list', limit: 10 },
    );
    return files?.map(({ file_id }) => file_id);
  };

  it.each([false, true])('are in its catalog, and in no other one (stream: %s)', async (stream) => {
    const before = await ask();
    saveFiles = () => [
      saveFile(before.conversationId, { file_id: `chart-${stream}` }),
      saveFile(before.conversationId, { file_id: `counts-${stream}` }),
    ];
    const made = await ask(before.id, { stream });
    saveFiles = () => [];
    const after = await ask(made.id);

    expect(made.conversationId).toBe(before.conversationId);
    expect((await list(made))?.sort()).toEqual([`chart-${stream}`, `counts-${stream}`]);
    expect(await list(before)).toEqual([]);
    expect(await list(after)).toEqual([]);
    expect(await list(made, String(new mongoose.Types.ObjectId()))).toBeUndefined();
  });
});

describe('the title of a conversation that a Responses run starts', () => {
  const NAMED = 'A Friendly Greeting';
  const titled = (settings: object = {}, timeouts?: object) =>
    ({
      endpoints: {
        agents: { capabilities: [] },
        openAI: { titleModel: TITLE_MODEL, ...settings },
      },
      timeouts,
    }) as unknown as AppConfig;
  const charges = () =>
    mongoose.models.Transaction.find({ context: 'title', user: user.id }).lean<
      { rawAmount: number; conversationId: string }[]
    >();
  const service = () => {
    const markers = new Map();
    return createTitleService({
      ...methods(),
      markers: {
        get: async (key) => markers.get(key),
        set: async (key, marker) => markers.set(key, marker) != null,
        delete: async (key) => markers.delete(key),
      },
      cache: { set: async () => undefined },
      logger,
    });
  };
  let host: ReturnType<typeof service>;
  /** The title attempts of a test, each settled once its title is saved. */
  let attempts: Promise<void>[] = [];
  /** What the conversation was called when its title was asked for. */
  let shown: unknown[] = [];

  beforeEach(async () => {
    await mongoose.models.Transaction.deleteMany({});
    host = service();
    attempts = [];
    shown = [];
    titles = {
      tasks: {
        admit: (owner) => {
          let done = () => {};
          attempts.push(new Promise((resolve) => (done = resolve)));
          return (async () => {
            const chat = await methods().getConvo(owner.userId, owner.conversationId);
            shown.push(chat?.title);
            const attempt = await host.tasks.admit(owner);
            return { ...attempt, run: (input) => attempt.run(input).finally(done) };
          })();
        },
      },
    };
  });

  afterEach(() => {
    titles = undefined;
    host.destroy();
  });

  /** Answers one turn, waits for the title it may start, and reads the chat it is stored in. */
  async function ask(config: AppConfig, payload: object = {}) {
    const { body } = await request(createApp(config))
      .post('/responses')
      .send({ model: 'agent_plain', input: 'Hi there', store: true, ...payload })
      .expect(200);
    await settled;
    await Promise.all(attempts);
    const id = runId;
    const reply = await methods().getMessage({ user: user.id, messageId: id });
    const chat = reply && (await methods().getConvo(user.id, reply.conversationId));
    return { id, body, chat, title: chat?.title };
  }

  it.each([false, true])('is generated once, and charged once (stream: %s)', async (stream) => {
    const first = await ask(titled(), { stream });
    expect(shown).toEqual(['New Chat']);
    expect(first.title).toBe(NAMED);
    expect(first.body).not.toHaveProperty('title');
    const paid = await charges();
    expect(paid.map(({ rawAmount }) => rawAmount).sort()).toEqual([-3, -7]);
    expect(paid.every((row) => row.conversationId === first.chat?.conversationId)).toBe(true);

    const next = await ask(titled(), { stream, input: 'More', previous_response_id: first.id });
    expect(next.chat?.conversationId).toBe(first.chat?.conversationId);
    expect(next.title).toBe(NAMED);
    expect(await charges()).toHaveLength(2);
  });

  it.each([
    ['on', titled()],
    ['off', titled({ titleConvo: false })],
  ])('stays as its user set it when the chat goes on (titles %s)', async (_, config) => {
    const first = await ask(config);
    const conversationId = first.chat!.conversationId!;
    await methods().saveConvo(
      { userId: user.id },
      { conversationId, title: 'My own name' },
      { titleSource: 'manual', appendMessageIds: [] },
    );
    const next = await ask(config, { previous_response_id: first.id });
    expect(next.chat?.conversationId).toBe(conversationId);
    expect(next.title).toBe('My own name');
  });

  it('is the name of the agent when titles are off', async () => {
    expect((await ask(titled({ titleConvo: false }))).title).toBe('Plain');
    expect(shown).toEqual([]);
    expect(await charges()).toEqual([]);
  });

  it.each(['refuse', 'hang'] as const)(
    'is the name of the agent when the title model fails (%s)',
    async (kind) => {
      naming = kind;
      const answer = await ask(titled({}, { titleMs: 300 }));
      expect(answer.body.status).toBe('completed');
      expect(shown).toEqual(['New Chat']);
      expect(answer.title).toBe('Plain');
    },
  );

  it('is not generated for a response that is not stored', async () => {
    const before = await mongoose.models.Conversation.countDocuments({});
    const { chat, body } = await ask(titled(), { store: false });
    expect(body.status).toBe('completed');
    expect(chat).toBeNull();
    expect(await mongoose.models.Conversation.countDocuments({})).toBe(before);
    expect(asked).toHaveLength(1);
  });
});

describe('a stored conversation that has outgrown the window', () => {
  const text = (content: unknown) =>
    Array.isArray(content) ? content.map((part) => part.text).join('') : content;
  const long = (word: string) => `${word}? ${'More words. '.repeat(250)}`;

  beforeAll(() =>
    runAsSystem(async () => {
      await mongoose.models.Agent.create({
        id: 'agent_small',
        name: 'Small window',
        author: user.id,
        tenantId: TENANT,
        instructions: 'Answer briefly.',
        provider: 'openAI',
        model: 'gpt-4o-mini',
        model_parameters: { maxContextTokens: 1500 },
      });
    }),
  );

  /** A conversation over the route. Each question gives back what every model call of it was sent. */
  function converse(stream: boolean) {
    let previous: string | undefined;
    const ask = async (input: string) => {
      const before = asked.length;
      const answer = await request(createApp())
        .post('/responses')
        .send({
          model: 'agent_small',
          store: true,
          stream,
          input,
          previous_response_id: previous,
        })
        .expect(200);
      previous = stream ? /"id":"(resp_[^"]+)"/.exec(answer.text)?.[1] : answer.body.id;
      await settled;
      return asked
        .slice(before)
        .map(({ messages }) => messages.map(({ content }) => text(content)));
    };
    return { ask, reply: () => mongoose.models.Message.findOne({ messageId: previous }) };
  }

  it.each([false, true])(
    'is summarized once, and the next turn goes on from there (stream: %s)',
    async (stream) => {
      const { ask } = converse(stream);
      await ask(long('One'));
      expect(await ask(long('Two'))).toHaveLength(2);
      const third = await ask('And now?');
      expect(third).toEqual([
        [
          'Answer briefly.\n\n## Conversation Summary\n\nHello from the model.',
          long('Two'),
          'Hello from the model.',
          'And now?',
        ],
      ]);
    },
  );

  it.each([false, true])(
    'counts a turn as the one before it had learned to, and hands that on (stream: %s)',
    async (stream) => {
      const { ask, reply } = converse(stream);
      const learn = async (encoding: string) => {
        const contextMeta = { calibrationRatio: 4, encoding };
        await mongoose.models.Message.updateOne(
          { messageId: (await reply())?.messageId },
          { contextMeta },
        );
        return contextMeta;
      };
      await ask(long('One'));
      expect(await ask('Short.')).toHaveLength(1);
      await learn('claude');
      expect(await ask('Measured for another model.')).toHaveLength(1);
      const learned = await learn('o200k_base');
      /** What fitted before now needs a summary first. */
      expect(await ask('Four times as many tokens.')).toHaveLength(2);
      expect((await reply())?.contextMeta).toMatchObject(learned);
    },
  );
});

describe('continuing a conversation by conversation id around stopped turns', () => {
  const root = String(Constants.NO_PARENT);
  const contentText = (value: unknown): string => {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return '';
    return value
      .map((part: { text?: string }) => (typeof part?.text === 'string' ? part.text : ''))
      .join('');
  };

  async function seedAndContinue(
    rows: Array<Record<string, unknown>>,
    expectedParent: string,
    expectedTexts: string[],
    forbiddenTexts: string[] = [],
  ) {
    const conversationId = randomUUID();
    await runAsSystem(async () => {
      await mongoose.models.Conversation.create({
        conversationId,
        user: user.id,
        tenantId: TENANT,
        endpoint: 'agents',
        agent_id: 'agent_plain',
        model: 'gpt-4o-mini',
      });
      await mongoose.models.Message.insertMany(
        rows.map((row, index) => ({
          conversationId,
          user: user.id,
          tenantId: TENANT,
          endpoint: 'agents',
          model: 'agent_plain',
          sender: row.isCreatedByUser ? 'User' : 'Agent',
          createdAt: new Date(Date.UTC(2026, 0, 5, 0, index)),
          ...row,
        })),
      );
    });

    const before = asked.length;
    const res = await request(createApp())
      .post('/responses')
      .send({
        model: 'agent_plain',
        previous_response_id: conversationId,
        input: 'follow-up',
        store: true,
      })
      .expect(200);
    await settled;

    const sentTexts = asked[before].messages.map((m) => contentText(m.content));
    for (const expected of expectedTexts) {
      expect(sentTexts.some((entry) => entry.includes(expected))).toBe(true);
    }
    for (const forbidden of forbiddenTexts) {
      expect(sentTexts.some((entry) => entry.includes(forbidden))).toBe(false);
    }

    const stored = await runAsSystem(() =>
      mongoose.models.Message.find({ conversationId }).sort({ createdAt: 1 }).lean(),
    );
    const followUp = stored.find((row) => row.isCreatedByUser && row.text === 'follow-up');
    const reply = stored.find((row) => row.messageId === res.body.id);
    expect(followUp?.parentMessageId).toBe(expectedParent);
    expect(reply?.parentMessageId).toBe(followUp?.messageId);
    return followUp?.parentMessageId;
  }

  it('hangs follow-ups under the real branch tip across stopped and unstopped conversation-id cases', async () => {
    expect(
      await seedAndContinue(
        [
          { messageId: 'u0', parentMessageId: root, isCreatedByUser: true, text: 'hello' },
          { messageId: 'a0', parentMessageId: 'u0', isCreatedByUser: false, text: 'hi there' },
          { messageId: 'u1', parentMessageId: 'a0', isCreatedByUser: true, text: 'stopped last q' },
          {
            messageId: 'a1',
            parentMessageId: 'u1',
            isCreatedByUser: false,
            text: 'Unavailable',
            providerBlock: 'input',
          },
        ],
        'a1',
        ['hello', 'hi there', 'follow-up'],
        ['stopped last q', 'Unavailable'],
      ),
    ).toBe('a1');

    await seedAndContinue(
      [
        { messageId: 'u0', parentMessageId: root, isCreatedByUser: true, text: 'hello' },
        { messageId: 'a0', parentMessageId: 'u0', isCreatedByUser: false, text: 'hi there' },
        { messageId: 'u1', parentMessageId: 'a0', isCreatedByUser: true, text: 'kept output q' },
        {
          messageId: 'a1',
          parentMessageId: 'u1',
          isCreatedByUser: false,
          text: 'Unavailable',
          providerBlock: 'output',
        },
      ],
      'a1',
      ['hello', 'hi there', 'kept output q', 'follow-up'],
      ['Unavailable'],
    );

    await seedAndContinue(
      [
        { messageId: 'u0', parentMessageId: root, isCreatedByUser: true, text: 'first stopped q' },
        {
          messageId: 'a0',
          parentMessageId: 'u0',
          isCreatedByUser: false,
          text: 'Unavailable',
          providerBlock: 'input',
        },
      ],
      'a0',
      ['follow-up'],
      ['first stopped q', 'Unavailable'],
    );

    await seedAndContinue(
      [
        { messageId: 'u0', parentMessageId: root, isCreatedByUser: true, text: 'middle stopped q' },
        {
          messageId: 'a0',
          parentMessageId: 'u0',
          isCreatedByUser: false,
          text: 'Unavailable',
          providerBlock: 'input',
        },
        { messageId: 'u1', parentMessageId: 'a0', isCreatedByUser: true, text: 'later q' },
        { messageId: 'a1', parentMessageId: 'u1', isCreatedByUser: false, text: 'later a' },
      ],
      'a1',
      ['later q', 'later a', 'follow-up'],
      ['middle stopped q', 'Unavailable'],
    );

    const summaryPart = {
      type: ContentTypes.SUMMARY,
      content: [{ type: ContentTypes.TEXT, text: 'SAVED SUMMARY' }],
      boundary: { messageId: 'm1', contentIndex: 0 },
      tokenCount: 4,
    };
    const call = {
      id: 'call-sum',
      name: 'lookup',
      args: '{}',
      type: ContentTypes.TOOL_CALL,
      clientToolCall: true,
    };
    await seedAndContinue(
      [
        { messageId: 'm0', parentMessageId: root, isCreatedByUser: true, text: 'old 0' },
        { messageId: 'm1', parentMessageId: 'm0', isCreatedByUser: false, text: 'old 1' },
        {
          messageId: 'u1',
          parentMessageId: 'm1',
          isCreatedByUser: true,
          isUserSubmitted: true,
          text: 'look up',
          metadata: { responseInputRole: 'user' },
        },
        {
          messageId: 'r1',
          parentMessageId: 'u1',
          isCreatedByUser: false,
          text: '',
          content: [
            summaryPart,
            { type: ContentTypes.TEXT, text: 'Looking' },
            { type: ContentTypes.TOOL_CALL, tool_call: call },
          ],
        },
        {
          messageId: 't1',
          parentMessageId: 'r1',
          isCreatedByUser: false,
          isUserSubmitted: true,
          text: '',
          metadata: {
            responseInputRole: 'assistant',
            responseClientToolOrigin: { responseId: 'r1', callIds: ['call-sum'] },
          },
          content: [
            {
              type: ContentTypes.TOOL_CALL,
              tool_call: { ...call, clientToolCall: undefined, output: 'tool out' },
            },
          ],
        },
        {
          messageId: 'r2',
          parentMessageId: 't1',
          isCreatedByUser: false,
          text: 'Unavailable',
          providerBlock: 'input',
        },
      ],
      'r2',
      ['SAVED SUMMARY', 'follow-up'],
      ['old 0', 'Looking', 'Unavailable'],
    );

    await seedAndContinue(
      [
        { messageId: 'm0', parentMessageId: root, isCreatedByUser: true, text: 'old 0' },
        { messageId: 'm1', parentMessageId: 'm0', isCreatedByUser: false, text: 'old 1' },
        {
          messageId: 's1',
          parentMessageId: 'm1',
          isCreatedByUser: false,
          text: '',
          content: [summaryPart],
        },
      ],
      's1',
      ['SAVED SUMMARY', 'follow-up'],
      ['old 0'],
    );

    await seedAndContinue(
      [
        { messageId: 'u0', parentMessageId: root, isCreatedByUser: true, text: 'plain q' },
        { messageId: 'a0', parentMessageId: 'u0', isCreatedByUser: false, text: 'plain a' },
      ],
      'a0',
      ['plain q', 'plain a', 'follow-up'],
    );

    await seedAndContinue(
      [
        {
          messageId: 'c0',
          parentMessageId: root,
          isCreatedByUser: true,
          isUserSubmitted: true,
          sender: 'user',
          text: 'My name is Ada',
          content: [{ type: ContentTypes.TEXT, text: 'My name is Ada' }],
        },
        {
          messageId: 'c1',
          parentMessageId: 'c0',
          isCreatedByUser: false,
          isUserSubmitted: true,
          sender: 'assistant',
          text: 'Hello Ada',
          content: [{ type: ContentTypes.TEXT, text: 'Hello Ada' }],
        },
        {
          messageId: 'c2',
          parentMessageId: 'c1',
          isCreatedByUser: true,
          isUserSubmitted: true,
          sender: 'user',
          text: 'stopped chat q',
          content: [{ type: ContentTypes.TEXT, text: 'stopped chat q' }],
        },
        {
          messageId: 'chatcmpl-1',
          parentMessageId: 'c2',
          isCreatedByUser: false,
          isUserSubmitted: false,
          sender: 'Assistant',
          text: 'Unavailable',
          providerBlock: 'input',
        },
      ],
      'chatcmpl-1',
      ['My name is Ada', 'Hello Ada', 'follow-up'],
      ['stopped chat q', 'Unavailable'],
    );
  });
});
