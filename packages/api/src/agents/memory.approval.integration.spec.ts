import { createServer } from 'node:http';
import mongoose, { Types } from 'mongoose';
import { MemorySaver } from '@langchain/langgraph';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Run, Providers, FakeChatModel } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { TToolApprovalPolicy } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Response } from 'express';
import type { TurnToolApproval } from './hitl/unattended';
import type { PluginHookSource } from './hooks/source';
import type { ToolApprovalHook } from './hitl/hooks';
import {
  createMemoryTool,
  createMemoryProcessor,
  createDeleteMemoryTool,
  SET_MEMORY_TOOL_NAME,
  DELETE_MEMORY_TOOL_NAME,
} from './memory';
import { buildHITLRunWiring, buildToolApprovalExecutionConfig } from './hitl/runtime';
import { registerToolApprovalHook, clearToolApprovalHooks } from './hitl/hooks';
import { executionFixture } from './authority/execution.helper';
import { loadToolApprovalHooks } from './hitl/hookLoader';
import { resolveTurnToolApproval } from './unattended';

type Methods = ReturnType<typeof createMethods>;
type Call = { name: string; args: Record<string, string> };

const KEY = 'favorite_color';
const REMOVE: Call = { name: DELETE_MEMORY_TOOL_NAME, args: { key: KEY } };
const CHANGE: Call = {
  name: SET_MEMORY_TOOL_NAME,
  args: { key: KEY, value: 'The user likes green.' },
};

let mongo: MongoMemoryServer;
let methods: Methods;
/** Stands in for the provider's HTTP API; the memory run itself is the real one. */
let provider: Server;
let baseURL: string;
let requests = 0;
let proposed: Call;
let userId: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  provider = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      requests++;
      const { messages } = JSON.parse(body) as { messages: { role: string }[] };
      const answered = messages.some(({ role }) => role === 'tool');
      const call = {
        id: `memory-call-${requests}`,
        type: 'function',
        function: { name: proposed.name, arguments: JSON.stringify(proposed.args) },
      };
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: `completion-${requests}`,
          object: 'chat.completion',
          created: 0,
          model: 'memory-model',
          choices: [
            {
              index: 0,
              finish_reason: answered ? 'stop' : 'tool_calls',
              message: {
                role: 'assistant',
                content: answered ? 'Done.' : null,
                ...(answered ? {} : { tool_calls: [call] }),
              },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
}, 60000);

afterAll(async () => {
  await new Promise((resolve) => provider.close(resolve));
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  requests = 0;
  proposed = REMOVE;
  userId = new Types.ObjectId().toString();
  await methods.setMemory({ userId, key: KEY, value: 'The user likes blue.', tokenCount: 5 });
});

afterEach(async () => {
  await loadToolApprovalHooks([]);
  clearToolApprovalHooks();
});

const stored = async () =>
  (await methods.getAllUserMemories(userId)).map(({ key, value }) => ({ key, value }));
const BLUE = [{ key: KEY, value: 'The user likes blue.' }];
const GREEN = [{ key: KEY, value: 'The user likes green.' }];

const configWith = (toolApproval?: TToolApprovalPolicy) =>
  ({ endpoints: { agents: { toolApproval } } }) as AppConfig;

/** The automatic memory review that the chat controller starts beside a turn. */
async function review(
  toolApproval?: TToolApprovalPolicy,
  approval?: TurnToolApproval,
  agentId = 'chat-agent',
) {
  const [, process] = await createMemoryProcessor({
    res: { headersSent: false } as Response,
    userId,
    messageId: 'response-message',
    conversationId: 'conversation',
    memoryMethods: methods,
    primaryAgent: { id: agentId },
    appConfig: configWith(toolApproval),
    config: {
      llmConfig: {
        provider: Providers.OPENAI,
        model: 'memory-model',
        apiKey: 'test-placeholder',
        configuration: { baseURL },
      },
    },
  });
  return process!(
    [new HumanMessage('Forget my favorite color.')],
    undefined,
    undefined,
    undefined,
    approval,
  );
}

/** The chat agent's own memory call, which pauses for the person. */
async function chat(saver: MemorySaver, policy: TToolApprovalPolicy, call?: Call) {
  const wiring = buildHITLRunWiring(policy)!;
  const llmConfig = {
    provider: Providers.OPENAI,
    model: 'chat-model',
    apiKey: 'test-placeholder',
    streaming: true,
    streamUsage: false,
  };
  const run = await Run.create({
    runId: 'response-message',
    graphConfig: {
      type: 'standard',
      llmConfig,
      agents: [
        {
          agentId: 'chat-agent',
          provider: Providers.OPENAI,
          endpoint: Providers.OPENAI,
          clientOptions: llmConfig,
          tools: [
            createMemoryTool({ userId, setMemory: methods.setMemory }),
            createDeleteMemoryTool({ userId, deleteMemory: methods.deleteMemory }),
          ],
        },
      ],
      compileOptions: { checkpointer: saver },
    },
    returnContent: true,
    tokenCounter: (text) => String(text ?? '').length,
    indexTokenCountMap: {},
    humanInTheLoop: wiring.humanInTheLoop,
    hooks: wiring.hooks,
  });
  run.Graph!.overrideModel = new FakeChatModel({
    responses: ['Done.'],
    ...(call ? { toolCalls: [{ ...call, id: 'chat-call', type: 'tool_call' }] } : {}),
  });
  return run;
}

