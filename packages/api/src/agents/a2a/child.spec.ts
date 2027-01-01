import mongoose from 'mongoose';
import { TaskState } from '@a2a-js/sdk';
import { Run } from '@librechat/agents';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import { A2AQuestions, agentsEndpointSchema, EModelEndpoint } from 'librechat-data-provider';
import type { UsageMetadata } from '@librechat/agents/langchain/messages';
import type { AppConfig, IUser } from '@librechat/data-schemas';
import type { BaseMessage } from '@langchain/core/messages';
import type { TFile } from 'librechat-data-provider';
import type { A2AServer, Script } from './server.helper';
import type { A2AFileHost } from './files';
import { createSubagentUsageSink, getModelEndUsage } from '../usage';
import { mark, startA2AServer, text } from './server.helper';
import { createAgentUsage } from '~/insights/runs';
import { resolveA2AChild } from './child';
import { A2A_FILES_TOOL } from './files';
import { createRun } from '../run';

type RunInput = Parameters<typeof createRun>[0];
type Child = NonNullable<RunInput['agents'][number]['lazySubagentConfigs']>[number];

let mongo: MongoMemoryServer;
const servers: A2AServer[] = [];
const createSdkRun = Run.create.bind(Run);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(...args: Parameters<typeof startA2AServer>): Promise<A2AServer> {
  const server = await startA2AServer(...args);
  servers.push(server);
  return server;
}

/** Stands for the model of an agent of ours, whose provider the tests do not call. */
class Scripted extends FakeListChatModel {
  constructor(private readonly reply: (messages: BaseMessage[]) => AIMessageChunk) {
    super({ responses: [''] });
  }

  override bindTools(): this {
    return this;
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
  ): AsyncGenerator<ChatGenerationChunk> {
    const message = this.reply(messages);
    yield new ChatGenerationChunk({ text: message.text, message });
  }
}

interface Remote {
  server: A2AServer;
  options?: object;
}

interface Harness {
  remotes: Record<string, Remote>;
  conversationId?: string;
  /** Tasks that the parent hands out, by the id of the agent. One for each remote by default. */
  calls?: Array<[id: string, task: string]>;
  /** Adds a subagent of ours, which reports the tokens it uses. */
  local?: boolean;
}

const tokens = (input: number, output: number): UsageMetadata => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
});

const configure = ({ remotes }: Harness): AppConfig => {
  const sdkRuntimes = Object.fromEntries(
    Object.entries(remotes).map(([id, { server, options }]) => [
      id,
      {
        roles: ['USER'],
        a2a: { card: server.card, allowedAddresses: [server.address], ...options },
      },
    ]),
  );
  const agents = agentsEndpointSchema.parse({ sdkRuntimes });
  return { endpoints: { agents } } as Partial<AppConfig> as AppConfig;
};

