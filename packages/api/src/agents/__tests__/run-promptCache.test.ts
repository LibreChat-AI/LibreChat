import { HumanMessage } from '@langchain/core/messages';
import { EModelEndpoint } from 'librechat-data-provider';
import type { AgentInputs } from '@librechat/agents';
import type { IUser } from '@librechat/data-schemas';
import { ContextPartKeys, contributeContext } from '~/agents/systemParts';
import { getOpenAIConfig } from '~/endpoints/openai/config';
import { visualsPrompt } from '~/prompts/visuals';
import { createRun } from '~/agents/run';

jest.mock('winston', () => ({
  createLogger: jest.fn(() => ({
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    write: jest.fn(),
  })),
  format: Object.assign(
    jest.fn((fn) => () => ({ transform: fn })),
    {
      combine: jest.fn(),
      colorize: jest.fn(),
      simple: jest.fn(),
      label: jest.fn(),
      timestamp: jest.fn(),
      printf: jest.fn(),
      errors: jest.fn(),
      splat: jest.fn(),
      json: jest.fn(),
    },
  ),
  addColors: jest.fn(),
  transports: {
    Console: jest.fn(),
    DailyRotateFile: jest.fn(),
    File: jest.fn(),
  },
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock('@librechat/agents', () => {
  const actual = jest.requireActual('@librechat/agents');
  return {
    ...actual,
    Run: {
      create: jest.fn().mockResolvedValue({
        processStream: jest.fn().mockResolvedValue(undefined),
      }),
    },
  };
});

jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

import { Run } from '@librechat/agents';

const CANONICAL_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const CACHE_MARKERS = [
  'promptCacheKeyEnabled',
  'promptCacheBreakpointAllowed',
  'promptCacheScope',
  'promptCacheScopeId',
  'promptCacheStableInstructions',
] as const;

type TestAgent = {
  id: string;
  provider: string;
  endpoint: string;
  model: string;
  model_parameters: Record<string, unknown>;
  tools: unknown[];
  maxContextTokens: number;
  toolContextMap: Record<string, unknown>;
  [key: string]: unknown;
};

type CapturedAgent = AgentInputs & {
  clientOptions: Record<string, unknown>;
  subagentConfigs?: Array<Record<string, unknown>>;
};

function realOpenAIModelParameters(
  options: {
    wireUser?: string;
    addParams?: Record<string, unknown>;
    dropParams?: string[];
  } = {},
): Record<string, unknown> {
  const { llmConfig } = getOpenAIConfig(
    'sk-prompt-cache-test',
    {
      reverseProxyUrl: CANONICAL_OPENAI_BASE_URL,
      modelOptions: {
        model: 'gpt-5.6',
        user: options.wireUser ?? 'wire-user',
      },
      promptCacheKeyEnabled: true,
      ...(options.addParams != null ? { addParams: options.addParams } : {}),
      ...(options.dropParams != null ? { dropParams: options.dropParams } : {}),
    },
    EModelEndpoint.openAI,
  );
  return llmConfig as Record<string, unknown>;
}

function makeAgent(overrides: Partial<TestAgent> & Record<string, unknown> = {}): TestAgent {
  return {
    id: 'agent-root',
    provider: EModelEndpoint.openAI,
    endpoint: EModelEndpoint.openAI,
    model: 'gpt-5.6',
    model_parameters: realOpenAIModelParameters(),
    tools: [],
    maxContextTokens: 100_000,
    toolContextMap: {},
    ...overrides,
  };
}

async function captureRun(options: {
  agent: TestAgent;
  user: string;
  /** A caller whose user came from a lean query carries only the document id. */
  leanUser?: boolean;
  stableContext?: boolean;
  conversationId?: string;
  messages?: HumanMessage[];
}): Promise<CapturedAgent[]> {
  const createMock = Run.create as jest.Mock;
  createMock.mockClear();
  await createRun({
    appConfig: {
      endpoints: { agents: { promptCache: { stableContext: options.stableContext } } },
    } as never,
    agents: [options.agent] as never,
    signal: new AbortController().signal,
    conversationId: options.conversationId,
    messages: options.messages,
    requestBody: options.conversationId ? { conversationId: options.conversationId } : undefined,
    user: (options.leanUser === true
      ? { _id: options.user }
      : { id: options.user }) as unknown as IUser,
    streaming: true,
    streamUsage: true,
  });
  expect(createMock).toHaveBeenCalledTimes(1);
  return createMock.mock.calls[0][0].graphConfig.agents as CapturedAgent[];
}

function cacheKey(agent: CapturedAgent): string {
  return agent.clientOptions.promptCacheKey as string;
}

describe('run-level prompt cache identity', () => {
  it('keeps one agent’s cache partition separate for different authenticated users while reusing it across conversations', async () => {
    const agent = makeAgent();
    const [userA] = await captureRun({ agent, user: 'user-a', conversationId: 'conversation-a' });
    const [userB] = await captureRun({ agent, user: 'user-b', conversationId: 'conversation-b' });
    const [userAAgain] = await captureRun({
      agent,
      user: 'user-a',
      conversationId: 'conversation-a-different',
      messages: [new HumanMessage('a different conversation message')],
    });

    expect(cacheKey(userA)).toBeDefined();
    expect(cacheKey(userB)).toBeDefined();
    expect(cacheKey(userA)).not.toBe(cacheKey(userB));
    expect(cacheKey(userAAgain)).toBe(cacheKey(userA));
  });

  it('gives requests a deterministic cache key without exposing cache setup fields', async () => {
    const agents = await captureRun({ agent: makeAgent(), user: 'user-a' });

    expect(agents).not.toHaveLength(0);
    for (const agent of agents) {
      for (const marker of CACHE_MARKERS) {
        expect(agent.clientOptions).not.toHaveProperty(marker);
      }
      expect(cacheKey(agent)).toEqual(expect.stringMatching(/^librechat:/));
    }
  });

  it('sends no key at all when the run has no identity to partition by', async () => {
    const createMock = Run.create as jest.Mock;
    createMock.mockClear();
    await createRun({
      agents: [makeAgent()] as never,
      signal: new AbortController().signal,
      user: {} as IUser,
      streaming: true,
      streamUsage: true,
    });
    const [agent] = createMock.mock.calls[0][0].graphConfig.agents as CapturedAgent[];

    /** An unscoped key would file every such run under one entry. */
    expect(agent.clientOptions).not.toHaveProperty('promptCacheKey');
    for (const marker of CACHE_MARKERS) {
      expect(agent.clientOptions).not.toHaveProperty(marker);
    }
  });

  it('keeps a delegated child’s cache partition separate for different authenticated users', async () => {
    const child = makeAgent({ id: 'agent-child', instructions: 'Child prefix.' });
    const parent = makeAgent({
      subagents: { enabled: true, allowSelf: false },
      subagentAgentConfigs: [child],
    });

    const childOf = async (user: string): Promise<CapturedAgent> => {
      const [rootInput] = await captureRun({ agent: parent, user });
      const entry = (rootInput.subagentConfigs ?? []).find(
        (config) => config.type === 'agent-child',
      ) as { agentInputs?: CapturedAgent } | undefined;
      expect(entry?.agentInputs).toBeDefined();
      return entry!.agentInputs!;
    };

    const childForA = await childOf('user-a');
    const childForB = await childOf('user-b');

    expect(cacheKey(childForA)).toEqual(expect.stringMatching(/^librechat:/));
    expect(cacheKey(childForA)).not.toBe(cacheKey(childForB));
  });

  it('keys a self-spawn child by the prefix it sends, not the parent’s', async () => {
    const instructions = 'Plan the work.';
    const parent = makeAgent({ instructions, subagents: { enabled: true } });
    const [rootInput] = await captureRun({ agent: parent, user: 'user-a' });
    const selfEntry = (rootInput.subagentConfigs ?? []).find((config) => config.self === true) as
      | { agentInputs?: CapturedAgent }
      | undefined;
    expect(selfEntry?.agentInputs).toBeDefined();

    /** The SDK strips the delegation tool from a self child, so it sends this agent's plain prefix. */
    const [plainInput] = await captureRun({ agent: makeAgent({ instructions }), user: 'user-a' });

    expect(cacheKey(selfEntry!.agentInputs!)).not.toBe(cacheKey(rootInput));
    expect(cacheKey(selfEntry!.agentInputs!)).toBe(cacheKey(plainInput));
  });
});

describe('instructions for visuals', () => {
  it.each([false, true])(
    'reach the agent a person talks to, and none of its subagents (stable context: %s)',
    async (stableContext) => {
      const told = (overrides: Partial<TestAgent> = {}) => {
        const agent = makeAgent({ instructions: 'Plan.', ...overrides });
        contributeContext(agent, ContextPartKeys.visuals, visualsPrompt);
        contributeContext(agent, ContextPartKeys.skills, 'The skills.');
        return agent;
      };
      const child = told({ id: 'agent-child' });
      const agent = told({ subagents: { enabled: true }, subagentAgentConfigs: [child] });
      const [root] = await captureRun({ agent, user: 'user-a', stableContext });
      const textOf = (inputs: AgentInputs) =>
        [
          inputs.instructions,
          inputs.conversation_instructions,
          inputs.additional_instructions,
        ].join('|');
      expect(textOf(root)).toContain(visualsPrompt);
      const inputs = (root.subagentConfigs ?? []).map(
        (config) => config.agentInputs as AgentInputs,
      );
      expect(inputs).toHaveLength(2);
      for (const input of inputs) {
        expect(textOf(input)).toContain('The skills.');
        expect(textOf(input)).not.toContain('# Visuals');
      }
    },
  );
});

describe('GPT-5.6 Responses prefix without a turn ledger', () => {
  it.each([
    { stableContext: false, promptCacheKeyEnabled: true, model: 'gpt-5.6' },
    { stableContext: true, promptCacheKeyEnabled: false, model: 'gpt-5.6' },
    { stableContext: true, promptCacheKeyEnabled: true, model: 'gpt-5.5' },
  ])(
    'preserves the original order outside the opt-in path ($model, $stableContext, $promptCacheKeyEnabled)',
    async ({ stableContext, promptCacheKeyEnabled, model }) => {
      const agent = makeAgent({
        model_parameters: { ...realOpenAIModelParameters(), model, promptCacheKeyEnabled },
        dynamicToolContextMap: { web_search: 'Date' },
      });
      contributeContext(agent, ContextPartKeys.skills, 'Skills');
      const [input] = await captureRun({ agent, user: 'user-a', stableContext });
      expect(input.clientOptions).not.toHaveProperty('promptCacheBreakpoint');
      expect(
        [input.conversation_instructions, input.additional_instructions].filter(Boolean).join('\n'),
      ).toBe('Date\nSkills');
    },
  );

  it('respects a breakpoint drop even when the stable key is enabled', async () => {
    const agent = makeAgent({
      model_parameters: realOpenAIModelParameters({ dropParams: ['prompt_cache_breakpoint'] }),
    });
    const [input] = await captureRun({ agent, user: 'user-a', stableContext: true });
    expect(cacheKey(input)).toMatch(/^librechat:/);
    expect(input.clientOptions).not.toHaveProperty('promptCacheBreakpoint');
  });

  it.each([
    [EModelEndpoint.openAI, undefined, true],
    [EModelEndpoint.azureOpenAI, 'standard', true],
    [EModelEndpoint.azureOpenAI, 'provisioned', false],
    [EModelEndpoint.azureOpenAI, undefined, false],
  ] as const)(
    'keeps the keyed catalog stable on %s (%s) with marker=%s',
    async (endpoint, deploymentType, marked) => {
      const azure = endpoint === EModelEndpoint.azureOpenAI;
      const options = azure ? undefined : { ttl: '12h', mode: 'implicit' };
      const catalog = 'Use the support skill for account questions. '.repeat(160);
      const { Run: SDKRun } =
        jest.requireActual<typeof import('@librechat/agents')>('@librechat/agents');
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected network request'));

      async function capture(turn: string) {
        const { llmConfig, configOptions } = getOpenAIConfig(
          'offline',
          {
            promptCacheKeyEnabled: true,
            modelOptions: { model: 'gpt-5.6', useResponsesApi: true },
            addParams: options && { prompt_cache_options: options },
            azure: azure && {
              azureOpenAIApiInstanceName: 'offline',
              azureOpenAIApiDeploymentName: 'production',
              azureOpenAIApiVersion: '2025-04-01-preview',
              azureOpenAIApiKey: 'offline',
            },
          },
          endpoint,
        );
        let body:
          | {
              prompt_cache_key: string;
              prompt_cache_options?: typeof options;
              input: { content: string | { text: string }[] }[];
            }
          | undefined;
        const agent = makeAgent({
          endpoint,
          instructions: 'Support agent',
          dynamicToolContextMap: { web_search: `Date ${turn}` },
          model_parameters: {
            ...llmConfig,
            maxRetries: 0,
            configuration: {
              ...configOptions,
              fetch: async (_url: string, init: RequestInit) => {
                body = JSON.parse(String(init.body));
                throw new Error('Captured offline request');
              },
            },
          },
        });
        contributeContext(agent, ContextPartKeys.skills, catalog);
        contributeContext(agent, ContextPartKeys.rag, `Retrieved ${turn}`);
        const messages = [new HumanMessage(`Question ${turn}`)];
        jest.mocked(Run.create).mockImplementationOnce(SDKRun.create.bind(SDKRun));
        const run = await createRun({
          appConfig: {
            endpoints: {
              agents: { promptCache: { stableContext: true } },
              azureOpenAI: {
                modelGroupMap: { 'gpt-5.6': { group: 'test' } },
                groupMap: { test: { models: { 'gpt-5.6': { deploymentType } } } },
              },
            },
          } as never,
          agents: [agent] as never,
          user: { id: 'user-a' } as IUser,
          conversationId: turn,
          signal: new AbortController().signal,
          streaming: false,
          streamUsage: false,
          messages,
        });
        await expect(
          run.processStream({ messages }, { configurable: { thread_id: turn }, version: 'v2' }),
        ).rejects.toThrow();
        if (!body) throw new Error('Missing Responses request');
        const stable = `Support agent\n\n${catalog.trim()}`;
        const tail = `\n\nDate ${turn}\n\nRetrieved ${turn}`;
        expect(body.prompt_cache_options).toEqual(options);
        expect(body.input[0].content).toEqual(
          marked
            ? [
                {
                  type: 'input_text',
                  text: expect.stringContaining(stable),
                  prompt_cache_breakpoint: { mode: 'explicit' },
                },
                { type: 'input_text', text: expect.stringContaining(tail) },
              ]
            : expect.stringContaining(stable + tail),
        );
        expect(JSON.stringify(body.input[body.input.length - 1])).toContain(`Question ${turn}`);
        return body.prompt_cache_key;
      }

      const key = await capture('one');
      expect(key).toMatch(/^librechat:/);
      expect(await capture('two')).toBe(key);
    },
  );
});