const turn = {
  configurable: {
    thread_id: 'conversation',
    ...buildToolApprovalExecutionConfig('response-message', 1),
  },
  streamMode: 'values' as const,
  version: 'v2' as const,
};

describe.each([
  ['delete_memory', REMOVE, [] as typeof BLUE],
  ['set_memory', CHANGE, GREEN],
])('%s that needs approval', (name, call, changed) => {
  const policy: TToolApprovalPolicy = { enabled: true, mode: 'bypass', ask: [name] };

  /** One turn up to the approval card, with the automatic review already finished. */
  async function pause(saver: MemorySaver) {
    proposed = call;
    const run = await chat(saver, policy, call);
    await run.processStream({ messages: [new HumanMessage('Forget my favorite color.')] }, turn);
    expect(run.getInterrupt()?.payload.type).toBe('tool_approval');
    await review(policy);
    expect(await stored()).toEqual(BLUE);
  }

  it('leaves stored memory as it was when the person rejects', async () => {
    const saver = new MemorySaver();
    await pause(saver);

    const resumed = await chat(saver, policy);
    await resumed.resume({ 'chat-call': { type: 'reject' } }, turn);
    expect(await stored()).toEqual(BLUE);
  }, 30000);

  it('applies the change once when the person approves, however often it is delivered', async () => {
    const saver = new MemorySaver();
    await pause(saver);

    const resumed = await chat(saver, policy);
    await resumed.resume({ 'chat-call': { type: 'approve' } }, turn);
    expect(await stored()).toEqual(changed);

    await methods.setMemory({ userId, key: KEY, value: 'The user likes blue.', tokenCount: 5 });
    const repeated = await chat(saver, policy);
    await repeated.resume({ 'chat-call': { type: 'approve' } }, turn);
    expect(await stored()).toEqual(BLUE);
  }, 30000);
});