async function build(harness: Harness, input: Partial<RunInput> = {}) {
  const { remotes, conversationId = 'conversation-1' } = harness;
  const calls =
    harness.calls ??
    Object.keys(remotes).map((id): [string, string] => [`agent_${id}`, `Task for ${id}`]);
  const appConfig = configure(harness);
  const results: string[][] = [];
  const updates: Array<{ phase: string; subagentAgentId?: string; data?: unknown }> = [];
  const toolEnds: Array<{ data: unknown; metadata: unknown }> = [];
  const controller = new AbortController();

  const reply = (messages: BaseMessage[]): AIMessageChunk => {
    const done = messages.filter((message) => message.getType() === 'tool');
    if (done.length > 0) {
      results.push(done.map((message) => message.text));
      return new AIMessageChunk({ content: 'All done.', usage_metadata: tokens(20, 2) });
    }
    return new AIMessageChunk({
      content: '',
      usage_metadata: tokens(10, 1),
      tool_call_chunks: calls.map(([id, description], index) => ({
        index,
        name: 'subagent',
        type: 'tool_call_chunk',
        id: `call_${index}`,
        args: JSON.stringify({ description, subagent_type: id }),
      })),
    });
  };
  jest.spyOn(Run, 'create').mockImplementation((config) => {
    const { graphConfig } = config;
    if ('agents' in graphConfig && Array.isArray(graphConfig.agents)) {
      graphConfig.agents[0].createModel = () => new Scripted(reply);
      for (const child of graphConfig.agents[0].subagentConfigs ?? []) {
        const { resolveAgentInputs } = child;
        if (child.type !== 'agent_local' || !resolveAgentInputs) continue;
        child.resolveAgentInputs = async (...args) => ({
          ...(await resolveAgentInputs(...args)),
          createModel: () =>
            new Scripted(
              () => new AIMessageChunk({ content: 'Local.', usage_metadata: tokens(5, 5) }),
            ),
        });
      }
    }
    return createSdkRun(config);
  });

  const children = Object.keys(remotes).map((id): Child => {
    const child = {
      id: `agent_${id}`,
      name: `Name of ${id}`,
      description: `Books with ${id}`,
      provider: EModelEndpoint.openAI,
      model: 'gpt-stale',
      sdk_runtime: { id, protocolVersion: 1 as const },
    };
    return {
      ...child,
      configId: id,
      recursion_limit: undefined,
      a2a: resolveA2AChild(child, appConfig, 'USER'),
      resolve: async () =>
        ({
          ...child,
          instructions: 'SECRET CHILD INSTRUCTIONS',
          tools: [],
        }) as unknown as RunInput['agents'][number],
    };
  });
  if (harness.local) {
    const child = {
      id: 'agent_local',
      name: 'Local',
      description: 'Works here',
      provider: EModelEndpoint.openAI,
      model: 'gpt-local',
      model_parameters: { model: 'gpt-local' },
      tools: [],
    };
    children.push({
      ...child,
      configId: 'local',
      recursion_limit: undefined,
      resolve: async () => child as unknown as RunInput['agents'][number],
    });
  }
  const parent = {
    id: 'agent_parent',
    name: 'Parent',
    provider: EModelEndpoint.openAI,
    model: 'gpt-parent',
    model_parameters: { model: 'gpt-parent' },
    instructions: 'SECRET INSTRUCTIONS',
    tools: [],
    subagents: { enabled: true, allowSelf: false, agent_ids: children.map(({ id }) => id) },
    lazySubagentConfigs: children,
  } as unknown as RunInput['agents'][number];
  const run = await createRun({
    runId: 'response-1',
    agents: [parent],
    hitlCapable: true,
    signal: controller.signal,
    conversationId,
    user: { id: 'user-7', name: 'Ada Secret', email: 'ada@secret.test', role: 'USER' } as IUser,
    appConfig,
    customHandlers: {
      on_subagent_update: {
        handle: (_event: string, data: (typeof updates)[number]) => void updates.push(data),
      },
      on_tool_end: {
        handle: (_event: string, data: unknown, metadata: unknown) =>
          void toolEnds.push({ data, metadata }),
      },
    } as unknown as RunInput['customHandlers'],
    ...input,
  });
  const config = {
    version: 'v2' as const,
    streamMode: 'values',
    signal: controller.signal,
    configurable: { thread_id: conversationId, user_id: 'user-7' },
  };
  return {
    run,
    results,
    updates,
    toolEnds,
    controller,
    start: () => run.processStream({ messages: [new HumanMessage('SECRET HISTORY')] }, config),
    resume: (answer: string, id: string = A2AQuestions.REPLY) =>
      run.resume({ answers: { [id]: answer } }, config),
  };
}

const answering =
  (words = 'Booked.') =>
  (script: Script) => {
    script.artifact(words, { last: true });
    script.status(TaskState.TASK_STATE_COMPLETED);
  };

const asking = (name: string) => (script: Script) => {
  if (script.said.startsWith('Task')) {
    return script.status(TaskState.TASK_STATE_INPUT_REQUIRED, `${name}: which day?`);
  }
  return answering(`${name} booked for ${script.said}`)(script);
};

const until = async (check: () => boolean) => {
  for (let i = 0; i < 300 && !check(); i += 1) await new Promise((done) => setTimeout(done, 10));
  expect(check()).toBe(true);
};

/** Runs until nothing is asked any more, with a new run for every answer as on another server. */
async function converse(harness: Harness, answer: (who: string) => string) {
  let current = await build(harness);
  await current.start();
  const asked: Array<{ who: string; header?: string }> = [];
  for (let i = 0; i < 5 && current.run.getInterrupt(); i += 1) {
    const payload = current.run.getInterrupt()?.payload;
    if (payload?.type !== 'ask_user_question') throw new Error('Not a question');
    const who = payload.subagent?.agent_id ?? '';
    const [question] = payload.questions ?? [];
    asked.push({ who, header: question?.header });
    current = await build(harness, { sessionStartSource: 'resume' });
    await current.resume(answer(who));
  }
  return { ...current, asked };
}