describe('automatic memory review on its own', () => {
  const bypass: TToolApprovalPolicy = { enabled: true, mode: 'bypass' };
  /** Registers a hook the way startup does for `toolApproval.hooks` in librechat.yaml. */
  const loadYamlHook = (matcher: string, decision: 'ask' | 'deny') =>
    loadToolApprovalHooks([{ module: '@fixture/hook', matcher }], {
      importModule: async () => ({ default: () => () => async () => ({ decision }) }),
    });

  it.each([
    ['no approval settings', undefined],
    ['approval switched off', { enabled: false, ask: ['delete_memory'], deny: ['set_memory'] }],
    ['rules for other tools only', { ...bypass, ask: ['mcp:*:*'], deny: ['bash_tool'] }],
    ['memory tools allowed', { enabled: true, allow: ['set_memory', 'delete_memory'] }],
  ] as [string, TToolApprovalPolicy | undefined][])(
    'still changes memory with %s',
    async (_case, policy) => {
      proposed = CHANGE;
      await review(policy);
      expect(await stored()).toEqual(GREEN);

      proposed = REMOVE;
      await review(policy);
      expect(await stored()).toEqual([]);
    },
    30000,
  );

  it('never runs a denied tool, and still runs the other one', async () => {
    const policy: TToolApprovalPolicy = { ...bypass, deny: ['delete_memory'] };
    await review(policy);
    expect(await stored()).toEqual(BLUE);

    proposed = CHANGE;
    await review(policy);
    expect(await stored()).toEqual(GREEN);
  }, 30000);

  it('does not call the model when every memory tool needs approval', async () => {
    await review({ enabled: true });
    expect(requests).toBe(0);
    expect(await stored()).toEqual(BLUE);
  }, 30000);

  it.each(['ask', 'deny'] as const)(
    'obeys a hook from librechat.yaml that answers %s',
    async (decision) => {
      expect(await loadYamlHook('^delete_memory$', decision)).toBe(1);
      await review(bypass);
      expect(await stored()).toEqual(BLUE);
    },
    30000,
  );

  it('is not stopped by a librechat.yaml hook for another tool', async () => {
    expect(await loadYamlHook('^bash_tool$', 'deny')).toBe(1);
    await review(bypass);
    expect(await stored()).toEqual([]);
  }, 30000);

  it('obeys a hook registered in code, for the arguments and user it names', async () => {
    registerToolApprovalHook(
      (context) => (input) =>
        context.userId === userId &&
        context.conversationId === 'conversation' &&
        input.toolInput.key === KEY
          ? { decision: 'ask' }
          : {},
    );
    await review(bypass);
    expect(await stored()).toEqual(BLUE);

    await methods.setMemory({ userId, key: 'hobby', value: 'The user sails.', tokenCount: 3 });
    proposed = { name: DELETE_MEMORY_TOOL_NAME, args: { key: 'hobby' } };
    await review(bypass);
    expect(await stored()).toEqual(BLUE);
  }, 30000);

  it('applies a hook written for the agent whose turn it is', async () => {
    registerToolApprovalHook(
      () => (input) => (input.executingAgentId === 'chat-agent' ? { decision: 'ask' } : {}),
    );
    await review(bypass);
    expect(await stored()).toEqual(BLUE);
  }, 30000);

  describe.each([
    ['delete_memory', REMOVE],
    ['set_memory', CHANGE],
  ])('when a hook for %s fails', (name, call) => {
    beforeEach(() => {
      proposed = call;
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('hook failed');
        },
      ],
      ['rejects', () => Promise.reject(new Error('hook failed'))],
    ] as [string, ToolApprovalHook][])(
      'leaves memory alone if a registered hook %s',
      async (_case, hook) => {
        registerToolApprovalHook(() => hook);
        await review(bypass);
        expect(await stored()).toEqual(BLUE);
      },
      30000,
    );

    it.each([
      ['never answers', () => new Promise<never>(() => undefined)],
      [
        'abstains once it is told to stop',
        (_input, signal) =>
          new Promise((resolve) => signal.addEventListener('abort', () => resolve({}))),
      ],
    ] as [string, ToolApprovalHook][])(
      'leaves memory alone if a hook runs out of time and %s',
      async (_case, hook) => {
        const plugins: PluginHookSource = {
          hasHooks: () => true,
          register: ({ registry }) => {
            registry.register('PreToolUse', { pattern: `^${name}$`, timeout: 50, hooks: [hook] });
            return 1;
          },
        };
        await review(undefined, { plugins });
        expect(await stored()).toEqual(BLUE);
      },
      30000,
    );
  });

  describe('for the agents and the grant of the turn', () => {
    const agentsWith = (approval_mode: 'ask' | 'allow') => [
      { id: 'chat-agent', tool_options: { delete_memory: { approval_mode } } },
    ];

    it('obeys the approval mode saved on the agent while approval is on', async () => {
      const agents = agentsWith('ask');
      await review(bypass, resolveTurnToolApproval({ policy: bypass, hooks: [], agents }));
      expect(await stored()).toEqual(BLUE);

      await review(undefined, resolveTurnToolApproval({ agents }));
      expect(await stored()).toEqual([]);
    }, 30000);

    it('changes memory when the agent allows the tool', async () => {
      const agents = agentsWith('allow');
      await review(bypass, resolveTurnToolApproval({ policy: bypass, hooks: [], agents }));
      expect(await stored()).toEqual([]);
    }, 30000);

    /** A scheduled run under a grant that covers the agents' tools. */
    const underGrant = async (choice: Parameters<typeof executionFixture>[3]) => {
      const { execution } = await executionFixture('invoke', undefined, undefined, choice);
      return review(
        undefined,
        resolveTurnToolApproval({ agents: [{ id: 'root' }], grant: execution }),
        'root',
      );
    };

    it('leaves memory alone when the owner did not allow memory for the run', async () => {
      await underGrant({ tools: ['memory', 'web_search'], allowTools: ['web_search'] });
      expect(await stored()).toEqual(BLUE);
    }, 30000);

    it.each([
      ['allowed memory', { tools: ['memory'], allowTools: ['memory'] }],
      ['allowed the whole agent', { everything: true }],
      ['limited MCP tools only', { coversTools: false }],
    ])(
      'changes memory when the owner %s',
      async (_case, choice) => {
        await underGrant(choice);
        expect(await stored()).toEqual([]);
      },
      30000,
    );
  });

  it('follows the policy the turn resolved over the endpoint policy', async () => {
    /** An attached machine switches on an endpoint policy that leaves `enabled` unset. */
    const ask = ['delete_memory'];
    await review({ ask }, { policy: { ...bypass, ask }, hooks: [] });
    expect(await stored()).toEqual(BLUE);
  }, 30000);

  it('obeys a plugin tool hook without firing the plugin session hooks', async () => {
    const started = jest.fn(() => ({}));
    const seen: unknown[] = [];
    const deny: ToolApprovalHook = (input) => {
      seen.push(input);
      return { decision: 'deny' };
    };
    const plugins: PluginHookSource = {
      hasHooks: () => true,
      hasToolApprovalHooks: (names) => names?.includes('delete_memory') === true,
      register: ({ registry }) => {
        registry.register('RunStart', { hooks: [started] });
        registry.register('PreToolUse', { pattern: '^delete_memory$', hooks: [deny] });
        registry.register('PreToolUse', { pattern: '^delete_', hooks: [deny] });
        return 3;
      },
    };
    await review(undefined, { plugins });
    expect(await stored()).toEqual(BLUE);
    expect(started).not.toHaveBeenCalled();
    /** The plugin runtime skips a handler declared twice only if both see one input object. */
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);

    proposed = CHANGE;
    await review(undefined, { plugins });
    expect(await stored()).toEqual(GREEN);
  }, 30000);
});