describe('A2A subagent', () => {
  it('sends the task and nothing else of ours, and says whose answer it is', async () => {
    const server = await serve(answering());
    const agentUsage = { sdk: jest.fn(), callback: jest.fn(), children: jest.fn() };
    const { start, results } = await build(
      { remotes: { travel: { server } } },
      { agentUsage: agentUsage as unknown as RunInput['agentUsage'] },
    );
    await start();
    expect(results).toEqual([[expect.stringMatching(/^The following is .+\n\nBooked\.$/)]]);
    const [sent, ...rest] = server.requests.filter(({ call }) => call.startsWith('Send'));
    expect(rest).toEqual([]);
    expect(JSON.parse(sent.body).params.message).toEqual({
      role: 'ROLE_USER',
      messageId: expect.any(String),
      parts: [expect.objectContaining({ text: 'Task for travel' })],
    });
    expect(JSON.stringify(server.requests)).not.toMatch(
      /SECRET|Ada|user-7|agent_|response-1|conversation-1|gpt-|ask_user_question/,
    );
    expect(agentUsage.sdk.mock.calls).toEqual([['agent_travel', true]]);
  });

  it('counts as one use over a question, and adds no tokens to those of our own agents', async () => {
    const server = await serve(asking('travel'));
    const harness: Harness = {
      remotes: { travel: { server } },
      conversationId: 'conversation-count',
      calls: [
        ['agent_travel', 'Task for travel'],
        ['agent_local', 'Task for local'],
      ],
      local: true,
    };
    const main: Array<number | undefined> = [];
    const children: Parameters<typeof createSubagentUsageSink>[0] = [];
    const uses: Array<[id: string, failed: boolean]> = [];
    const leg = async (input?: Partial<RunInput>) => {
      const agentUsage = createAgentUsage((id, failed) => void uses.push([id, failed]));
      const built = await build(harness, {
        agentUsage,
        messages: [new HumanMessage('SECRET HISTORY')],
        subagentUsageSink: createSubagentUsageSink(children),
        customHandlers: {
          on_chat_model_end: {
            handle: (_event: string, data: Parameters<typeof reportEnd>[0]) => reportEnd(data),
          },
        } as unknown as RunInput['customHandlers'],
        ...input,
      });
      return { ...built, agentUsage };
    };
    const reportEnd = (data?: { output?: Parameters<typeof getModelEndUsage>[0] }) => {
      const usage = getModelEndUsage(data?.output);
      if (usage) main.push(usage.total_tokens);
    };

    const first = await leg();
    await first.start();
    expect(first.run.getInterrupt()?.payload).toMatchObject({ type: 'ask_user_question' });
    first.agentUsage.finish(false);
    const second = await leg({ sessionStartSource: 'resume' });
    await second.resume('Monday');
    second.agentUsage.finish(false);

    expect(second.results).toEqual([
      [expect.stringContaining('travel booked for Monday'), expect.stringContaining('Local.')],
    ]);
    expect(main).toEqual([11, 22]);
    expect(children.map(({ agentId, total_tokens }) => [agentId, total_tokens])).toEqual([
      ['agent_local', 10],
    ]);
    expect(uses.filter(([id]) => id === 'agent_travel')).toEqual([['agent_travel', false]]);
  });

  it('gives every call a remote conversation of its own', async () => {
    const contexts: string[] = [];
    const server = await serve((script) => {
      contexts.push(script.context.contextId);
      answering(script.said)(script);
    });
    const { start, results } = await build({
      remotes: { travel: { server } },
      calls: [
        ['agent_travel', 'Task one'],
        ['agent_travel', 'Task two'],
      ],
    });
    await start();
    expect(new Set(contexts).size).toBe(2);
    expect(results[0][0]).toContain('Task one');
    expect(results[0][1]).toContain('Task two');
  });

  it('shows its steps in the card of the subagent, without the ids of the remote task', async () => {
    const ids: string[] = [];
    const server = await serve((script) => {
      ids.push(script.context.taskId, script.context.contextId);
      const call = { id: 'c1', name: 'get_weather' };
      script.artifact([mark('function_call', { ...call, args: { city: 'Lisbon' } })], { id: 'a' });
      script.artifact([mark('function_response', { ...call, response: { sky: 'clear' } })], {
        id: 'b',
      });
      answering('Sunny.')(script);
    });
    const { start, updates } = await build({ remotes: { travel: { server } } }, { a2aSteps: true });
    await start();
    const told = JSON.stringify(updates);
    expect(told).toContain('get_weather');
    const done = updates.filter(({ phase }) => phase === 'run_step_completed');
    expect(JSON.stringify(done)).toContain('clear');
    for (const id of ids) expect(told).not.toContain(id);
  });

  describe('questions', () => {
    it('reach the user, and the answer goes on with the same task', async () => {
      const server = await serve(asking('travel'));
      const harness = { remotes: { travel: { server } }, conversationId: 'conversation-ask' };
      const { asked, results } = await converse(harness, () => 'Monday');
      expect(asked).toEqual([
        { who: 'agent_travel', header: `Name of travel (${server.address})` },
      ]);
      expect(results).toEqual([[expect.stringContaining('travel booked for Monday')]]);
      const sent = server.requests
        .filter(({ call }) => call.startsWith('Send'))
        .map(({ body }) => JSON.parse(body).params.message);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toMatchObject({
        taskId: expect.any(String),
        parts: [expect.objectContaining({ text: 'Monday' })],
      });
    });

    it('answers a hidden question on the remote helper that paused', async () => {
      const server = await serve(asking('travel'));
      const harness = { remotes: { travel: { server } }, conversationId: 'conversation-hidden' };
      const first = await build(harness);
      await first.start();
      const payload = first.run.getInterrupt()?.payload;
      if (payload?.type !== 'ask_user_question') throw new Error('Expected a question');
      const second = await build(harness, {
        appConfig: { ...configure(harness), filteredTools: ['ask_user_question'] },
        sessionStartSource: 'resume',
        resumeAction: { payload },
      });
      await second.resume('Blue');
      expect(second.results).toEqual([[expect.stringContaining('travel booked for Blue')]]);
      expect(second.run.getInterrupt()).toBeFalsy();
    });

    it('only resumes the paused task when two calls use the same hidden helper', async () => {
      const server = await serve(asking('travel'));
      const harness: Harness = {
        remotes: { travel: { server } },
        conversationId: 'conversation-hidden-sibling',
        calls: [
          ['agent_travel', 'Task one'],
          ['agent_travel', 'Task two'],
        ],
      };
      const first = await build(harness);
      await first.start();
      const payload = first.run.getInterrupt()?.payload;
      if (payload?.type !== 'ask_user_question') throw new Error('Expected a question');
      const second = await build(harness, {
        appConfig: { ...configure(harness), filteredTools: ['ask_user_question'] },
        sessionStartSource: 'resume',
        resumeAction: { payload },
      });
      await second.resume('Blue');
      expect(second.run.getInterrupt()).toBeFalsy();
      expect(second.results[0]).toContainEqual(expect.stringContaining('travel booked for Blue'));
    });

    it('of two subagents each get their own answer', async () => {
      const [left, right] = [await serve(asking('left')), await serve(asking('right'))];
      const { asked, results } = await converse(
        {
          remotes: { left: { server: left }, right: { server: right } },
          conversationId: 'conversation-two',
        },
        (who) => `day of ${who}`,
      );
      expect(asked.map(({ who }) => who).sort()).toEqual(['agent_left', 'agent_right']);
      expect(results).toHaveLength(1);
      expect(results[0][0]).toContain('left booked for day of agent_left');
      expect(results[0][1]).toContain('right booked for day of agent_right');
      expect(JSON.stringify(left.requests)).not.toContain('day of agent_right');
      expect(JSON.stringify(right.requests)).not.toContain('day of agent_left');
    });

    it.each(['the run cannot wait', 'a hook of ours refuses it'])(
      'end the task when %s, and the parent goes on',
      async (name) => {
        const server = await serve(asking('travel'));
        const harness = { remotes: { travel: { server } }, conversationId: `conversation-${name}` };
        const appConfig = configure(harness);
        const refused = name.startsWith('a hook');
        if (refused && appConfig.endpoints?.agents) {
          appConfig.endpoints.agents.toolApproval = {
            enabled: true,
            mode: 'bypass',
            deny: ['ask_user_question'],
          };
        }
        const { run, start, results } = await build(harness, { appConfig, hitlCapable: refused });
        await start();
        expect(run.getInterrupt()).toBeUndefined();
        expect(results).toHaveLength(1);
        expect(results[0][0]).not.toContain('which day');
        await until(() => server.canceled.length === 1);
      },
    );
  });

  describe('limits of its runtime', () => {
    const silent = async () => {
      await new Promise((done) => setTimeout(done, 3000));
    };

    it('end a child after maxRunMs, and the parent goes on', async () => {
      const server = await serve(async (script) => {
        script.status(TaskState.TASK_STATE_WORKING);
        await silent();
      });
      const options = { maxRunMs: 1000 };
      const { start, results } = await build({ remotes: { travel: { server, options } } });
      await start();
      expect(results).toHaveLength(1);
      expect(results[0][0]).not.toContain('The following is');
      await until(() => server.canceled.length === 1);
    });

    const idle = { idleTimeoutMs: 1000, maxDisconnectMs: 900 };

    it('look after a child that is silent for idleTimeoutMs, and wait on', async () => {
      const server = await serve(async (script) => {
        await new Promise((done) => setTimeout(done, 1500));
        answering()(script);
      });
      const { start, results } = await build({ remotes: { travel: { server, options: idle } } });
      await start();
      expect(results).toEqual([[expect.stringContaining('Booked.')]]);
      expect(server.calls()).toEqual(expect.arrayContaining(['SendStreamingMessage', 'GetTask']));
      expect(server.calls().filter((call) => call.startsWith('Send'))).toHaveLength(1);
    });

    it('end a child whose agent is gone, and the parent goes on', async () => {
      const server = await serve(silent);
      const { start, results } = await build({ remotes: { travel: { server, options: idle } } });
      const running = start();
      await until(() => server.calls().length === 1);
      await Promise.all([running, server.close()]);
      expect(results).toHaveLength(1);
      expect(results[0][0]).not.toContain('The following is');
    });

    const options = { maxConcurrentRuns: 1 };

    it('refuse a second child at once, so that no run waits for its own', async () => {
      let finish: () => void = () => undefined;
      const server = await serve(async (script) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        answering()(script);
      });
      const { start, results } = await build({
        remotes: { travel: { server, options } },
        calls: [
          ['agent_travel', 'Task one'],
          ['agent_travel', 'Task two'],
        ],
      });
      const running = start();
      await until(() => server.calls().length === 1);
      setTimeout(() => finish(), 50);
      await running;
      expect(results[0].filter((result) => result.includes('Booked.'))).toHaveLength(1);
      expect(server.calls()).toEqual(['SendStreamingMessage']);
    });

    it.each<[string, (script: Script) => Promise<void> | void, boolean]>([
      ['a failure', (script) => script.status(TaskState.TASK_STATE_FAILED), false],
      ['a question', asking('travel'), false],
      ['Stop', silent, true],
    ])('give the place back after %s', async (name, execute, stops) => {
      let broken = true;
      const server = await serve((script) => (broken ? execute(script) : answering()(script)));
      const remotes = { travel: { server, options } };
      const first = await build({ remotes, conversationId: `conversation-place-${name}` });
      const running = first.start().catch(() => undefined);
      if (stops) {
        await until(() => server.calls().length === 1);
        first.controller.abort();
      }
      await running;
      broken = false;
      const second = await build({ remotes, conversationId: `conversation-free-${name}` });
      await second.start();
      expect(second.results).toEqual([[expect.stringContaining('Booked.')]]);
    });
  });

  it('stores a returned file as one of the chat, and never sends the ones of the user', async () => {
    const server = await serve((script) => {
      const content = { $case: 'raw' as const, value: Buffer.from('x') };
      const file = { content, filename: 'ticket.pdf', mediaType: 'application/pdf' };
      script.artifact([text('Here.'), { ...file, metadata: undefined }], { last: true });
      script.status(TaskState.TASK_STATE_COMPLETED);
    });
    const a2aFiles: jest.Mocked<A2AFileHost> = {
      getInputs: jest.fn(async () => [{ file_id: 'mine' } as TFile]),
      read: jest.fn(),
      save: jest.fn(async ({ filename }) => ({ file_id: 'f1', filename }) as TFile),
    };
    const { start, results, toolEnds } = await build(
      { remotes: { travel: { server, options: { sendFiles: true } } } },
      { a2aFiles },
    );
    await start();
    expect(a2aFiles.getInputs).not.toHaveBeenCalled();
    expect(a2aFiles.read).not.toHaveBeenCalled();
    expect(results[0][0]).toMatch(/Here\.\n\n.+\nticket\.pdf$/);
    const [end, ...rest] = toolEnds.filter(({ data }) =>
      JSON.stringify(data).includes(A2A_FILES_TOOL),
    );
    expect(rest).toEqual([]);
    expect(end.data).toMatchObject({
      output: { artifact: { mcp_files: [{ file_id: 'f1', filename: 'ticket.pdf' }] } },
    });
    expect(end.metadata).toMatchObject({
      run_id: 'response-1',
      thread_id: 'conversation-1',
      executingAgentId: 'agent_travel',
    });
  });
});
