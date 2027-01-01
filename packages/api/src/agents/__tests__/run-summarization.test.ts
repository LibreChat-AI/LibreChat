import path from 'path';
import { z } from 'zod';
import { tmpdir } from 'os';
import http2 from 'node:http2';
import { OpenAI } from 'openai';
import { JWT } from 'google-auth-library';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { NodeHttp2Handler } from '@smithy/node-http-handler';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { HumanMessage, AIMessage } from '@langchain/core/messages';
import { CallbackManager } from '@langchain/core/callbacks/manager';
import { encryptV3, logger, mergeConfigOverrides } from '@librechat/data-schemas';
import {
  FIND_SUBSCRIPTIONS,
  EModelEndpoint,
  ReasoningEffort,
  FileSources,
  PrincipalType,
  MAX_SUBAGENT_DEPTH,
  validateAzureGroups,
  MAX_SUBAGENT_RUN_CONFIGS,
} from 'librechat-data-provider';
import type {
  CompactionSemanticIndex,
  SubagentTaskConfig,
  KeepArtifactsConfig,
  SubagentConfig,
  AgentInputs,
} from '@librechat/agents';
import type { TEndpoint, SummarizationConfig, TToolApprovalPolicy } from 'librechat-data-provider';
import type { AppConfig, ConfigOverrideLayer, IUser } from '@librechat/data-schemas';
import type { BaseMessage } from '@langchain/core/messages';
import type { ModelBoundChatModelCallback } from '~/middleware/modelBoundContent';
import type { OpenAIConfiguration, AzureOptions } from '~/types';
import { createRun, getRunDiscoveredTools, isAskUserQuestionAdminDisabled } from '~/agents/run';
import { clearToolApprovalHooks, registerToolApprovalHook } from '~/agents/hitl/hooks';
import { executionFixture } from '~/agents/authority/execution.helper';
import { SUBSCRIBE_TOOL_DESCRIPTIONS } from '~/agents/events/names';
import { initializeOpenAI } from '~/endpoints/openai/initialize';
import { getProviderConfig } from '~/endpoints/config/providers';
import { getAgentCheckpointer } from '~/agents/checkpointer';
import { createSecretRebindingGuard } from '~/app/rebinding';
import { getOpenAIConfig } from '~/endpoints/openai/config';
import { createEnvReferencePolicy } from '~/app/allowlist';
import { mergeOverrideLayers } from '~/app/overrides';
import { bootstrapCredentials } from '~/credentials';

// Mock winston logger — `format` must be callable so @librechat/data-schemas
// dist module-load completes cleanly; see api/test/__mocks__/logger.js.
jest.mock('winston', () => ({
  createLogger: jest.fn(() => ({
    write: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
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

/** Spy on the real `resolveHeaders` instead of replacing it — the templated-header
 *  case below only proves anything if the actual substitution runs. */
jest.mock('~/utils/env', () => {
  const actual = jest.requireActual<typeof import('~/utils/env')>('~/utils/env');
  return { ...actual, resolveHeaders: jest.fn(actual.resolveHeaders) };
});

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  decryptV3: jest.fn((value: string) => {
    if (value === 'v3:test:sk-tenant-1') {
      return 'sk-tenant-1';
    }
    throw new Error('bad decrypt');
  }),
  encryptV3: jest.fn((value: string) => `v3:test:${value}`),
  logger: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

// Mock Run.create to capture the graphConfig it receives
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

// Stub the durable checkpointer so the HITL-enabled path doesn't need a live Mongo.
jest.mock('~/agents/checkpointer', () => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue({}),
}));

import { ChatOpenAI, AzureChatOpenAI } from '@librechat/agents/llm/openai';
import { ChatOpenRouter } from '@librechat/agents/llm/openrouter';
import {
  Run,
  Providers,
  HookRegistry,
  ToolNode,
  Constants,
  buildChildInputs,
  createPruneMessages,
  InMemorySubagentTaskStore,
  buildSubagentToolParams,
  executeHooks,
} from '@librechat/agents';

/** Minimal RunAgent factory */
function makeAgent(
  overrides?: Record<string, unknown>,
): Record<string, unknown> & { id: string; provider: string; model: string } {
  return {
    id: 'agent_1',
    provider: 'openAI',
    endpoint: 'openAI',
    model: 'gpt-4o',
    tools: [],
    model_parameters: { model: 'gpt-4o' },
    maxContextTokens: 100_000,
    toolContextMap: {},
    ...overrides,
  };
}

describe('isAskUserQuestionAdminDisabled', () => {
  it('applies includedTools precedence and the filteredTools fallback', () => {
    expect(isAskUserQuestionAdminDisabled(undefined)).toBe(false);
    expect(isAskUserQuestionAdminDisabled({ includedTools: ['calculator'] } as AppConfig)).toBe(
      true,
    );
    expect(
      isAskUserQuestionAdminDisabled({ includedTools: ['ask_user_question'] } as AppConfig),
    ).toBe(false);
    expect(
      isAskUserQuestionAdminDisabled({ filteredTools: ['ask_user_question'] } as AppConfig),
    ).toBe(true);
  });
});

type TestRunAgent = ReturnType<typeof makeAgent> & {
  subagentAgentConfigs?: TestRunAgent[];
};

type BuildChildInput = Parameters<typeof buildChildInputs>[0];

function makeSubagentChain(hops: number): TestRunAgent {
  const agents = Array.from({ length: hops + 1 }, (_, index) =>
    makeAgent({
      id: `agent_chain_${index}`,
      name: `Chain ${index}`,
    }),
  ) as TestRunAgent[];

  for (let index = 0; index < hops; index++) {
    const child = agents[index + 1];
    agents[index].subagents = { enabled: true, allowSelf: false, agent_ids: [child.id] };
    agents[index].subagentAgentConfigs = [child];
  }

  return agents[0];
}

function makeLayeredSubagentDag(width: number, depth: number): TestRunAgent {
  const root = makeAgent({ id: 'agent_dag_root', name: 'DAG Root' }) as TestRunAgent;
  const layers: TestRunAgent[][] = [[root]];

  for (let level = 1; level <= depth; level++) {
    layers.push(
      Array.from({ length: width }, (_, index) =>
        makeAgent({
          id: `agent_dag_${level}_${index}`,
          name: `DAG ${level}.${index}`,
        }),
      ) as TestRunAgent[],
    );
  }

  for (let level = 0; level < depth; level++) {
    const children = layers[level + 1];
    for (const agent of layers[level]) {
      agent.subagents = {
        enabled: true,
        allowSelf: false,
        agent_ids: children.map((child) => child.id),
      };
      agent.subagentAgentConfigs = children;
    }
  }

  return root;
}

/** Helper: call createRun and return the captured agentInputs array */
/** The config as librechat.yaml alone gives it: its summarization section is the operator's own. */
function withYamlSummarization(
  appConfig: AppConfig | undefined,
  summarization: SummarizationConfig | undefined,
): AppConfig | undefined {
  return appConfig && { ...appConfig, config: { summarization, ...appConfig.config } };
}

/** The config when librechat.yaml holds the Azure groups it serves. */
function withYamlGroups(appConfig: AppConfig): AppConfig {
  const served = appConfig.endpoints?.azureOpenAI?.groupMap ?? {};
  const groups = Object.entries(served).map(([group, entry]) => ({ group, ...entry }));
  const endpoints = { ...appConfig.config?.endpoints, azureOpenAI: { groups } };
  return { ...appConfig, config: { ...appConfig.config, endpoints } };
}

async function callAndCapture(
  opts: {
    agents?: ReturnType<typeof makeAgent>[];
    summarizationConfig?: SummarizationConfig;
    summarizeOnly?: boolean;
    initialSummary?: { text: string; tokenCount: number };
    appConfig?: AppConfig;
    messages?: BaseMessage[];
    discoveredToolNames?: string[];
    compactionSemanticIndex?: CompactionSemanticIndex;
    subagentTasks?: SubagentTaskConfig;
    onSkillPrimed?: (id: string) => void;
    modelCallbacks?: readonly ModelBoundChatModelCallback[];
    user?: IUser;
    tenantId?: string;
    requestBody?: Parameters<typeof createRun>[0]['requestBody'];
    steering?: Parameters<typeof createRun>[0]['steering'];
    customHandlers?: Parameters<typeof createRun>[0]['customHandlers'];
    watch?: Parameters<typeof createRun>[0]['watch'];
  } = {},
) {
  const agents = opts.agents ?? [makeAgent()];
  const signal = new AbortController().signal;

  await createRun({
    agents: agents as never,
    signal,
    summarizationConfig: opts.summarizationConfig,
    summarizeOnly: opts.summarizeOnly,
    initialSummary: opts.initialSummary,
    appConfig: withYamlSummarization(opts.appConfig, opts.summarizationConfig),
    messages: opts.messages,
    discoveredToolNames: opts.discoveredToolNames,
    compactionSemanticIndex: opts.compactionSemanticIndex,
    subagentTasks: opts.subagentTasks,
    onSkillPrimed: opts.onSkillPrimed,
    modelCallbacks: opts.modelCallbacks,
    user: opts.user,
    tenantId: opts.tenantId,
    requestBody: opts.requestBody,
    steering: opts.steering,
    customHandlers: opts.customHandlers,
    watch: opts.watch,
    streaming: true,
    streamUsage: true,
  });

  const createMock = Run.create as jest.Mock;
  expect(createMock).toHaveBeenCalledTimes(1);
  const callArgs = createMock.mock.calls[0][0];
  return callArgs.graphConfig.agents as Array<Record<string, unknown>>;
}

/** Minimal AppConfig with a single custom endpoint for testing provider resolution. */
type TestCustomEndpoint = Partial<TEndpoint> & {
  name: string;
  baseURL: string;
  apiKey: string;
};

/**
 * Shape of summarization parameters used in tests. The LibreChat config
 * schema restricts yaml `parameters` to primitive values, but the SDK
 * passes any record through as-is — tests need the wider shape to exercise
 * cross-endpoint `configuration` merging.
 */
type TestSummarizationParameters = Record<string, unknown> & {
  configuration?: Record<string, unknown>;
};

/**
 * Minimal AppConfig fixture for testing. Only `endpoints` is read by
 * `resolveSummarizationProvider`; other required AppConfig fields are
 * filled with empty/default values so the shape matches without needing
 * `as unknown as AppConfig`.
 */
function makeAppConfig(customEndpoints: TestCustomEndpoint[]): AppConfig {
  return {
    config: { endpoints: { [EModelEndpoint.custom]: customEndpoints } },
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: {
      [EModelEndpoint.custom]: customEndpoints,
    },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.LANGFUSE_PUBLIC_KEY;
  delete process.env.LANGFUSE_SECRET_KEY;
  delete process.env.LANGFUSE_BASE_URL;
  delete process.env.LANGFUSE_BASEURL;
  delete process.env.LANGFUSE_HOST;
  delete process.env.LANGFUSE_FANOUT_ENABLED;
  delete process.env.LANGFUSE_FANOUT_COLLECTOR_URL;
  delete process.env.LANGFUSE_FANOUT_CENTRAL_MEDIA_UPLOAD_DISABLED;
  delete process.env.LANGFUSE_FANOUT_TENANT_DESTINATIONS;
  delete process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED;
  delete process.env.LANGFUSE_TRACING_ENABLED;
  delete process.env.LANGFUSE_SAMPLE_RATE;
  process.env.TENANT_ISOLATION_STRICT = 'true';
});

describe('watch tools', () => {
  it("gives the watch tools to the conversation's own agent and to no other", async () => {
    const tools = [{ name: 'watch' }, { name: 'unwatch' }] as never;
    const agents = await callAndCapture({
      agents: [makeAgent({ id: 'agent_1' }), makeAgent({ id: 'agent_2' })],
      watch: { agentId: 'agent_1', tools },
    });
    const names = (agent: Record<string, unknown>) =>
      ((agent.graphTools as Array<{ name: string }> | undefined) ?? []).map((tool) => tool.name);
    expect(names(agents[0])).toEqual(['watch', 'unwatch']);
    expect(names(agents[1])).toEqual([]);
  });

  it('gives none to an agent with the subscribe tools, also where it may only list', async () => {
    const definition = {
      name: FIND_SUBSCRIPTIONS,
      description: SUBSCRIBE_TOOL_DESCRIPTIONS[FIND_SUBSCRIPTIONS],
    };
    const [agent] = await callAndCapture({
      agents: [
        makeAgent({ id: 'agent_1', toolRegistry: new Map([[FIND_SUBSCRIPTIONS, definition]]) }),
      ],
      watch: { agentId: 'agent_1', tools: [{ name: 'watch' }] as never },
    });
    expect(agent.graphTools ?? []).toEqual([]);
  });
});

describe('compaction semantic index forwarding', () => {
  it('forwards one host-derived snapshot to every top-level agent input', async () => {
    const compactionSemanticIndex = [
      {
        type: 'activity_phase',
        sourceMessageId: 'message-1',
        sourceContentIndex: 3,
        revision: 2,
        status: 'committed',
        text: 'Verified the release state',
      },
    ] satisfies CompactionSemanticIndex;

    const agents = await callAndCapture({
      agents: [makeAgent({ id: 'agent_1' }), makeAgent({ id: 'agent_2' })],
      compactionSemanticIndex,
    });

    expect(agents).toHaveLength(2);
    expect(agents[0].compactionSemanticIndex).toBe(compactionSemanticIndex);
    expect(agents[1].compactionSemanticIndex).toBe(compactionSemanticIndex);
  });

  it('does not leak the parent history index into an isolated subagent', async () => {
    const compactionSemanticIndex = [
      {
        type: 'activity_phase',
        sourceMessageId: 'message-1',
        sourceContentIndex: 3,
        revision: 2,
        status: 'committed',
        text: 'Verified the release state',
      },
    ] satisfies CompactionSemanticIndex;
    const child = makeAgent({ id: 'agent_child' });
    const [root] = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
      compactionSemanticIndex,
    });
    const [childConfig] = root.subagentConfigs as Array<Record<string, unknown>>;

    expect(root.compactionSemanticIndex).toBe(compactionSemanticIndex);
    expect(childConfig.agentInputs).not.toHaveProperty('compactionSemanticIndex');
  });
});

afterAll(() => {
  delete process.env.TENANT_ISOLATION_STRICT;
});

// ---------------------------------------------------------------------------
// Suite: agent endpoint projection
// ---------------------------------------------------------------------------
describe('agent endpoint projection', () => {
  it('preserves each logical endpoint independently from its resolved provider', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({ id: 'sales-copilot', provider: 'bedrock', endpoint: 'bedrock' }),
        makeAgent({ id: 'dwaine', provider: 'openAI', endpoint: 'DWAINE' }),
      ],
    });

    expect(agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: 'sales-copilot',
          endpoint: 'bedrock',
          provider: 'bedrock',
        }),
        expect.objectContaining({
          agentId: 'dwaine',
          endpoint: 'DWAINE',
          provider: 'openAI',
        }),
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// Suite: custom endpoint stream usage defaults
// ---------------------------------------------------------------------------
describe('custom endpoint stream usage defaults', () => {
  it('disables streamUsage by default for OpenAI-compatible custom endpoints', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ endpoint: 'LiteLLM' })],
    });
    const clientOptions = agents[0].clientOptions as Record<string, unknown>;

    expect(clientOptions.streamUsage).toBe(false);
    expect(clientOptions.usage).toBe(true);
  });

  it('respects explicit streamUsage from endpoint-resolved model parameters', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          endpoint: 'LiteLLM',
          model_parameters: {
            model: 'gpt-4o',
            streamUsage: true,
          },
        }),
      ],
    });
    const clientOptions = agents[0].clientOptions as Record<string, unknown>;

    expect(clientOptions.streamUsage).toBe(true);
    expect(clientOptions.usage).toBe(true);
  });
});

describe('image input declarations', () => {
  it('passes each agent its own vision, through eager, lazy and graph subagents', async () => {
    const eagerChild = makeAgent({ id: 'agent_eager', name: 'Eager child', vision: false });
    const lazyResolve = jest
      .fn()
      .mockResolvedValue(makeAgent({ id: 'agent_lazy', name: 'Lazy child', vision: false }));
    const graphMember = makeAgent({ id: 'agent_graph', name: 'Graph member', vision: false });
    const graphDefinition = {
      type: 'text_only_team',
      name: 'Text-only team',
      description: 'Runs on a text-only model',
      agent_ids: [graphMember.id],
      edges: [],
      entry_agent_id: graphMember.id,
      result_agent_id: graphMember.id,
    };
    const [root, chained] = await callAndCapture({
      agents: [
        makeAgent({
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: [eagerChild.id, 'agent_lazy'],
            graphs: [graphDefinition],
          },
          subagentAgentConfigs: [eagerChild],
          lazySubagentConfigs: [
            {
              id: 'agent_lazy',
              name: 'Lazy child',
              description: 'Resolves only when selected',
              configId: 'agent_lazy:1:fingerprint',
              resolve: lazyResolve,
            },
          ],
          subagentGraphConfigs: [{ definition: graphDefinition, memberConfigs: [graphMember] }],
        }),
        makeAgent({ id: 'agent_chained', vision: false }),
      ],
    });

    expect(root.vision).toBeUndefined();
    expect(chained.vision).toBe(false);
    const configs = root.subagentConfigs as Array<Record<string, unknown>>;
    const eager = configs.find((config) => config.type === 'agent_eager');
    expect((eager?.agentInputs as Record<string, unknown>).vision).toBe(false);
    const lazy = configs.find((config) => config.type === 'agent_lazy');
    const lazyInputs = await (
      lazy?.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
    )({ signal: new AbortController().signal } as never);
    expect(lazyInputs.vision).toBe(false);
    const graph = configs.find((config) => config.type === 'text_only_team');
    const [member] = graph?.agents as Array<Record<string, unknown>>;
    expect(member.vision).toBe(false);
  });
});

describe('model-level callbacks', () => {
  it('propagates guards through root, fallback, summary, eager, lazy, and graph clients', async () => {
    const modelCallback: ModelBoundChatModelCallback = {
      name: 'librechat-model-bound-content-filter',
      raiseError: true,
      awaitHandlers: true,
      handleChatModelStart: jest.fn(),
    };
    const eagerChild = makeAgent({ id: 'agent_eager', name: 'Eager child' });
    const lazyResolve = jest
      .fn()
      .mockResolvedValue(makeAgent({ id: 'agent_lazy', name: 'Lazy child' }));
    const graphMember = makeAgent({ id: 'agent_graph', name: 'Graph member' });
    const graphDefinition = {
      type: 'guarded_team',
      name: 'Guarded team',
      description: 'Exercises graph member client options',
      agent_ids: [graphMember.id],
      edges: [],
      entry_agent_id: graphMember.id,
      result_agent_id: graphMember.id,
    };
    const agents = await callAndCapture({
      modelCallbacks: [modelCallback],
      summarizationConfig: {
        provider: 'anthropic',
        model: 'claude-test',
        parameters: {
          fallbacks: [{ provider: 'openAI', clientOptions: { temperature: 0 } }],
        } as unknown as SummarizationConfig['parameters'],
      },
      agents: [
        makeAgent({
          model_parameters: {
            model: 'gpt-4o',
            fallbacks: [{ provider: 'anthropic', clientOptions: { temperature: 0 } }],
          },
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: [eagerChild.id, 'agent_lazy'],
            graphs: [graphDefinition],
          },
          subagentAgentConfigs: [eagerChild],
          lazySubagentConfigs: [
            {
              id: 'agent_lazy',
              name: 'Lazy child',
              description: 'Resolves only when selected',
              configId: 'agent_lazy:1:fingerprint',
              resolve: lazyResolve,
            },
          ],
          subagentGraphConfigs: [{ definition: graphDefinition, memberConfigs: [graphMember] }],
        }),
      ],
    });

    /** Every model client also carries its agent's context-overflow signal. */
    const guards = [
      modelCallback,
      expect.objectContaining({ name: 'librechat-context-overflow-signal' }),
    ];
    const root = agents[0];
    const rootOptions = root.clientOptions as Record<string, unknown>;
    expect(rootOptions.callbacks).toEqual(guards);
    expect(
      (
        (rootOptions.fallbacks as Array<Record<string, unknown>>)[0].clientOptions as Record<
          string,
          unknown
        >
      ).callbacks,
    ).toEqual(guards);

    const summary = root.summarizationConfig as Record<string, unknown>;
    const summaryParameters = summary.parameters as Record<string, unknown>;
    expect(summaryParameters.callbacks).toEqual(guards);
    expect(
      (
        (summaryParameters.fallbacks as Array<Record<string, unknown>>)[0].clientOptions as Record<
          string,
          unknown
        >
      ).callbacks,
    ).toEqual(guards);

    const configs = root.subagentConfigs as Array<Record<string, unknown>>;
    const eager = configs.find((config) => config.type === 'agent_eager');
    expect(
      ((eager?.agentInputs as Record<string, unknown>).clientOptions as Record<string, unknown>)
        .callbacks,
    ).toEqual(guards);

    const lazy = configs.find((config) => config.type === 'agent_lazy');
    const lazyInputs = await (
      lazy?.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
    )({ signal: new AbortController().signal } as never);
    expect((lazyInputs.clientOptions as Record<string, unknown>).callbacks).toEqual(guards);

    const graph = configs.find((config) => config.type === 'guarded_team');
    const [member] = graph?.agents as Array<Record<string, unknown>>;
    expect((member.clientOptions as Record<string, unknown>).callbacks).toEqual(guards);
  });

  it('preserves a pre-existing callback manager when installing model guards', async () => {
    const existingLLMStart = jest.fn();
    const existingManager = CallbackManager.fromHandlers({ handleLLMStart: existingLLMStart });
    const modelCallback: ModelBoundChatModelCallback = {
      name: 'librechat-model-bound-content-filter',
      raiseError: true,
      awaitHandlers: true,
      handleChatModelStart: jest.fn(),
    };
    const agents = await callAndCapture({
      modelCallbacks: [modelCallback],
      agents: [
        makeAgent({
          model_parameters: {
            model: 'gpt-4o',
            callbacks: existingManager,
          },
        }),
      ],
    });

    const callbacks = (agents[0].clientOptions as { callbacks: CallbackManager }).callbacks;
    expect(callbacks).toBeInstanceOf(CallbackManager);
    expect(callbacks).not.toBe(existingManager);
    expect(callbacks.handlers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ handleLLMStart: existingLLMStart }),
        modelCallback,
      ]),
    );
    expect(existingManager.handlers).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Suite 1: reserveRatio
// ---------------------------------------------------------------------------
describe('reserveRatio', () => {
  it.each`
    scenario                             | reserveRatio | baseContextTokens   | maxContextTokens | sent       | budget     | viable
    ${'200k window minus 36,512 output'} | ${0.1}       | ${200_000 - 36_512} | ${200_000}       | ${163_488} | ${147_139} | ${true}
    ${'no implicit default reserve'}     | ${0.1}       | ${163_488}          | ${155_314}       | ${163_488} | ${147_139} | ${true}
    ${'smaller explicit cap'}            | ${0.1}       | ${50_000}           | ${50_000}        | ${50_000}  | ${45_000}  | ${true}
    ${'unset ratio uses legacy budget'}  | ${undefined} | ${163_488}          | ${155_314}       | ${155_314} | ${147_548} | ${true}
    ${'zero skips both reserves'}        | ${0}         | ${163_488}          | ${155_314}       | ${163_488} | ${163_488} | ${true}
    ${'one follows SDK no-op semantics'} | ${1}         | ${163_488}          | ${155_314}       | ${163_488} | ${163_488} | ${true}
    ${'no raw budget falls back'}        | ${0.05}      | ${undefined}        | ${100_000}       | ${100_000} | ${95_000}  | ${true}
    ${'low budget is not floored'}       | ${0.99}      | ${500}              | ${1024}          | ${500}     | ${5}       | ${false}
    ${'zero input is not raised'}        | ${0.1}       | ${0}                | ${1024}          | ${0}       | ${0}       | ${false}
    ${'rounds the reserved tokens'}      | ${0.5}       | ${2047}             | ${2047}          | ${2047}    | ${1023}    | ${false}
    ${'exactly the viable minimum'}      | ${0.5}       | ${2048}             | ${2048}          | ${2048}    | ${1024}    | ${true}
  `(
    '$scenario',
    async ({ reserveRatio, baseContextTokens, maxContextTokens, sent, budget, viable }) => {
      const [agent] = (await callAndCapture({
        agents: [makeAgent({ baseContextTokens, maxContextTokens })],
        summarizationConfig: { reserveRatio, provider: 'anthropic', model: 'claude' },
      })) as Pick<
        AgentInputs,
        'maxContextTokens' | 'summarizationConfig' | 'summarizationEnabled'
      >[];
      expect(agent.maxContextTokens).toBe(sent);
      expect(agent.summarizationEnabled).toBe(viable);
      if (agent.maxContextTokens == null) {
        throw new Error('Expected a context budget in the SDK input');
      }

      const prune = createPruneMessages({
        maxTokens: agent.maxContextTokens,
        reserveRatio: agent.summarizationConfig?.reserveRatio,
        summarizationEnabled: agent.summarizationEnabled,
        startIndex: 0,
        tokenCounter: () => 1,
        indexTokenCountMap: {},
      });
      expect(prune({ messages: [new HumanMessage('Hello')] }).contextBudget).toBe(budget);
    },
  );
});

// ---------------------------------------------------------------------------
// Suite 2: maxSummaryTokens passthrough
// ---------------------------------------------------------------------------
describe('maxSummaryTokens passthrough', () => {
  it('forwards global maxSummaryTokens value', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'anthropic',
        model: 'claude',
        maxSummaryTokens: 4096,
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.maxSummaryTokens).toBe(4096);
  });
});

// ---------------------------------------------------------------------------
// Suite 3: summarizationEnabled resolution
// ---------------------------------------------------------------------------
describe('summarizationEnabled resolution', () => {
  it('true with provider + model + enabled', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-3-haiku',
      },
    });
    expect(agents[0].summarizationEnabled).toBe(true);
  });

  it('false when provider is empty string', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        provider: '',
        model: 'claude-3-haiku',
      },
    });
    expect(agents[0].summarizationEnabled).toBe(false);
  });

  it('false when enabled is explicitly false', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: false,
        provider: 'anthropic',
        model: 'claude-3-haiku',
      },
    });
    expect(agents[0].summarizationEnabled).toBe(false);
  });

  it('true with self-summarize default when summarizationConfig is undefined', async () => {
    const agents = await callAndCapture({
      summarizationConfig: undefined,
    });
    expect(agents[0].summarizationEnabled).toBe(true);
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('openAI');
    expect(config.model).toBe('gpt-4o');
  });

  it('false when the effective context budget is below the viable minimum', async () => {
    /**
     * A tiny user-set maxContextTokens re-triggers summarization on every
     * graph step until the recursion limit aborts the run; the guard falls
     * back to plain pruning instead.
     */
    const agents = await callAndCapture({
      agents: [makeAgent({ maxContextTokens: 10 })],
      summarizationConfig: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-3-haiku',
      },
    });
    expect(agents[0].summarizationEnabled).toBe(false);
  });

  it('true at exactly the 1024-token viable minimum', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ maxContextTokens: 1024 })],
      summarizationConfig: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-3-haiku',
      },
    });
    expect(agents[0].summarizationEnabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Suite 4: summarizationConfig field passthrough
// ---------------------------------------------------------------------------
describe('summarizationConfig field passthrough', () => {
  it('sends settings written with a line break without it', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-3-haiku',
        parameters: {
          apiKey: 'made-up-\nvalue',
          clientOptions: { defaultHeaders: { 'X-Value': 'made-up-\r\nvalue' } },
          configuration: { organization: 'made-up-\norg', project: 'made-up-\nproject' },
        } as unknown as SummarizationConfig['parameters'],
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.parameters).toMatchObject({
      apiKey: 'made-up-value',
      clientOptions: { defaultHeaders: { 'X-Value': 'made-up-value' } },
      configuration: { organization: 'made-up-org', project: 'made-up-project' },
    });
  });

  it("sends the summary endpoint's own tool name limit when it differs", async () => {
    const agents = await callAndCapture({
      summarizationConfig: { enabled: true, provider: 'anthropic', model: 'claude-3-haiku' },
      appConfig: {
        endpoints: { anthropic: { toolNameMaxLength: 128 } },
      } as unknown as AppConfig,
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.parameters).toEqual({ toolNameMaxLength: 128 });
  });

  it.each([undefined, 'openAI'])(
    "keeps the agent endpoint's limit for a summary on its own client (provider %s)",
    async (provider) => {
      const agents = await callAndCapture({
        agents: [makeAgent({ endpoint: 'LiteLLM' })],
        summarizationConfig: { enabled: true, provider },
        appConfig: {
          endpoints: {
            custom: [
              {
                name: 'LiteLLM',
                apiKey: 'key',
                baseURL: 'https://litellm.example/v1',
                toolNameMaxLength: 32,
              },
            ],
          },
        } as unknown as AppConfig,
      });
      const config = agents[0].summarizationConfig as Record<string, unknown>;
      expect(config.parameters ?? {}).not.toHaveProperty('toolNameMaxLength');
    },
  );

  it('all fields pass through to agentInputs', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        trigger: { type: 'token_ratio', value: 0.8 },
        provider: 'anthropic',
        model: 'claude-3-haiku',
        parameters: { temperature: 0.2 },
        prompt: 'Summarize this conversation',
        updatePrompt: 'Update the existing summary with new messages',
        reserveRatio: 0.1,
        maxSummaryTokens: 4096,
        retainRecent: { turns: 5, tokens: 40000 },
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config).toBeDefined();
    // `enabled` is not forwarded to the agent-level config — it is resolved
    // into the separate `summarizationEnabled` boolean on the agent input.
    expect(agents[0].summarizationEnabled).toBe(true);
    expect(config.trigger).toEqual({ type: 'token_ratio', value: 0.8 });
    expect(config.provider).toBe('anthropic');
    expect(config.model).toBe('claude-3-haiku');
    expect(config.parameters).toEqual({ temperature: 0.2 });
    expect(config.prompt).toBe('Summarize this conversation');
    expect(config.updatePrompt).toBe('Update the existing summary with new messages');
    expect(config.reserveRatio).toBe(0.1);
    expect(config.maxSummaryTokens).toBe(4096);
    expect(config.retainRecent).toEqual({ turns: 5, tokens: 40000 });
  });

  it('uses self-summarize default when no config provided', async () => {
    const agents = await callAndCapture({
      summarizationConfig: undefined,
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config).toBeDefined();
    // `enabled` is resolved into `summarizationEnabled`, not forwarded on config
    expect(agents[0].summarizationEnabled).toBe(true);
    expect(config.provider).toBe('openAI');
    expect(config.model).toBe('gpt-4o');
  });

  it('preserves `token_ratio` trigger with `value: 0` (documented, extreme-but-valid)', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        trigger: { type: 'token_ratio', value: 0 },
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.trigger).toEqual({ type: 'token_ratio', value: 0 });
  });

  it.each([
    ['remaining_tokens', 500],
    ['messages_to_refine', 4],
  ] as const)('passes %s trigger through unchanged', async (type, value) => {
    const agents = await callAndCapture({
      summarizationConfig: {
        enabled: true,
        trigger: { type, value },
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.trigger).toEqual({ type, value });
  });
});

// ---------------------------------------------------------------------------
// Suite: reasoning effort translation
// ---------------------------------------------------------------------------
const OPENROUTER_MODEL = 'openai/gpt-5.6';
const ADAPTIVE_CLAUDE_MODEL = 'anthropic/claude-sonnet-4.6';

/** Agent whose resolved client options already carry a reasoning configuration. */
function makeReasoningAgent(overrides: {
  azureOptions?: AzureOptions;
  provider: string;
  endpoint: string;
  model: string;
  model_parameters: Record<string, unknown>;
}) {
  return makeAgent({
    ...overrides,
    provider: overrides.provider as never,
    endpoint: overrides.endpoint,
    model: overrides.model,
    model_parameters: overrides.model_parameters as never,
  });
}

describe('summarization reasoning effort', () => {
  it.each(['medium', 'low'])(
    'overrides an inherited OpenRouter reasoning object with %s, leaving the agent untouched',
    async (reasoningEffort) => {
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENROUTER,
            endpoint: 'OpenRouter',
            model: OPENROUTER_MODEL,
            model_parameters: {
              model: OPENROUTER_MODEL,
              modelKwargs: { reasoning: { effort: 'max' } },
            },
          }),
        ],
        summarizationConfig: {
          provider: 'OpenRouter',
          model: OPENROUTER_MODEL,
          parameters: { reasoning_effort: reasoningEffort },
        },
      });

      const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
      const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;

      expect(mainClientOptions.modelKwargs).toEqual({ reasoning: { effort: 'max' } });
      expect(summaryConfig.parameters).toEqual({ reasoning: { effort: reasoningEffort } });

      /** The SDK spreads `parameters` onto the agent's own client options. */
      const summaryModel = new ChatOpenRouter({
        ...mainClientOptions,
        ...(summaryConfig.parameters as Record<string, unknown>),
        apiKey: 'test-key',
        model: summaryConfig.model as string,
      });
      const request = summaryModel.invocationParams();

      expect(request.reasoning).toEqual({ effort: reasoningEffort });
      expect(request.reasoning_effort).toBeUndefined();
    },
  );

  it('overrides an inherited OpenAI reasoning object', async () => {
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: EModelEndpoint.openAI,
          endpoint: EModelEndpoint.openAI,
          model: 'gpt-5.6',
          model_parameters: { model: 'gpt-5.6', reasoning: { effort: 'high' } },
        }),
      ],
      summarizationConfig: {
        provider: EModelEndpoint.openAI,
        model: 'gpt-5.6',
        parameters: { reasoning_effort: 'low' },
      },
    });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;

    expect(mainClientOptions.reasoning).toEqual({ effort: 'high' });
    expect(summaryConfig.parameters).toEqual({ reasoning: { effort: 'low' } });

    const summaryModel = new ChatOpenAI({
      ...mainClientOptions,
      ...(summaryConfig.parameters as Record<string, unknown>),
      apiKey: 'test-key',
      model: summaryConfig.model as string,
    } as never);
    const request = summaryModel.invocationParams() as Record<string, unknown>;

    /** Chat Completions re-emits the object as the scalar the API expects. */
    expect(request.reasoning_effort).toBe('low');
  });

  it.each(['o3', 'gpt-5-mini'])(
    "overrides the agent's Chat Completions effort for a summary on %s",
    async (model) => {
      /** Initialization replaces the saved parameters with the resolved client options. */
      const { llmConfig } = getOpenAIConfig(
        'test-key',
        { modelOptions: { model: 'o3', reasoning_effort: ReasoningEffort.high } },
        EModelEndpoint.openAI,
      );
      expect(llmConfig.modelKwargs).toEqual({ reasoning_effort: ReasoningEffort.high });
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: EModelEndpoint.openAI,
            endpoint: EModelEndpoint.openAI,
            model: 'o3',
            model_parameters: { ...llmConfig },
          }),
        ],
        summarizationConfig: {
          provider: EModelEndpoint.openAI,
          model,
          parameters: { reasoning_effort: 'low' },
        },
      });

      const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
      const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
      const summaryModel = new ChatOpenAI({
        ...mainClientOptions,
        ...(summaryConfig.parameters as Record<string, unknown>),
        apiKey: 'test-key',
        model,
      } as never);
      const request = summaryModel.invocationParams() as Record<string, unknown>;

      /** The client applies `reasoning.effort` after spreading `modelKwargs`. */
      expect(request).toMatchObject({ model, reasoning_effort: 'low' });
    },
  );

  /** The SDK's Azure client ignores `reasoning` for a deployment name without a model family. */
  it("overrides the agent's effort on a same-deployment Azure summary", async () => {
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      {
        azure: {
          azureOpenAIApiKey: 'test-key',
          azureOpenAIApiInstanceName: 'test-instance',
          azureOpenAIApiDeploymentName: 'production-deployment',
          azureOpenAIApiVersion: '2025-04-01-preview',
        },
        reasoningEfforts: [ReasoningEffort.low, ReasoningEffort.high],
        modelOptions: { model: 'production-west', reasoning_effort: ReasoningEffort.high },
      },
      EModelEndpoint.azureOpenAI,
    );
    expect(llmConfig.modelKwargs).toEqual({ reasoning_effort: ReasoningEffort.high });
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: Providers.AZURE,
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'production-west',
          model_parameters: { ...llmConfig },
        }),
      ],
      summarizationConfig: {
        provider: EModelEndpoint.azureOpenAI,
        parameters: { reasoning_effort: 'low' },
      },
    });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    const summaryModel = new AzureChatOpenAI({
      ...mainClientOptions,
      ...(summaryConfig.parameters as Record<string, unknown>),
    } as never);
    const request = summaryModel.invocationParams() as Record<string, unknown>;

    expect(request).toMatchObject({ reasoning_effort: 'low' });
  });

  /** GPT-5.1 takes sampling controls only at effort `none`. */
  it('drops inherited sampling controls when a GPT-5.1 summary raises the effort above none', async () => {
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      {
        modelOptions: {
          model: 'gpt-5.1',
          reasoning_effort: ReasoningEffort.none,
          temperature: 0.7,
        },
      },
      EModelEndpoint.openAI,
    );
    expect(llmConfig).toHaveProperty('temperature', 0.7);
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: EModelEndpoint.openAI,
          endpoint: EModelEndpoint.openAI,
          model: 'gpt-5.1',
          model_parameters: { ...llmConfig },
        }),
      ],
      summarizationConfig: {
        provider: EModelEndpoint.openAI,
        parameters: { reasoning_effort: 'high' },
      },
    });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    const summaryModel = new ChatOpenAI({
      ...mainClientOptions,
      ...(summaryConfig.parameters as Record<string, unknown>),
      apiKey: 'test-key',
    } as never);
    const request = summaryModel.invocationParams() as Record<string, unknown>;

    expect(request).toMatchObject({ reasoning_effort: 'high' });
    expect(request.temperature).toBeUndefined();
  });

  it("drops a summary's own sampling controls beside the GPT-5.1 effort it inherits", async () => {
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      { modelOptions: { model: 'gpt-5.1', reasoning_effort: ReasoningEffort.high } },
      EModelEndpoint.openAI,
    );
    expect(llmConfig.modelKwargs).toEqual({ reasoning_effort: ReasoningEffort.high });
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: EModelEndpoint.openAI,
          endpoint: EModelEndpoint.openAI,
          model: 'gpt-5.1',
          model_parameters: { ...llmConfig },
        }),
      ],
      summarizationConfig: {
        provider: EModelEndpoint.openAI,
        parameters: { temperature: 0.7 },
      },
    });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    const summaryModel = new ChatOpenAI({
      ...mainClientOptions,
      ...(summaryConfig.parameters as Record<string, unknown>),
      apiKey: 'test-key',
    } as never);
    const request = summaryModel.invocationParams() as Record<string, unknown>;

    expect(request).toMatchObject({ reasoning_effort: 'high' });
    expect(request.temperature).toBeUndefined();
  });

  it('drops inherited sampling controls when a declared Azure summary raises the effort', async () => {
    const declared = [ReasoningEffort.none, ReasoningEffort.low, ReasoningEffort.high];
    const azure = validateAzureGroups([
      {
        group: 'test',
        apiKey: 'test-key',
        instanceName: 'test-instance',
        version: '2025-04-01-preview',
        models: {
          'production-west': {
            deploymentName: 'production-deployment',
            reasoningEfforts: declared,
          },
        },
      },
    ]);
    expect(azure.isValid).toBe(true);
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      {
        azure: {
          azureOpenAIApiKey: 'test-key',
          azureOpenAIApiInstanceName: 'test-instance',
          azureOpenAIApiDeploymentName: 'production-deployment',
          azureOpenAIApiVersion: '2025-04-01-preview',
        },
        reasoningEfforts: declared,
        modelOptions: {
          model: 'production-west',
          reasoning_effort: ReasoningEffort.none,
          temperature: 0.7,
        },
      },
      EModelEndpoint.azureOpenAI,
    );
    expect(llmConfig).toHaveProperty('temperature', 0.7);
    const agents = await callAndCapture({
      appConfig: { endpoints: { azureOpenAI: azure } } as AppConfig,
      agents: [
        makeReasoningAgent({
          provider: Providers.AZURE,
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'production-west',
          model_parameters: { ...llmConfig },
        }),
      ],
      summarizationConfig: {
        provider: EModelEndpoint.azureOpenAI,
        parameters: { reasoning_effort: 'high' },
      },
    });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    const summaryModel = new AzureChatOpenAI({
      ...mainClientOptions,
      ...(summaryConfig.parameters as Record<string, unknown>),
    } as never);
    const request = summaryModel.invocationParams() as Record<string, unknown>;

    expect(request).toMatchObject({ reasoning_effort: 'high' });
    expect(request.temperature).toBeUndefined();
  });

  it('maps effort to verbosity for OpenRouter adaptive Anthropic models', async () => {
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: Providers.OPENROUTER,
          endpoint: 'OpenRouter',
          model: ADAPTIVE_CLAUDE_MODEL,
          model_parameters: {
            model: ADAPTIVE_CLAUDE_MODEL,
            verbosity: 'max',
            modelKwargs: { reasoning: { enabled: true } },
          },
        }),
      ],
      summarizationConfig: {
        provider: 'OpenRouter',
        model: ADAPTIVE_CLAUDE_MODEL,
        parameters: { reasoning_effort: 'low' },
      },
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    expect(summaryConfig.parameters).toEqual({
      verbosity: 'low',
      reasoning: { enabled: true },
    });
  });

  it('turns adaptive thinking off for reasoning_effort "none"', async () => {
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: Providers.OPENROUTER,
          endpoint: 'OpenRouter',
          model: ADAPTIVE_CLAUDE_MODEL,
          model_parameters: {
            model: ADAPTIVE_CLAUDE_MODEL,
            modelKwargs: { reasoning: { enabled: true } },
          },
        }),
      ],
      summarizationConfig: {
        provider: 'OpenRouter',
        model: ADAPTIVE_CLAUDE_MODEL,
        parameters: { reasoning_effort: 'none' },
      },
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    expect(summaryConfig.parameters).toEqual({ reasoning: { enabled: false } });

    const summaryModel = new ChatOpenRouter({
      ...(agents[0].clientOptions as Record<string, unknown>),
      ...(summaryConfig.parameters as Record<string, unknown>),
      apiKey: 'test-key',
      model: ADAPTIVE_CLAUDE_MODEL,
    });
    expect(summaryModel.invocationParams().reasoning).toEqual({ enabled: false });
  });

  it('translates for a custom endpoint that resolves to OpenRouter by baseURL', async () => {
    const appConfig = makeAppConfig([
      { name: 'Router', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'router-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'Router',
        model: OPENROUTER_MODEL,
        parameters: { reasoning_effort: 'low' },
      },
      appConfig,
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    expect(summaryConfig.provider).toBe(Providers.OPENROUTER);
    expect(summaryConfig.parameters).toMatchObject({ reasoning: { effort: 'low' } });
    expect(summaryConfig.parameters).not.toHaveProperty('reasoning_effort');
  });

  const denied: TToolApprovalPolicy = { enabled: true, mode: 'bypass', deny: ['web_search'] };
  it.each([
    { addParams: { web_search: true }, searches: true },
    { addParams: { web_search: true }, toolApproval: denied, searches: false },
    { addParams: { plugins: [{ id: 'web' }] }, searches: true },
    { addParams: { plugins: [{ id: 'web' }] }, toolApproval: denied, searches: false },
  ])(
    'lets a summary search the web only while no rule denies it: %j',
    async ({ addParams, toolApproval, searches }) => {
      const appConfig = makeAppConfig([
        { name: 'Router', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'key', addParams },
      ]);
      const agents = await callAndCapture({
        summarizationConfig: { provider: 'Router', model: OPENROUTER_MODEL },
        appConfig: {
          ...appConfig,
          endpoints: { ...appConfig.endpoints, [EModelEndpoint.agents]: { toolApproval } },
        } as AppConfig,
      });
      const { provider, parameters } = agents[0].summarizationConfig as SummarizationConfig;
      expect(provider).toBe(Providers.OPENROUTER);
      const plugins = expect.objectContaining({ plugins: [{ id: 'web' }] });
      expect(parameters?.modelKwargs).toEqual(
        searches ? plugins : expect.not.objectContaining({ plugins: expect.anything() }),
      );
    },
  );

  it('leaves parameters untouched for providers with no reasoning_effort concept', async () => {
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: EModelEndpoint.anthropic,
        model: 'claude-3-haiku',
        parameters: { reasoning_effort: 'low' },
      },
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    expect(summaryConfig.parameters).toEqual({ reasoning_effort: 'low' });
  });

  it('leaves unrelated parameters and an unset effort untouched', async () => {
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: Providers.OPENROUTER,
          endpoint: 'OpenRouter',
          model: OPENROUTER_MODEL,
          model_parameters: { model: OPENROUTER_MODEL },
        }),
      ],
      summarizationConfig: {
        provider: 'OpenRouter',
        model: OPENROUTER_MODEL,
        parameters: { temperature: 0.2, streaming: false, reasoning_effort: '' },
      },
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    expect(summaryConfig.parameters).toEqual({
      temperature: 0.2,
      streaming: false,
      reasoning_effort: '',
    });
  });

  describe("on another model of the agent's OpenAI endpoint", () => {
    /** The request the summary client sends, built as the SDK builds it: the summary
     *  parameters over the client options initialization resolves from the saved ones. */
    async function summaryRequest(
      saved: { reasoning_effort: ReasoningEffort; useResponsesApi?: boolean },
      model: string,
    ): Promise<Record<string, unknown>> {
      const { llmConfig } = getOpenAIConfig(
        'test-key',
        { modelOptions: { model: 'o3', ...saved } },
        EModelEndpoint.openAI,
      );
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: EModelEndpoint.openAI,
            endpoint: EModelEndpoint.openAI,
            model: 'o3',
            model_parameters: { ...llmConfig },
          }),
        ],
        summarizationConfig: { provider: EModelEndpoint.openAI, model },
      });
      const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
      const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
      const summaryModel = new ChatOpenAI({
        ...mainClientOptions,
        ...(summaryConfig.parameters as Record<string, unknown>),
        apiKey: 'test-key',
        model,
      } as never);
      return summaryModel.invocationParams() as Record<string, unknown>;
    }

    it('leaves the Chat Completions effort behind for a model that takes none', async () => {
      const request = await summaryRequest({ reasoning_effort: ReasoningEffort.high }, 'gpt-4.1');

      expect(request).toMatchObject({ model: 'gpt-4.1' });
      expect(request).not.toHaveProperty('reasoning_effort');
    });

    it('leaves the Responses reasoning object behind for a model that takes none', async () => {
      const request = await summaryRequest(
        { reasoning_effort: ReasoningEffort.high, useResponsesApi: true },
        'gpt-4.1',
      );

      expect(request).toMatchObject({ model: 'gpt-4.1' });
      expect(request.reasoning).toBeUndefined();
    });

    it('keeps the effort for a model that takes one', async () => {
      const request = await summaryRequest(
        { reasoning_effort: ReasoningEffort.high },
        'gpt-5-mini',
      );

      expect(request).toMatchObject({ model: 'gpt-5-mini', reasoning_effort: 'high' });
    });
  });
});

type CapturedRequest = {
  url: URL;
  headers: Headers;
  body: OpenAI.ChatCompletionCreateParams & OpenAI.Responses.ResponseCreateParams;
};

async function compactSummary(
  agents: Array<Record<string, unknown>>,
  requests: CapturedRequest[] = [],
  messages: BaseMessage[] = [
    new HumanMessage('Compute 1 + 1.'),
    new AIMessage('2'),
    new HumanMessage('Compute 2 + 2.'),
    new AIMessage('4'),
    new HumanMessage('Compute 3 + 3.'),
    new AIMessage('6'),
  ],
) {
  const summaryConfig = agents[0].summarizationConfig as NonNullable<
    AgentInputs['summarizationConfig']
  >;
  const clientOptions = agents[0].clientOptions as { configuration?: OpenAIConfiguration };
  const configuration = {
    ...((summaryConfig.parameters?.configuration ??
      clientOptions.configuration) as OpenAIConfiguration),
  };
  summaryConfig.parameters = { ...summaryConfig.parameters, configuration };
  configuration.fetch = async (url, init) => {
    requests.push({
      url: new URL(String(url)),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    });
    const text = 'The user asked for arithmetic and the assistant calculated four.';
    return Response.json({
      id: 'summary-response',
      model: 'summary-production',
      object: 'response',
      status: 'completed',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      output: [
        {
          type: 'message',
          id: 'msg_summary',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }],
        },
      ],
      usage: {
        prompt_tokens: 20,
        completion_tokens: 10,
        input_tokens: 20,
        output_tokens: 10,
        total_tokens: 30,
      },
    });
  };
  const actual = jest.requireActual<typeof import('@librechat/agents')>('@librechat/agents');
  const runConfig = (Run.create as jest.Mock).mock.calls[0][0] as Parameters<typeof Run.create>[0];
  const run = await actual.Run.create({
    ...runConfig,
    graphConfig: { ...runConfig.graphConfig, agents: agents as unknown as AgentInputs[] },
    tokenCounter: (message) => String(message.content).length,
  });
  await run.processStream(
    { messages },
    { version: 'v2', configurable: { thread_id: 'azure-summary-test' } },
  );

  return { requests };
}

describe('final Cyber summary configuration', () => {
  it.each([
    { sourceModel: 'claude-sonnet-4.6', sourceProvider: Providers.ANTHROPIC, carrier: 'baseURL' },
    {
      sourceModel: 'claude-sonnet-4.6',
      sourceProvider: Providers.ANTHROPIC,
      carrier: 'configuration',
    },
    { sourceModel: 'claude-sonnet-4.6', sourceProvider: Providers.ANTHROPIC, carrier: 'default' },
    { sourceModel: 'gpt-6-cyber', sourceProvider: Providers.OPENAI, carrier: 'baseURL' },
    { sourceModel: 'gpt-6-cyber', sourceProvider: Providers.OPENAI, carrier: 'configuration' },
    { sourceModel: 'gpt-6-cyber', sourceProvider: Providers.OPENAI, carrier: 'default' },
  ])(
    'enforces native identity after final parameter merge: %j',
    async ({ sourceModel, sourceProvider, carrier }) => {
      const nativeSource = sourceProvider === Providers.OPENAI;
      const identity = { userId: 'final-summary-user', tenantId: 'request-tenant' };
      const { llmConfig, configOptions } = getOpenAIConfig(
        'resolved-user-key',
        {
          requestIdentity: identity,
          modelOptions: { model: sourceModel },
          headers: { 'X-Final-Transport': 'inherited' },
        },
        EModelEndpoint.openAI,
      );
      const mainOptions = nativeSource
        ? { ...llmConfig, configuration: configOptions }
        : {
            model: sourceModel,
            apiKey: 'anthropic-key',
            modelKwargs: { source_only: 'do not inherit' },
          };
      const snapshot = { ...mainOptions, modelKwargs: { ...mainOptions.modelKwargs } };
      const summaryParameters: TestSummarizationParameters = {
        streaming: false,
        apiKey: 'summary-key',
        user: 'spoofed-user',
        safety_identifier: 'shared-literal',
        ...(carrier === 'baseURL' && { baseURL: 'https://api.openai.com/v1' }),
        ...(carrier === 'configuration' && {
          configuration: {
            baseURL: 'https://api.openai.com/v1',
            defaultHeaders: { 'X-Final-Transport': 'override' },
            defaultQuery: { scope: 'summary' },
          },
        }),
      };
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: sourceProvider,
            endpoint: nativeSource ? EModelEndpoint.openAI : EModelEndpoint.anthropic,
            model: sourceModel,
            model_parameters: mainOptions,
          }),
        ],
        user: { id: identity.userId, tenantId: 'stale-user-tenant' } as IUser,
        tenantId: identity.tenantId,
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: EModelEndpoint.openAI,
          model: 'gpt-6-cyber',
          parameters: summaryParameters as SummarizationConfig['parameters'],
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.origin + requests[0].url.pathname).toBe(
        'https://api.openai.com/v1/responses',
      );
      expect(requests[0].body).toMatchObject({
        model: 'gpt-6-cyber',
        access_programs: { cyber: 'daybreak_red' },
        safety_identifier:
          llmConfig.modelKwargs?.safety_identifier ??
          getOpenAIConfig(
            '',
            { requestIdentity: identity, modelOptions: { model: 'gpt-6-cyber' } },
            EModelEndpoint.openAI,
          ).llmConfig.modelKwargs?.safety_identifier,
      });
      expect(requests[0].body).not.toHaveProperty('user');
      expect(requests[0].body).not.toHaveProperty('source_only');
      if (carrier === 'configuration') {
        expect(requests[0].headers.get('X-Final-Transport')).toBe('override');
        expect(requests[0].url.searchParams.get('scope')).toBe('summary');
      } else if (nativeSource) {
        expect(requests[0].headers.get('X-Final-Transport')).toBe('inherited');
      }
      expect(mainOptions).toEqual(snapshot);
      expect(summaryParameters.safety_identifier).toBe('shared-literal');
    },
  );
});

describe('Cyber summary final transport boundaries', () => {
  it.each([false, true])(
    'preserves self-summary API selection while replacing shared identity (%s)',
    async (useResponsesApi) => {
      const identity = { userId: 'self-summary-user', tenantId: 'self-summary-tenant' };
      const { llmConfig, configOptions } = getOpenAIConfig(
        'resolved-user-key',
        {
          requestIdentity: identity,
          modelOptions: { model: 'gpt-6-cyber' },
          addParams: { useResponsesApi, access_programs: { cyber: 'standard' } },
        },
        EModelEndpoint.openAI,
      );
      const summaryParameters: TestSummarizationParameters = {
        streaming: false,
        modelKwargs: {
          model: 'gpt-6-sol',
          safety_identifier: 'nested-shared-literal',
          access_programs: { cyber: 'standard' },
        },
        safety_identifier: 'scalar-shared-literal',
      };
      const before = { ...llmConfig.modelKwargs };
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENAI,
            endpoint: EModelEndpoint.openAI,
            model: 'gpt-6-cyber',
            model_parameters: { ...llmConfig, configuration: configOptions },
          }),
        ],
        user: { id: identity.userId, tenantId: identity.tenantId } as IUser,
        tenantId: identity.tenantId,
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          model: 'gpt-6-cyber',
          parameters: summaryParameters as SummarizationConfig['parameters'],
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests[0].url.pathname).toBe(
        useResponsesApi ? '/v1/responses' : '/v1/chat/completions',
      );
      expect(requests[0].body).toMatchObject({
        model: 'gpt-6-cyber',
        access_programs: { cyber: 'standard' },
        safety_identifier: llmConfig.modelKwargs?.safety_identifier,
      });
      expect(llmConfig.modelKwargs).toEqual(before);
      expect(summaryParameters.safety_identifier).toBe('scalar-shared-literal');
    },
  );

  it.each(['baseURL', 'configuration', 'sdk-default'])(
    'does not apply the native contract to a cross-provider gateway (%s)',
    async (carrier) => {
      if (carrier === 'sdk-default')
        jest.replaceProperty(process, 'env', {
          ...process.env,
          OPENAI_BASE_URL: 'https://summary-gateway.example/v1',
        });
      const summaryParameters: TestSummarizationParameters = {
        streaming: false,
        apiKey: 'gateway-key',
        safety_identifier: 'gateway-owned-identity',
        ...(carrier === 'baseURL' && { baseURL: 'https://summary-gateway.example/v1' }),
        ...(carrier === 'configuration' && {
          configuration: { baseURL: 'https://summary-gateway.example/v1' },
        }),
      };
      try {
        const agents = await callAndCapture({
          agents: [
            makeAgent({
              provider: Providers.ANTHROPIC,
              endpoint: EModelEndpoint.anthropic,
              model: 'claude-sonnet-4.6',
              model_parameters: { model: 'claude-sonnet-4.6' },
            }),
          ],
          user: { id: 'gateway-summary-user', tenantId: 'gateway-summary-tenant' } as IUser,
          tenantId: 'gateway-summary-tenant',
          appConfig: makeAppConfig([]),
          summarizeOnly: true,
          summarizationConfig: {
            provider: EModelEndpoint.openAI,
            model: 'gpt-6-cyber',
            parameters: summaryParameters as SummarizationConfig['parameters'],
          },
        });
        const { requests } = await compactSummary(agents);
        expect(requests[0].url.origin).toBe('https://summary-gateway.example');
        expect(requests[0].body).not.toHaveProperty('access_programs');
        expect(requests[0].body.safety_identifier).toBe('gateway-owned-identity');
      } finally {
        if (carrier === 'sdk-default') jest.restoreAllMocks();
      }
    },
  );
});

describe('Cyber summary SDK URL defaults', () => {
  beforeEach(() => {
    const env: NodeJS.ProcessEnv = { ...process.env, OPENAI_API_KEY: 'summary-key' };
    for (const key of [
      'OPENAI_API_BASE',
      'OPENAI_BASE_URL',
      'OPENAI_REVERSE_PROXY',
      'LANGSMITH_GATEWAY',
    ]) {
      delete env[key];
    }
    jest.replaceProperty(process, 'env', env);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    {
      apiBase: 'https://summary-api-base.example/v1',
      sdkURL: 'https://api.openai.com/v1',
      explicitURL: undefined,
      gateway: undefined,
      origin: 'https://summary-api-base.example',
      native: false,
    },
    {
      apiBase: '',
      sdkURL: 'https://summary-sdk-url.example/v1',
      explicitURL: undefined,
      gateway: undefined,
      origin: 'https://summary-sdk-url.example',
      native: false,
    },
    {
      apiBase: 'https://api.openai.com/v1',
      sdkURL: 'https://summary-sdk-url.example/v1',
      explicitURL: undefined,
      gateway: undefined,
      origin: 'https://api.openai.com',
      native: true,
    },
    {
      apiBase: 'https://summary-api-base.example/v1',
      sdkURL: undefined,
      explicitURL: 'https://api.openai.com/v1',
      gateway: undefined,
      origin: 'https://api.openai.com',
      native: true,
    },
    {
      apiBase: 'https://api.openai.com/v1',
      sdkURL: undefined,
      explicitURL: 'https://summary-explicit.example/v1',
      gateway: undefined,
      origin: 'https://summary-explicit.example',
      native: false,
    },
    {
      apiBase: undefined,
      sdkURL: undefined,
      explicitURL: undefined,
      gateway: 'true',
      origin: 'https://gateway.smith.langchain.com',
      native: false,
    },
    {
      apiBase: undefined,
      sdkURL: undefined,
      explicitURL: undefined,
      gateway: 'false',
      origin: 'https://api.openai.com',
      native: true,
    },
  ])(
    'shapes cross-provider summaries for the actual SDK destination: %j',
    async ({ apiBase, sdkURL, explicitURL, gateway, origin, native }) => {
      for (const [key, value] of Object.entries({
        OPENAI_API_BASE: apiBase,
        OPENAI_BASE_URL: sdkURL,
        LANGSMITH_GATEWAY: gateway,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      const parameters: TestSummarizationParameters = {
        streaming: false,
        apiKey: 'summary-key',
        ...(explicitURL && { configuration: { baseURL: explicitURL } }),
      };
      const agents = await callAndCapture({
        agents: [
          makeAgent({
            provider: Providers.ANTHROPIC,
            endpoint: EModelEndpoint.anthropic,
            model: 'claude-sonnet-4.6',
            model_parameters: { model: 'claude-sonnet-4.6' },
          }),
        ],
        user: { id: 'summary-url-user', tenantId: 'summary-url-tenant' } as IUser,
        tenantId: 'summary-url-tenant',
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: EModelEndpoint.openAI,
          model: 'gpt-6-cyber',
          parameters: parameters as SummarizationConfig['parameters'],
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.origin).toBe(origin);
      expect(requests[0].url.pathname.endsWith(native ? '/responses' : '/chat/completions')).toBe(
        true,
      );
      if (native) {
        expect(requests[0].body).toMatchObject({
          access_programs: { cyber: 'daybreak_red' },
          safety_identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
      } else {
        expect(requests[0].body).not.toHaveProperty('access_programs');
        expect(requests[0].body).not.toHaveProperty('safety_identifier');
      }
    },
  );
});

describe.each([false, true])(
  'Cyber same-endpoint routing policy (explicit provider=%s)',
  (explicitProvider) => {
    it.each([
      { sourceModel: 'gpt-6-sol', policy: false, summary: undefined, expected: false },
      { sourceModel: 'gpt-4.1-mini', policy: false, summary: undefined, expected: false },
      { sourceModel: 'gpt-6-cyber', policy: false, summary: undefined, expected: false },
      { sourceModel: 'gpt-6-sol', policy: true, summary: undefined, expected: true },
      { sourceModel: 'gpt-6-sol', policy: false, summary: true, expected: true },
      { sourceModel: 'gpt-6-sol', policy: true, summary: false, expected: false },
      { sourceModel: 'gpt-4.1-mini', policy: undefined, summary: undefined, expected: true },
      { sourceModel: 'gpt-6-sol', policy: 'default', summary: undefined, expected: false },
      { sourceModel: 'gpt-6-sol', policy: 'drop', summary: undefined, expected: false },
      { sourceModel: 'gpt-6-sol', policy: 'drop', summary: true, expected: true },
    ])(
      'preserves the target endpoint policy without changing the agent: %j',
      async ({ sourceModel, policy, summary, expected }) => {
        const endpoint: TestCustomEndpoint = {
          name: 'Daybreak',
          apiKey: 'endpoint-key',
          baseURL: 'https://api.openai.com/v1',
          addParams: {
            ...(typeof policy === 'boolean' && { useResponsesApi: policy }),
            ...(policy === 'drop' && { useResponsesApi: true }),
          },
          dropParams: policy === 'drop' ? ['useResponsesApi'] : undefined,
          customParams:
            policy === 'default'
              ? {
                  defaultParamsEndpoint: 'custom',
                  paramDefinitions: [{ key: 'useResponsesApi', default: false }],
                }
              : undefined,
        };
        const endpointParams = { ...endpoint.addParams };
        const user = { id: 'route-user', tenantId: 'route-tenant' } as IUser;
        const { llmConfig, configOptions } = getOpenAIConfig(
          endpoint.apiKey,
          {
            requestIdentity: { userId: user.id, tenantId: user.tenantId },
            modelOptions: { model: sourceModel },
            reverseProxyUrl: endpoint.baseURL,
            addParams: endpoint.addParams,
            dropParams: endpoint.dropParams,
            customParams: endpoint.customParams,
            headers: { 'X-Route-Transport': 'preserved' },
          },
          endpoint.name,
        );
        const agents = await callAndCapture({
          agents: [
            makeReasoningAgent({
              provider: Providers.OPENAI,
              endpoint: endpoint.name,
              model: sourceModel,
              model_parameters: { ...llmConfig, configuration: configOptions },
            }),
          ],
          user,
          tenantId: user.tenantId,
          appConfig: makeAppConfig([endpoint]),
          summarizeOnly: true,
          summarizationConfig: {
            ...(explicitProvider && { provider: endpoint.name }),
            model: 'gpt-6-cyber',
            parameters: {
              streaming: false,
              ...(summary !== undefined && { useResponsesApi: summary }),
            },
          },
        });
        const sourceApiMode = llmConfig.useResponsesApi;
        const { requests } = await compactSummary(agents);
        expect(requests).toHaveLength(1);
        expect(requests[0].url.origin + requests[0].url.pathname).toBe(
          `https://api.openai.com/v1/${expected ? 'responses' : 'chat/completions'}`,
        );
        expect(requests[0].headers.get('X-Route-Transport')).toBe('preserved');
        expect(requests[0].body).toMatchObject({
          model: 'gpt-6-cyber',
          access_programs: { cyber: 'daybreak_red' },
          safety_identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect((agents[0].clientOptions as Record<string, unknown>).useResponsesApi).toBe(
          sourceApiMode,
        );
        expect(endpoint.addParams).toEqual(endpointParams);
      },
    );
  },
);

describe('Cyber direct endpoint summary routing', () => {
  it.each([
    { sourceModel: 'gpt-6-cyber', path: 'chat/completions', responses: false },
    { sourceModel: 'gpt-4.1-mini', path: 'chat/completions', responses: false },
    { sourceModel: 'gpt-6-cyber', path: 'responses', responses: true },
    { sourceModel: 'gpt-4.1-mini', path: 'responses', responses: true },
    { sourceModel: 'gpt-6-cyber', path: 'chat/completions', summary: true, responses: true },
    { sourceModel: 'gpt-6-cyber', path: 'responses', summary: false, responses: false },
    {
      sourceModel: 'gpt-4.1-mini',
      path: 'chat/completions',
      crossEndpoint: true,
      responses: false,
    },
    { sourceModel: 'gpt-4.1-mini', path: 'responses', crossEndpoint: true, responses: true },
  ])(
    'matches the exact endpoint API: %j',
    async ({ sourceModel, path, summary, crossEndpoint, responses }) => {
      const endpoint: TestCustomEndpoint = {
        name: 'Daybreak',
        apiKey: 'test-key',
        baseURL: `https://api.openai.com/v1/${path}`,
        directEndpoint: true,
      };
      const user = { id: 'direct-user', tenantId: 'direct-tenant' } as IUser;
      const sourceEndpoint = crossEndpoint ? EModelEndpoint.openAI : endpoint.name;
      const { llmConfig, configOptions } = getOpenAIConfig(
        endpoint.apiKey,
        {
          reverseProxyUrl: crossEndpoint ? undefined : endpoint.baseURL,
          directEndpoint: !crossEndpoint,
          modelOptions: { model: sourceModel },
          requestIdentity: { userId: user.id, tenantId: user.tenantId },
        },
        sourceEndpoint,
      );
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENAI,
            endpoint: sourceEndpoint,
            model: sourceModel,
            model_parameters: { ...llmConfig, configuration: configOptions },
          }),
        ],
        user,
        tenantId: user.tenantId,
        appConfig: makeAppConfig([endpoint]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: endpoint.name,
          model: 'gpt-6-cyber',
          parameters: {
            streaming: false,
            ...(typeof summary === 'boolean' ? { useResponsesApi: summary } : {}),
          },
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].body).toHaveProperty(responses ? 'input' : 'messages');
      expect(requests[0].body).not.toHaveProperty(responses ? 'messages' : 'input');
      expect(requests[0].body).toMatchObject({
        model: 'gpt-6-cyber',
        access_programs: { cyber: 'daybreak_red' },
        safety_identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    },
  );

  it.each([
    { agent: 'anthropic', path: '/chat/completions', responses: false },
    { agent: 'anthropic', path: '/responses', responses: true },
    { agent: 'anthropic', path: '/chat/completions', drop: true, responses: false },
    { agent: 'anthropic', path: '/responses', drop: true, responses: false },
    { agent: 'anthropic', path: '', drop: true, responses: false },
    { agent: 'openAI', path: '/chat/completions', drop: true, responses: false },
    { agent: 'endpoint', path: '/chat/completions', drop: true, responses: false },
    { agent: 'endpoint', path: '/chat/completions', inferred: true, responses: false },
    { agent: 'endpoint', path: '/responses', inferred: true, responses: true },
  ])(
    'keeps the target endpoint API decision: %j',
    async ({ agent, path, drop, inferred, responses }) => {
      const endpoint: TestCustomEndpoint = {
        name: 'Daybreak',
        apiKey: 'test-key',
        baseURL: `https://api.openai.com/v1${path}`,
        directEndpoint: path !== '',
        dropParams: drop ? ['useResponsesApi'] : undefined,
      };
      const user = { id: 'direct-user', tenantId: 'direct-tenant' } as IUser;
      const onEndpoint = agent === 'endpoint';
      const { llmConfig, configOptions } = getOpenAIConfig(
        endpoint.apiKey,
        {
          reverseProxyUrl: onEndpoint ? endpoint.baseURL : undefined,
          directEndpoint: onEndpoint && endpoint.directEndpoint,
          dropParams: onEndpoint ? endpoint.dropParams : undefined,
          modelOptions: { model: 'gpt-4.1-mini' },
          requestIdentity: { userId: user.id, tenantId: user.tenantId },
        },
        onEndpoint ? endpoint.name : EModelEndpoint.openAI,
      );
      const source =
        agent === 'anthropic'
          ? makeReasoningAgent({
              provider: Providers.ANTHROPIC,
              endpoint: EModelEndpoint.anthropic,
              model: 'claude-sonnet-4.6',
              model_parameters: { model: 'claude-sonnet-4.6', apiKey: 'anthropic-key' },
            })
          : makeReasoningAgent({
              provider: Providers.OPENAI,
              endpoint: onEndpoint ? endpoint.name : EModelEndpoint.openAI,
              model: 'gpt-4.1-mini',
              model_parameters: { ...llmConfig, configuration: configOptions },
            });
      const agents = await callAndCapture({
        agents: [source],
        user,
        tenantId: user.tenantId,
        appConfig: makeAppConfig([endpoint]),
        summarizeOnly: true,
        summarizationConfig: {
          ...(inferred ? {} : { provider: endpoint.name }),
          model: 'gpt-6-cyber',
          parameters: { streaming: false },
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].body).toHaveProperty(responses ? 'input' : 'messages');
      expect(requests[0].body).not.toHaveProperty(responses ? 'messages' : 'input');
      expect(requests[0].body).toMatchObject({
        model: 'gpt-6-cyber',
        access_programs: { cyber: 'daybreak_red' },
        safety_identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
    },
  );
});

describe('Cyber summary target shaping', () => {
  it.each([
    { sourceModel: 'gpt-6-sol', baseURL: undefined, endpoint: EModelEndpoint.openAI },
    {
      sourceModel: 'gpt-6-sol',
      baseURL: 'https://api.openai.com/v1',
      endpoint: EModelEndpoint.openAI,
    },
    { sourceModel: 'gpt-4.1-mini', baseURL: undefined, endpoint: EModelEndpoint.openAI },
    { sourceModel: 'gpt-6-sol', baseURL: 'https://api.openai.com/v1', endpoint: 'Daybreak' },
  ])(
    'shapes a Cyber summary while preserving $sourceModel transport',
    async ({ sourceModel, baseURL, endpoint }) => {
      if (baseURL) {
        jest.replaceProperty(process, 'env', {
          ...process.env,
          OPENAI_API_BASE: 'https://gateway.example/v1',
        });
      }
      const user = { id: 'summary-user', tenantId: 'summary-tenant' } as IUser;
      const { llmConfig, configOptions } = getOpenAIConfig(
        'resolved-user-key',
        {
          modelOptions: { model: sourceModel, reasoning_effort: ReasoningEffort.high },
          reverseProxyUrl: baseURL,
          headers: { 'X-Summary-Transport': 'kept' },
          defaultQuery: { 'request-scope': 'kept' },
          addParams: { prompt_cache_options: { ttl: '12h' } },
        },
        endpoint,
      );
      const before = llmConfig.modelKwargs && { ...llmConfig.modelKwargs };
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENAI,
            endpoint,
            model: sourceModel,
            model_parameters: { ...llmConfig, configuration: configOptions },
          }),
        ],
        user,
        tenantId: user.tenantId,
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: endpoint,
          model: 'gpt-6-cyber',
          parameters: { streaming: false },
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.pathname).toBe('/v1/responses');
      expect(requests[0].url.searchParams.get('request-scope')).toBe('kept');
      expect(requests[0].headers.get('X-Summary-Transport')).toBe('kept');
      expect(requests[0].body).toMatchObject({
        model: 'gpt-6-cyber',
        access_programs: { cyber: 'daybreak_red' },
        safety_identifier: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      if (sourceModel === 'gpt-6-sol' && endpoint === EModelEndpoint.openAI) {
        expect(requests[0].body.prompt_cache_options).toEqual({ ttl: '12h' });
      } else {
        expect(requests[0].body).not.toHaveProperty('prompt_cache_options');
      }
      expect(requests[0].body).not.toHaveProperty('reasoning');
      expect(llmConfig.modelKwargs).toEqual(before);
      expect((agents[0].clientOptions as Record<string, unknown>).modelKwargs).toEqual(before);
    },
  );

  it('preserves an explicit summary API selection and server-owned identity', async () => {
    const { llmConfig, configOptions } = getOpenAIConfig(
      'resolved-user-key',
      {
        modelOptions: { model: 'gpt-6-sol' },
        headers: { 'X-Summary-Transport': 'kept' },
      },
      EModelEndpoint.openAI,
    );
    const summaryKwargs = {
      access_programs: { cyber: 'standard' },
      safety_identifier: 'shared-spoof',
    };
    const summaryParameters: TestSummarizationParameters = {
      streaming: false,
      useResponsesApi: false,
      modelKwargs: summaryKwargs,
    };
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: Providers.OPENAI,
          endpoint: EModelEndpoint.openAI,
          model: 'gpt-6-sol',
          model_parameters: { ...llmConfig, configuration: configOptions },
        }),
      ],
      user: { id: 'summary-user', tenantId: 'stale-user-tenant' } as IUser,
      tenantId: 'request-tenant',
      appConfig: makeAppConfig([]),
      summarizeOnly: true,
      summarizationConfig: {
        model: 'gpt-6-cyber',
        parameters: summaryParameters as SummarizationConfig['parameters'],
      },
    });
    const expected = getOpenAIConfig(
      'unused',
      {
        requestIdentity: { userId: 'summary-user', tenantId: 'request-tenant' },
        modelOptions: { model: 'gpt-6-cyber' },
      },
      EModelEndpoint.openAI,
    );
    const { requests } = await compactSummary(agents);
    expect(requests[0].url.pathname).toBe('/v1/chat/completions');
    expect(requests[0].headers.get('X-Summary-Transport')).toBe('kept');
    expect(requests[0].body).toMatchObject({
      access_programs: { cyber: 'standard' },
      safety_identifier: expected.llmConfig.modelKwargs?.safety_identifier,
    });
    expect(summaryKwargs).toEqual({
      access_programs: { cyber: 'standard' },
      safety_identifier: 'shared-spoof',
    });
  });

  it('rejects a native Cyber summary without authenticated identity before calling the SDK', async () => {
    await expect(
      callAndCapture({
        agents: [makeAgent({ model: 'gpt-6-sol', model_parameters: { model: 'gpt-6-sol' } })],
        appConfig: makeAppConfig([]),
        summarizationConfig: { model: 'gpt-6-cyber' },
      }),
    ).rejects.toThrow('GPT-6 Cyber requires an authenticated user.');
    expect(Run.create).not.toHaveBeenCalled();
  });

  it('leaves a disabled Cyber summary inert without an authenticated identity', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ model: 'gpt-6-sol', model_parameters: { model: 'gpt-6-sol' } })],
      appConfig: makeAppConfig([]),
      summarizationConfig: { enabled: false, model: 'gpt-6-cyber' },
    });
    expect(agents[0].summarizationEnabled).toBe(false);
  });

  it.each(['Gateway', EModelEndpoint.openAI])(
    'keeps gateway transport outside native Cyber shaping (%s)',
    async (endpoint) => {
      const { llmConfig, configOptions } = getOpenAIConfig(
        'gateway-key',
        {
          modelOptions: { model: 'gpt-4.1-mini' },
          reverseProxyUrl: endpoint === 'Gateway' ? 'https://gateway.example/v1' : undefined,
        },
        endpoint,
      );
      const summaryParameters: TestSummarizationParameters = {
        streaming: false,
        ...(endpoint === EModelEndpoint.openAI && {
          apiKey: 'summary-key',
          configuration: { baseURL: 'https://gateway.example/v1' },
        }),
      };
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENAI,
            endpoint,
            model: 'gpt-4.1-mini',
            model_parameters: { ...llmConfig, configuration: configOptions },
          }),
        ],
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: endpoint,
          model: 'gpt-6-cyber',
          parameters: summaryParameters as SummarizationConfig['parameters'],
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests[0].url.origin).toBe('https://gateway.example');
      expect(requests[0].url.pathname).toBe('/v1/chat/completions');
      expect(requests[0].body).not.toHaveProperty('access_programs');
      expect(requests[0].body).not.toHaveProperty('safety_identifier');
    },
  );
});

describe('Cyber summary model isolation', () => {
  it.each(['gpt-6-sol', 'gpt-4.1-mini', 'gpt-6-cyber', 'gpt-6.2-cyber'])(
    'scopes Cyber access to the matching summary model, %s',
    async (model) => {
      const { llmConfig, configOptions } = getOpenAIConfig(
        'test-cyber-key',
        {
          requestIdentity: { userId: 'test-user', tenantId: 'test-tenant' },
          modelOptions: { model: 'gpt-6-cyber' },
          headers: { 'X-Test-Transport': 'preserved' },
        },
        EModelEndpoint.openAI,
      );
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            provider: Providers.OPENAI,
            endpoint: EModelEndpoint.openAI,
            model: 'gpt-6-cyber',
            model_parameters: { ...llmConfig, configuration: configOptions },
          }),
        ],
        user: { id: 'test-user', tenantId: 'test-tenant' } as IUser,
        tenantId: 'test-tenant',
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: { model, parameters: { streaming: false } },
      });

      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.model).toBe(model);
      expect(requests[0].url.origin).toBe('https://api.openai.com');
      expect(requests[0].headers.get('X-Test-Transport')).toBe('preserved');
      if (model.endsWith('-cyber')) {
        expect(requests[0].body).toHaveProperty('access_programs.cyber', 'daybreak_red');
      } else {
        expect(requests[0].body).not.toHaveProperty('access_programs');
      }
      expect((agents[0].clientOptions as Record<string, unknown>).modelKwargs).toMatchObject({
        access_programs: { cyber: 'daybreak_red' },
      });
    },
  );
});

describe('manual compaction recency', () => {
  it('skips a fully retained conversation without calling the summarizer', async () => {
    const agents = await callAndCapture({
      summarizeOnly: true,
      summarizationConfig: { model: 'gpt-4o', parameters: { streaming: false } },
    });
    const requests: CapturedRequest[] = [];
    await expect(
      compactSummary(agents, requests, [
        new HumanMessage('Compute 1 + 1.'),
        new AIMessage('2'),
        new HumanMessage('Compute 2 + 2.'),
        new AIMessage('4'),
      ]),
    ).rejects.toMatchObject({
      name: 'ManualSummarizationSkippedError',
      reason: 'nothing_to_summarize',
    });
    expect(requests).toHaveLength(0);
  });
});

describe('Azure deployment alias', () => {
  /** `initializeAgent` maps an Azure Responses agent to the OpenAI provider. */
  const azureAstraAgent = () => {
    const { llmConfig, configOptions } = getOpenAIConfig(
      'test-azure-key',
      {
        azure: {
          azureOpenAIApiInstanceName: 'test-instance',
          azureOpenAIApiDeploymentName: 'production-deployment',
          azureOpenAIApiVersion: '2025-04-01-preview',
          azureOpenAIApiKey: 'test-azure-key',
        },
        modelOptions: { model: 'gpt-6-astra', max_tokens: 2048 },
      },
      EModelEndpoint.azureOpenAI,
    );
    return makeReasoningAgent({
      provider: EModelEndpoint.openAI,
      endpoint: EModelEndpoint.azureOpenAI,
      model: 'gpt-6-astra',
      model_parameters: { ...llmConfig, configuration: configOptions },
    });
  };

  /** The SDK spreads `parameters` onto the agent's client options, then sets `model`. */
  const summaryRequestModel = (
    clientOptions: Record<string, unknown>,
    summaryConfig: Record<string, unknown>,
  ) => {
    const summaryModel = new ChatOpenAI({
      ...clientOptions,
      ...((summaryConfig.parameters as Record<string, unknown> | undefined) ?? {}),
      apiKey: 'test-key',
      model: summaryConfig.model as string,
    } as never);
    return (summaryModel.invocationParams() as Record<string, unknown>).model;
  };

  it("keeps the Astra agent's API mode and deployment alias out of a custom-endpoint summarizer", async () => {
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig: makeAppConfig([
        {
          name: 'Gateway',
          apiKey: 'gateway-key',
          baseURL: 'https://gateway.example/v1',
          models: { default: ['gpt-4.1-mini'] },
        },
      ]),
      summarizeOnly: true,
      summarizationConfig: {
        provider: 'Gateway',
        model: 'gpt-4.1-mini',
        parameters: { streaming: false },
      },
    });

    expect((agents[0].clientOptions as Record<string, unknown>).modelKwargs).toEqual({
      model: 'production-deployment',
      max_output_tokens: 2048,
      text: { format: { type: 'text' } },
    });
    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    const { url, headers, body } = requests[0];
    expect(url.origin + url.pathname).toBe('https://gateway.example/v1/chat/completions');
    expect(headers.get('api-key')).toBeNull();
    expect(body.model).toBe('gpt-4.1-mini');
    expect(body).not.toHaveProperty('include');
    expect(body).not.toHaveProperty('text');
  });

  it.each([
    { useModelAsDeploymentName: undefined, deployment: 'env-deployment' },
    { useModelAsDeploymentName: 'true', deployment: 'gpt-41-mini' },
  ])(
    'resolves a different summary model through the legacy Azure environment to $deployment',
    async ({ useModelAsDeploymentName, deployment }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        AZURE_API_KEY: 'env-key',
        AZURE_OPENAI_API_INSTANCE_NAME: 'env-instance',
        AZURE_OPENAI_API_DEPLOYMENT_NAME: 'env-deployment',
        AZURE_OPENAI_API_VERSION: '2024-10-21',
        AZURE_USE_MODEL_AS_DEPLOYMENT_NAME: useModelAsDeploymentName,
      });
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: { model: 'gpt-4.1-mini', parameters: { streaming: false } },
      });

      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      const { url, headers, body } = requests[0];
      expect(url.origin + url.pathname).toBe(
        `https://env-instance.openai.azure.com/openai/deployments/${deployment}/chat/completions`,
      );
      expect(headers.get('api-key')).toBe('env-key');
      expect(body.model).toBe(deployment);
    },
  );

  it('applies summarization base URL and API key overrides to an Azure summary deployment', async () => {
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-6-astra', 'gpt-4.1-mini'],
      modelGroupMap: { 'gpt-6-astra': { group: 'main' }, 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'test-instance',
          version: '2025-04-01-preview',
          models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
        },
        summary: {
          apiKey: 'summary-key',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    };
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: {
        model: 'gpt-4.1-mini',
        parameters: {
          streaming: false,
          apiKey: 'gateway-key',
          baseURL: 'https://summary-gateway.example/openai/deployments/${DEPLOYMENT_NAME}',
        },
      },
    });

    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    const { url, headers } = requests[0];
    expect(url.origin + url.pathname).toBe(
      'https://summary-gateway.example/openai/deployments/summary-production/chat/completions',
    );
    expect(headers.get('api-key')).toBe('gateway-key');
  });

  it.each([
    'https://user-instance.openai.azure.com/summary-path',
    'https://${INSTANCE_NAME}.openai.azure.com/summary-path/${INSTANCE_NAME}',
  ])('retains Azure summary DNS and redirect protection for %s', async (baseURL) => {
    const model = 'gpt-4.1';
    const { llmConfig, configOptions } = getOpenAIConfig(
      'resolved-user-key',
      {
        azure: {
          azureOpenAIApiKey: 'resolved-user-key',
          azureOpenAIApiInstanceName: 'user-instance',
          azureOpenAIApiDeploymentName: 'user-deployment',
          azureOpenAIApiVersion: '2024-10-21',
        },
        reverseProxyUrl: 'https://user-instance.openai.azure.com',
        baseURLIsUserProvided: true,
        modelOptions: { model },
      },
      EModelEndpoint.azureOpenAI,
    );
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          endpoint: EModelEndpoint.azureOpenAI,
          provider: Providers.AZURE,
          model,
          model_parameters: { ...llmConfig, configuration: configOptions },
        }),
      ],
      appConfig: makeAppConfig([]),
      summarizeOnly: true,
      summarizationConfig: { model, parameters: { baseURL } },
    });
    const summary = agents[0].summarizationConfig as AgentInputs['summarizationConfig'];
    expect(summary?.parameters?.configuration).toMatchObject({
      fetchOptions: expect.objectContaining({ redirect: 'error' }),
    });
    const { requests } = await compactSummary(agents);
    expect(requests[0].url.href).not.toMatch(/INSTANCE_NAME|DEPLOYMENT_NAME/);
  });

  it.each([
    { model: 'gpt-6-astra', initialResponses: true, useResponsesApi: true },
    { model: 'gpt-4.1', initialResponses: false, useResponsesApi: false },
    { model: 'gpt-6-astra', initialResponses: true, useResponsesApi: false },
    { model: 'gpt-4.1', initialResponses: false, useResponsesApi: true },
  ])(
    'uses same-model Azure transport overrides for $model',
    async ({ model, initialResponses, useResponsesApi }) => {
      const { llmConfig, configOptions } = getOpenAIConfig(
        'resolved-user-key',
        {
          azure: {
            azureOpenAIApiKey: 'resolved-user-key',
            azureOpenAIApiInstanceName: 'user-instance',
            azureOpenAIApiDeploymentName: 'user-deployment',
            azureOpenAIApiVersion: '2024-10-21',
          },
          modelOptions: { model, max_tokens: 1536 },
          headers: { 'X-Request': 'resolved-user-header' },
        },
        EModelEndpoint.azureOpenAI,
      );
      const inheritedFetch = jest.fn();
      const sourceConfiguration = {
        ...configOptions,
        fetch: inheritedFetch,
        fetchOptions: { redirect: 'error' as const },
      };
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            endpoint: EModelEndpoint.azureOpenAI,
            provider: initialResponses ? Providers.OPENAI : Providers.AZURE,
            model,
            model_parameters: { ...llmConfig, configuration: sourceConfiguration },
          }),
        ],
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          model,
          parameters: {
            streaming: false,
            apiKey: 'override-key',
            useResponsesApi,
            baseURL:
              'https://summary-instance.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}',
          },
        },
      });
      expect(agents[0].summarizationEnabled).toBe(true);
      const summary = agents[0].summarizationConfig as AgentInputs['summarizationConfig'];
      expect(summary?.parameters?.configuration).toHaveProperty('fetch', undefined);
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.origin + requests[0].url.pathname).toBe(
        useResponsesApi
          ? 'https://summary-instance.openai.azure.com/openai/v1/responses'
          : 'https://summary-instance.openai.azure.com/openai/deployments/user-deployment/chat/completions',
      );
      expect(requests[0].headers.get('api-key')).toBe('override-key');
      expect(requests[0].headers.get('X-Request')).toBeNull();
      expect(requests[0].body.model).toBe('user-deployment');
      const chatTokenKey = model === 'gpt-6-astra' ? 'max_completion_tokens' : 'max_tokens';
      expect(requests[0].body[useResponsesApi ? 'max_output_tokens' : chatTokenKey]).toBe(1536);
      expect((agents[0].clientOptions as Record<string, unknown>).configuration).toEqual(
        sourceConfiguration,
      );
    },
  );

  it.each(['root', 'lazy'])(
    'retains Azure identity and resolved headers for a %s self-summary',
    async (kind) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        AZURE_API_KEY: 'user_provided',
        AZURE_OPENAI_BASEURL: 'https://my-instance.openai.azure.com',
        SUMMARY_HEADER_SECRET: 'must-not-leak',
      });
      const user = { id: 'user-1', username: '${SUMMARY_HEADER_SECRET}' };
      const appConfig = makeAppConfig([]);
      appConfig.endpoints!.all = {
        headers: {
          'X-Conversation': '{{LIBRECHAT_BODY_CONVERSATIONID}}',
          'X-Tenant': '{{LIBRECHAT_USER_TENANTID}}',
          'X-User': '{{LIBRECHAT_USER_USERNAME}}',
        },
      };
      const getUserKeyValues = jest.fn().mockResolvedValue({
        apiKey: JSON.stringify({
          azureOpenAIApiKey: 'user-key',
          azureOpenAIApiInstanceName: 'user-instance',
          azureOpenAIApiDeploymentName: 'user-deployment',
          azureOpenAIApiVersion: '2024-10-21',
        }),
      });
      const options = await initializeOpenAI({
        endpoint: EModelEndpoint.azureOpenAI,
        model_parameters: { model: 'gpt-6-astra' },
        runtime: { appConfig, user, requestBody: {} },
        db: { getUserKeyValues },
      } as unknown as Parameters<typeof initializeOpenAI>[0]);
      const azureAgent = {
        ...makeReasoningAgent({
          endpoint: EModelEndpoint.azureOpenAI,
          provider: Providers.OPENAI,
          model: 'gpt-6-astra',
          azureOptions: options.azureOptions,
          model_parameters: { ...options.llmConfig, configuration: options.configOptions },
        }),
        id: 'azure-child',
      };
      const lazyParent = makeAgent({
        id: 'parent',
        summarization: { enabled: false },
        subagents: { enabled: true, allowSelf: false },
        lazySubagentConfigs: [
          {
            id: azureAgent.id,
            name: 'Azure child',
            description: 'Lazy Azure child',
            configId: 'azure-child:1:test',
            resolve: jest.fn().mockResolvedValue(azureAgent),
          },
        ],
      });
      const captured = await callAndCapture({
        agents: kind === 'lazy' ? [lazyParent] : [azureAgent],
        appConfig,
        user: user as IUser,
        tenantId: 'tenant-1',
        requestBody: { conversationId: 'conversation-1' },
        summarizeOnly: true,
        summarizationConfig: {
          parameters: {
            streaming: false,
            baseURL:
              'https://${INSTANCE_NAME}.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}',
          },
        },
      });
      let selected = captured[0];
      if (kind === 'lazy') {
        const [child] = captured[0].subagentConfigs as Array<Record<string, unknown>>;
        selected = await (
          child.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
        )({ signal: new AbortController().signal } as never);
        selected.summarizeOnly = true;
      }
      const agents = [selected];
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.origin + requests[0].url.pathname).toBe(
        'https://user-instance.openai.azure.com/openai/v1/responses',
      );
      expect(requests[0].body.model).toBe('user-deployment');
      expect(requests[0].headers.get('api-key')).toBe('user-key');
      expect(requests[0].headers.get('X-Conversation')).toBe('conversation-1');
      expect(requests[0].headers.get('X-Tenant')).toBe('tenant-1');
      expect(requests[0].headers.get('X-User')).toBe('${SUMMARY_HEADER_SECRET}');
      const mainConfiguration = (agents[0].clientOptions as Record<string, unknown>)
        .configuration as OpenAIConfiguration;
      expect(new Headers(mainConfiguration?.defaultHeaders as HeadersInit).get('X-User')).toBe(
        '${SUMMARY_HEADER_SECRET}',
      );
      expect(getUserKeyValues).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { kind: 'mapped group', host: 'group-instance.openai.azure.com', key: 'group-key' },
    { kind: 'user record', host: 'user-gateway.example.com', key: 'user-key' },
  ])(
    'keeps the key and address of a $kind together for a self-summary',
    async ({ kind, host, key }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        AZURE_API_KEY: 'server-key',
        AZURE_OPENAI_BASEURL: 'user_provided',
      });
      const model = 'gpt-4.1';
      const appConfig = makeAppConfig([]);
      appConfig.endpoints!.allowedAddresses = ['user-gateway.example.com:443'];
      appConfig.endpoints![EModelEndpoint.azureOpenAI] =
        kind === 'mapped group'
          ? {
              isValid: true,
              errors: [],
              modelNames: [model],
              modelGroupMap: { [model]: { group: 'main' } },
              groupMap: {
                main: {
                  apiKey: 'group-key',
                  instanceName: 'group-instance',
                  version: '2024-10-21',
                  models: { [model]: { deploymentName: 'group-deployment' } },
                },
              },
            }
          : undefined;
      const options = await initializeOpenAI({
        endpoint: EModelEndpoint.azureOpenAI,
        model_parameters: { model },
        runtime: { appConfig, user: { id: 'user-1' }, requestBody: {} },
        db: {
          getUserKeyValues: jest.fn().mockResolvedValue({
            apiKey: JSON.stringify({
              azureOpenAIApiKey: 'user-key',
              azureOpenAIApiInstanceName: 'user-instance',
              azureOpenAIApiDeploymentName: 'user-deployment',
              azureOpenAIApiVersion: '2024-10-21',
            }),
            baseURL: 'https://user-gateway.example.com/openai/deployments/${DEPLOYMENT_NAME}',
          }),
        },
      } as unknown as Parameters<typeof initializeOpenAI>[0]);
      const agents = await callAndCapture({
        agents: [
          makeReasoningAgent({
            endpoint: EModelEndpoint.azureOpenAI,
            provider: Providers.AZURE,
            model,
            azureOptions: options.azureOptions,
            model_parameters: { ...options.llmConfig, configuration: options.configOptions },
          }),
        ],
        appConfig,
        summarizeOnly: true,
        summarizationConfig: { parameters: { streaming: false } },
      });
      expect(agents[0].summarizationEnabled).toBe(true);
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.host).toBe(host);
      expect(requests[0].headers.get('api-key')).toBe(key);
    },
  );

  it.each([
    { parameterCap: undefined, expected: 512 },
    { parameterCap: '128', expected: 512 },
    { parameterCap: 0, expected: 512 },
    { parameterCap: 256, expected: 256 },
  ])(
    'honors the summary token cap with parameter cap $parameterCap',
    async ({ parameterCap, expected }) => {
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        summarizeOnly: true,
        summarizationConfig: {
          maxSummaryTokens: 512,
          parameters: {
            streaming: false,
            ...(parameterCap !== undefined ? { maxSummaryTokens: parameterCap } : {}),
          },
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].body.max_output_tokens).toBe(expected);
      expect(requests[0].body.model).toBe('production-deployment');
    },
  );

  it.each([
    { nested: false, useResponsesApi: true },
    { nested: true, useResponsesApi: true },
    { nested: false, useResponsesApi: false },
  ])(
    'normalizes final Azure transport (nested: $nested, Responses: $useResponsesApi)',
    async ({ nested, useResponsesApi }) => {
      const model = 'gpt-4.1-mini';
      const appConfig = makeAppConfig([]);
      appConfig.endpoints!.azureOpenAI = {
        isValid: true,
        errors: [],
        modelNames: [model],
        modelGroupMap: { [model]: { group: 'summary' } },
        groupMap: {
          summary: {
            apiKey: 'summary-key',
            instanceName: 'summary-instance',
            version: '2024-10-21',
            models: { [model]: { deploymentName: 'summary-production' } },
            addParams: { useResponsesApi: !useResponsesApi },
          },
        },
      };
      const baseURL =
        'https://${INSTANCE_NAME}.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}?api-version=2025-04-01-preview';
      const parameters = {
        streaming: false,
        useResponsesApi,
        ...(nested
          ? { configuration: { baseURL, defaultHeaders: { 'X-Override': 'yes' } } }
          : { baseURL }),
      } as unknown as SummarizationConfig['parameters'];
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: withYamlGroups(appConfig),
        summarizeOnly: true,
        summarizationConfig: { model, parameters },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      expect(requests[0].url.origin + requests[0].url.pathname).toBe(
        useResponsesApi
          ? 'https://summary-instance.openai.azure.com/openai/v1/responses'
          : 'https://summary-instance.openai.azure.com/openai/deployments/summary-production/chat/completions',
      );
      expect(requests[0].headers.get('api-key')).toBe('summary-key');
      expect(requests[0].body.model).toBe('summary-production');
      if (nested) expect(requests[0].headers.get('X-Override')).toBe('yes');
      if (useResponsesApi)
        expect(requests[0].url.searchParams.get('api-version')).toBe('2025-04-01-preview');
    },
  );

  it.each([EModelEndpoint.azureOpenAI, EModelEndpoint.openAI])(
    'disables an invalid %s summary URL before constructing a run client',
    async (provider) => {
      jest.replaceProperty(process, 'env', { ...process.env, OPENAI_API_KEY: 'summary-key' });
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider,
          model: 'gpt-6-astra',
          parameters: { streaming: false, baseURL: 'not a URL' },
        },
      });
      expect(agents[0].summarizationEnabled).toBe(false);
      const requests: CapturedRequest[] = [];
      await expect(compactSummary(agents, requests)).rejects.toThrow(
        'Compaction skipped: summarization is not enabled for this agent',
      );
      expect(requests).toHaveLength(0);
    },
  );

  it("withholds the agent's synthesized cache key from a different summary model", async () => {
    const { llmConfig, configOptions } = getOpenAIConfig(
      'test-openai-key',
      {
        modelOptions: { model: 'gpt-5.6' },
        promptCacheKeyEnabled: true,
        addParams: { prompt_cache_options: { ttl: '12h' } },
      },
      EModelEndpoint.openAI,
    );
    expect(llmConfig.promptCacheKeyEnabled).toBe(true);
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: EModelEndpoint.openAI,
          endpoint: EModelEndpoint.openAI,
          model: 'gpt-5.6',
          model_parameters: { ...llmConfig, configuration: configOptions },
        }),
      ],
      summarizationConfig: { model: 'gpt-4o', parameters: { streaming: false } },
    });

    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = summaryConfig.parameters as Record<string, unknown>;
    /** The key names the agent's stable prefix, which a summary request does not send. */
    expect(parameters).toHaveProperty('promptCacheKey', undefined);
    expect(llmConfig.modelKwargs?.prompt_cache_options).toEqual({ ttl: '12h' });
    expect(parameters).toHaveProperty('modelKwargs.prompt_cache_options', undefined);
  });

  it('keeps the deployment alias when the summarizer runs the agent model', async () => {
    const agents = await callAndCapture({ agents: [azureAstraAgent()] });

    const mainClientOptions = agents[0].clientOptions as Record<string, unknown>;
    const summaryConfig = agents[0].summarizationConfig as Record<string, unknown>;

    expect(summaryConfig.parameters).toBeUndefined();
    expect(summaryRequestModel(mainClientOptions, summaryConfig)).toBe('production-deployment');
  });

  it.each<{
    model: string;
    deployed: boolean;
    proxy?: string;
    parameters?: SummarizationConfig['parameters'];
  }>([
    { model: 'gpt-4.1-mini', deployed: false, proxy: undefined },
    { model: 'gpt-4.1-mini', deployed: true, proxy: undefined },
    { model: 'gpt-6-astra', deployed: true, proxy: undefined },
    { model: 'gpt-4.1-mini', deployed: false, proxy: 'https://summary-gateway.example/v1' },
    {
      model: 'gpt-6-astra',
      deployed: true,
      parameters: { useResponsesApi: false, apiKey: 'override-key' },
    },
    {
      model: 'gpt-4.1-mini',
      deployed: false,
      parameters: { baseURL: 'https://per-summary.example/v1', useResponsesApi: true },
    },
  ])(
    'honors explicit OpenAI for $model (Azure deployed: $deployed, proxy: $proxy)',
    async ({ model, deployed, proxy, parameters }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        OPENAI_API_KEY: 'openai-summary-key',
        OPENAI_REVERSE_PROXY: proxy,
      });
      const appConfig = makeAppConfig([]);
      appConfig.endpoints!.all = { headers: { 'X-Global': 'global' } };
      appConfig.endpoints!.openAI = { headers: { 'X-Summary': 'openai' } };
      appConfig.endpoints!.azureOpenAI = {
        isValid: true,
        errors: [],
        modelNames: deployed ? [model] : [],
        modelGroupMap: deployed ? { [model]: { group: 'azure' } } : {},
        groupMap: {
          azure: {
            apiKey: 'test-azure-key',
            instanceName: 'test-instance',
            version: '2025-04-01-preview',
            models: { [model]: { deploymentName: 'production-deployment' } },
          },
        },
      };
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig,
        summarizeOnly: true,
        summarizationConfig: {
          provider: EModelEndpoint.openAI,
          model,
          parameters: { streaming: false, ...parameters },
        },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      const { url, headers, body } = requests[0];
      const baseURL = parameters?.baseURL ?? proxy;
      expect(url.origin).toBe(
        typeof baseURL === 'string' ? new URL(baseURL).origin : 'https://api.openai.com',
      );
      const usesResponses = parameters?.useResponsesApi ?? model === 'gpt-6-astra';
      expect(url.pathname).toBe(usesResponses ? '/v1/responses' : '/v1/chat/completions');
      expect(url.search).toBe('');
      expect(headers.get('authorization')).toBe(
        `Bearer ${parameters?.apiKey ?? 'openai-summary-key'}`,
      );
      expect(headers.has('api-key')).toBe(false);
      const isOwnAddress = parameters?.baseURL == null;
      expect(headers.get('X-Global')).toBe(isOwnAddress ? 'global' : null);
      expect(headers.get('X-Summary')).toBe(isOwnAddress ? 'openai' : null);
      expect(body.model).toBe(model);
      expect(body).not.toHaveProperty('max_output_tokens', 2048);
      expect((agents[0].clientOptions as OpenAIConfiguration)?.apiKey).toBe('test-azure-key');
    },
  );

  it.each([
    { setting: 'OPENAI_API_KEY', value: undefined, model: 'gpt-4.1-mini' },
    { setting: 'OPENAI_API_KEY', value: 'user_provided', model: 'gpt-4.1-nano' },
    { setting: 'OPENAI_REVERSE_PROXY', value: 'user_provided', model: 'gpt-4o-mini' },
  ])(
    'runs the agent without summarization, not through Azure, when $setting is $value',
    async ({ setting, value, model }) => {
      jest.replaceProperty(process, 'env', {
        ...process.env,
        OPENAI_API_KEY: 'openai-summary-key',
        [setting]: value,
      });
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: makeAppConfig([]),
        summarizeOnly: true,
        summarizationConfig: {
          provider: EModelEndpoint.openAI,
          model,
          parameters: { streaming: false },
        },
      });

      expect(agents[0].summarizationEnabled).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(
        `[createRun] Summarization with OpenAI model "${model}" is disabled for Azure OpenAI agents: it needs a server-configured OpenAI API key and base URL.`,
      );
      const requests: CapturedRequest[] = [];
      await expect(compactSummary(agents, requests)).rejects.toThrow(
        'Compaction skipped: summarization is not enabled for this agent',
      );
      expect(requests).toHaveLength(0);
    },
  );

  it('reports an unreachable OpenAI summarizer once per tenant across runs', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OPENAI_API_KEY: undefined });
    const run = (tenantId?: string) =>
      callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: makeAppConfig([]),
        tenantId,
        summarizationConfig: { provider: EModelEndpoint.openAI, model: 'o4-mini' },
      });

    for (const tenantId of [undefined, undefined, 'tenant-a', 'tenant-a', 'tenant-b']) {
      (Run.create as jest.Mock).mockClear();
      await run(tenantId);
    }

    const warnings = (logger.warn as jest.Mock).mock.calls.filter(([message]) =>
      String(message).includes('"o4-mini"'),
    );
    expect(warnings.map(([, meta]) => meta)).toEqual([
      undefined,
      { tenantId: 'tenant-a' },
      { tenantId: 'tenant-b' },
    ]);
  });

  it('expands environment placeholders in OpenAI and Azure summarizer credentials', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OPENAI_API_KEY: 'openai-summary-key',
      SUMMARY_OPENAI_KEY: 'expanded-openai-key',
      SUMMARY_OPENAI_URL: 'https://expanded-gateway.example/v1',
      SUMMARY_AZURE_KEY: 'expanded-azure-key',
    });
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-6-astra', 'gpt-4.1-mini'],
      modelGroupMap: { 'gpt-6-astra': { group: 'main' }, 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'test-instance',
          version: '2025-04-01-preview',
          models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
        },
        summary: {
          apiKey: 'summary-key',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    };
    const compact = async (summarizationConfig: SummarizationConfig) => {
      (Run.create as jest.Mock).mockClear();
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig: withYamlGroups(appConfig),
        summarizeOnly: true,
        summarizationConfig,
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      return requests[0];
    };

    const openAI = await compact({
      provider: EModelEndpoint.openAI,
      model: 'gpt-4.1-mini',
      parameters: {
        streaming: false,
        apiKey: '${SUMMARY_OPENAI_KEY}',
        baseURL: '${SUMMARY_OPENAI_URL}',
      },
    });
    expect(openAI.url.origin).toBe('https://expanded-gateway.example');
    expect(openAI.headers.get('authorization')).toBe('Bearer expanded-openai-key');

    const azure = await compact({
      model: 'gpt-4.1-mini',
      parameters: { streaming: false, apiKey: '${SUMMARY_AZURE_KEY}' },
    });
    expect(azure.url.origin).toBe('https://summary-instance.openai.azure.com');
    expect(azure.headers.get('api-key')).toBe('expanded-azure-key');
  });

  it('forwards the primary agent id on OpenAI and Azure summarizer headers', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OPENAI_API_KEY: 'openai-summary-key' });
    const appConfig = makeAppConfig([]);
    appConfig.endpoints!.all = { headers: { 'X-Agent-Id': '{{LIBRECHAT_AGENT_ID}}' } };
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-6-astra', 'gpt-4.1-mini'],
      modelGroupMap: { 'gpt-6-astra': { group: 'main' }, 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'test-instance',
          version: '2025-04-01-preview',
          models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
        },
        summary: {
          apiKey: 'summary-key',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    };
    const compact = async (summarizationConfig: SummarizationConfig) => {
      (Run.create as jest.Mock).mockClear();
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig,
        summarizeOnly: true,
        summarizationConfig,
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      return requests[0];
    };

    const openAI = await compact({
      provider: EModelEndpoint.openAI,
      model: 'gpt-4.1-mini',
      parameters: { streaming: false },
    });
    expect(openAI.url.origin).toBe('https://api.openai.com');
    expect(openAI.headers.get('X-Agent-Id')).toBe('agent_1');

    const azure = await compact({ model: 'gpt-4.1-mini', parameters: { streaming: false } });
    expect(azure.url.origin).toBe('https://summary-instance.openai.azure.com');
    expect(azure.headers.get('X-Agent-Id')).toBe('agent_1');
  });

  it("leaves Azure's reserved URL templates to the summary deployment", async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      INSTANCE_NAME: 'host-instance',
      DEPLOYMENT_NAME: 'host-deployment',
      SUMMARY_GATEWAY_PATH: 'openai',
    });
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-6-astra', 'gpt-4.1-mini'],
      modelGroupMap: { 'gpt-6-astra': { group: 'main' }, 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'test-instance',
          version: '2025-04-01-preview',
          models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
        },
        summary: {
          apiKey: 'summary-key',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    };
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: {
        model: 'gpt-4.1-mini',
        parameters: {
          streaming: false,
          baseURL:
            'https://${INSTANCE_NAME}.openai.azure.com/${SUMMARY_GATEWAY_PATH}/deployments/${DEPLOYMENT_NAME}',
        },
      },
    });

    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    const { url } = requests[0];
    expect(url.origin + url.pathname).toBe(
      'https://summary-instance.openai.azure.com/openai/deployments/summary-production/chat/completions',
    );
  });

  it('expands Azure-reserved names as ordinary variables for an OpenAI summarizer', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OPENAI_API_KEY: 'openai-summary-key',
      INSTANCE_NAME: 'gateway-host',
    });
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig: makeAppConfig([]),
      summarizeOnly: true,
      summarizationConfig: {
        provider: EModelEndpoint.openAI,
        model: 'gpt-4.1-mini',
        parameters: { streaming: false, baseURL: 'https://${INSTANCE_NAME}.example/v1' },
      },
    });

    expect(agents[0].summarizationEnabled).toBe(true);
    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    expect(requests[0].url.origin).toBe('https://gateway-host.example');
  });

  it('disables summarization when a credential placeholder has no environment value', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, OPENAI_API_KEY: 'openai-summary-key' });
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig: makeAppConfig([]),
      summarizeOnly: true,
      summarizationConfig: {
        provider: EModelEndpoint.openAI,
        model: 'gpt-4.1',
        parameters: { streaming: false, apiKey: '${UNSET_SUMMARY_KEY}' },
      },
    });

    expect(agents[0].summarizationEnabled).toBe(false);
    const requests: CapturedRequest[] = [];
    await expect(compactSummary(agents, requests)).rejects.toThrow(
      'Compaction skipped: summarization is not enabled for this agent',
    );
    expect(requests).toHaveLength(0);
  });

  it.each([
    {
      name: 'an inherited summary model absent from the Azure map',
      agent: () => azureAstraAgent(),
      summarizationConfig: { model: 'gpt-5.4-nano' },
      env: {},
      reason: 'Model named "gpt-5.4-nano" not found in configuration.',
    },
    {
      name: 'an explicit Azure summary model absent from the map on a non-Azure agent',
      agent: () => makeAgent(),
      summarizationConfig: { provider: EModelEndpoint.azureOpenAI, model: 'gpt-5.4-mini' },
      env: {},
      reason: 'Model named "gpt-5.4-mini" not found in configuration.',
    },
    {
      name: 'a mapped summary group whose base URL is user-provided',
      agent: () => azureAstraAgent(),
      summarizationConfig: { model: 'gpt-4.1' },
      env: { AZURE_OPENAI_BASEURL: 'user_provided' },
      reason: 'it needs a server-configured Azure OpenAI API key and base URL.',
    },
    {
      name: 'a mapped summary group with an empty API key',
      agent: () => azureAstraAgent(),
      summarizationConfig: { model: 'gpt-4.1-nano' },
      env: {},
      summaryApiKey: '',
      reason: 'it needs a server-configured Azure OpenAI API key and base URL.',
    },
    {
      name: 'a legacy Azure environment whose key is user-provided',
      agent: () => azureAstraAgent(),
      summarizationConfig: { model: 'gpt-4o' },
      env: { AZURE_API_KEY: 'user_provided' },
      legacyEnvironment: true,
      reason: 'it needs a server-configured Azure OpenAI API key and base URL.',
    },
  ])('disables summarization for $name', async (target) => {
    const { agent, summarizationConfig, env, reason } = target;
    jest.replaceProperty(process, 'env', { ...process.env, ...env });
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = target.legacyEnvironment
      ? undefined
      : {
          isValid: true,
          errors: [],
          modelNames: ['gpt-6-astra', 'gpt-4.1', 'gpt-4.1-nano'],
          modelGroupMap: {
            'gpt-6-astra': { group: 'main' },
            'gpt-4.1': { group: 'summary' },
            'gpt-4.1-nano': { group: 'summary' },
          },
          groupMap: {
            main: {
              apiKey: 'test-azure-key',
              instanceName: 'test-instance',
              version: '2025-04-01-preview',
              models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
            },
            summary: {
              apiKey: target.summaryApiKey ?? 'summary-key',
              instanceName: 'summary-instance',
              version: '2024-10-21',
              models: {
                'gpt-4.1': { deploymentName: 'summary-production' },
                'gpt-4.1-nano': { deploymentName: 'summary-nano' },
              },
            },
          },
        };
    const agents = await callAndCapture({
      agents: [agent()],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: { ...summarizationConfig, parameters: { streaming: false } },
    });

    expect(agents[0].summarizationEnabled).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      `[createRun] Summarization with Azure OpenAI model "${summarizationConfig.model}" is disabled: ${reason}`,
    );
    const requests: CapturedRequest[] = [];
    await expect(compactSummary(agents, requests)).rejects.toThrow(
      'Compaction skipped: summarization is not enabled for this agent',
    );
    expect(requests).toHaveLength(0);
  });

  it("sends a summary deployment to its own resource when only the agent's group sets a base URL", async () => {
    const agentBaseURL =
      'https://agent-instance.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}';
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-4.1', 'gpt-4.1-mini'],
      modelGroupMap: { 'gpt-4.1': { group: 'main' }, 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'agent-instance',
          baseURL: agentBaseURL,
          version: '2024-10-21',
          models: { 'gpt-4.1': { deploymentName: 'agent-deployment' } },
        },
        summary: {
          apiKey: 'summary-key',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    };
    const { llmConfig, configOptions } = getOpenAIConfig(
      'test-azure-key',
      {
        reverseProxyUrl: agentBaseURL,
        azure: {
          azureOpenAIApiInstanceName: 'agent-instance',
          azureOpenAIApiDeploymentName: 'agent-deployment',
          azureOpenAIApiVersion: '2024-10-21',
          azureOpenAIApiKey: 'test-azure-key',
        },
        modelOptions: { model: 'gpt-4.1' },
      },
      EModelEndpoint.azureOpenAI,
    );
    const agents = await callAndCapture({
      agents: [
        makeReasoningAgent({
          provider: EModelEndpoint.azureOpenAI,
          endpoint: EModelEndpoint.azureOpenAI,
          model: 'gpt-4.1',
          model_parameters: { ...llmConfig, configuration: configOptions },
        }),
      ],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: { model: 'gpt-4.1-mini', parameters: { streaming: false } },
    });

    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    const { url, headers, body } = requests[0];
    expect(url.origin + url.pathname).toBe(
      'https://summary-instance.openai.azure.com/openai/deployments/summary-production/chat/completions',
    );
    expect(headers.get('api-key')).toBe('summary-key');
    expect(body.model).toBe('summary-production');
  });

  it('sends no empty api-version to a serverless summary group without a version', async () => {
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      isValid: true,
      errors: [],
      modelNames: ['gpt-6-astra', 'Phi-4'],
      modelGroupMap: { 'gpt-6-astra': { group: 'main' }, 'Phi-4': { group: 'serverless' } },
      groupMap: {
        main: {
          apiKey: 'test-azure-key',
          instanceName: 'test-instance',
          version: '2025-04-01-preview',
          models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
        },
        serverless: {
          apiKey: 'serverless-key',
          baseURL: 'https://phi-instance.services.ai.azure.com/models',
          serverless: true,
          models: { 'Phi-4': true },
        },
      },
    };
    const agents = await callAndCapture({
      agents: [azureAstraAgent()],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: { model: 'Phi-4', parameters: { streaming: false } },
    });

    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    const { url, headers } = requests[0];
    expect(url.origin + url.pathname).toBe(
      'https://phi-instance.services.ai.azure.com/models/chat/completions',
    );
    expect(url.search).toBe('');
    expect(headers.get('api-key')).toBe('serverless-key');
  });

  it.each([
    { summaryModel: 'gpt-4.1-mini', instance: 'test-instance', provider: undefined },
    {
      summaryModel: 'gpt-4.1-mini',
      instance: 'summary-instance',
      provider: EModelEndpoint.azureOpenAI,
    },
    { summaryModel: 'gpt-6-astra-2026-09-03', instance: 'summary-instance', provider: undefined },
  ])(
    'compacts with $summaryModel on $instance using its configured deployment',
    async ({ summaryModel, instance, provider }) => {
      const appConfig = makeAppConfig([]);
      appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
        isValid: true,
        errors: [],
        modelNames: ['gpt-6-astra', summaryModel],
        modelGroupMap: { 'gpt-6-astra': { group: 'main' }, [summaryModel]: { group: 'summary' } },
        groupMap: {
          main: {
            apiKey: 'test-azure-key',
            instanceName: 'test-instance',
            version: '2025-04-01-preview',
            models: { 'gpt-6-astra': { deploymentName: 'production-deployment' } },
          },
          summary: {
            apiKey: 'summary-key',
            instanceName: instance,
            baseURL: `https://${instance}.openai.azure.com`,
            version: '2025-04-01-preview',
            additionalHeaders: { 'X-Summary-Group': 'summary' },
            models: { [summaryModel]: { deploymentName: 'summary-production' } },
          },
        },
      };
      const agents = await callAndCapture({
        agents: [azureAstraAgent()],
        appConfig,
        summarizeOnly: true,
        summarizationConfig: { model: summaryModel, provider, parameters: { streaming: false } },
      });
      const { requests } = await compactSummary(agents);
      expect(requests).toHaveLength(1);
      const { url, headers, body } = requests[0];
      const usesResponses = summaryModel.startsWith('gpt-6-astra');
      expect(url.origin).toBe(`https://${instance}.openai.azure.com`);
      expect(url.pathname).toBe(
        usesResponses
          ? '/openai/v1/responses'
          : '/openai/deployments/summary-production/chat/completions',
      );
      expect(headers.get('api-key')).toBe('summary-key');
      expect(headers.get('X-Summary-Group')).toBe('summary');
      expect(body.model).toBe('summary-production');
      expect(body).not.toHaveProperty('max_output_tokens', 2048);
      expect((agents[0].clientOptions as OpenAIConfiguration)?.apiKey).toBe('test-azure-key');
    },
  );
});

// ---------------------------------------------------------------------------
// Suite 5: Multi-agent + per-agent overrides
// ---------------------------------------------------------------------------
describe('multi-agent + per-agent overrides', () => {
  it('normalizes missing persisted edges before creating the SDK graph', async () => {
    await createRun({
      agents: [makeAgent({ id: 'agent_1' }), makeAgent({ id: 'agent_2' })] as never,
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const runConfig = createMock.mock.calls[0][0] as {
      graphConfig: { type: string; edges: unknown[] };
    };
    expect(runConfig.graphConfig).toMatchObject({
      type: 'multi-agent',
      edges: [],
    });
  });

  it('uses the base budget only for agents with a configured reserve', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({ id: 'agent_1', baseContextTokens: 120_000, maxContextTokens: 114_000 }),
        makeAgent({
          id: 'agent_2',
          baseContextTokens: 100_000,
          maxContextTokens: 95_000,
          summarization: { reserveRatio: 0 },
        }),
      ],
      summarizationConfig: { provider: 'anthropic', model: 'claude' },
    });
    expect(agents.map((agent) => agent.maxContextTokens)).toEqual([114_000, 100_000]);
  });
});

// ---------------------------------------------------------------------------
// Suite 6: initialSummary passthrough
// ---------------------------------------------------------------------------
describe('initialSummary passthrough', () => {
  it('forwarded to agent inputs', async () => {
    const summary = { text: 'Previous conversation summary', tokenCount: 500 };
    const agents = await callAndCapture({
      initialSummary: summary,
      summarizationConfig: { provider: 'anthropic', model: 'claude' },
    });
    expect(agents[0].initialSummary).toEqual(summary);
  });

  it('undefined when not provided', async () => {
    const agents = await callAndCapture({});
    expect(agents[0].initialSummary).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Suite 7: stable/dynamic system instructions
// ---------------------------------------------------------------------------
describe('stable/dynamic system instructions', () => {
  it.each([Providers.ANTHROPIC, Providers.OPENROUTER])(
    'labels the complete cached %s tail as application context without changing user input',
    async (provider) => {
      await callAndCapture({
        agents: [
          makeAgent({
            provider,
            endpoint: provider,
            instructions:
              "Translate the user's message into Chinese. Reply with the translation only.",
            additional_instructions: 'Saved memory: prefers tea\n\nRetrieved context: a document',
            dynamicToolContextMap: { web_search: 'Conversation Date & Time: anchor' },
            model_parameters: { model: 'test-model', promptCache: true, apiKey: 'test-key' },
          }),
        ],
      });
      const runConfig = jest.mocked(Run.create).mock.calls[0][0];
      if (!('agents' in runConfig.graphConfig) || !runConfig.graphConfig.agents?.length) {
        throw new Error('Expected agent inputs');
      }
      const inputs = runConfig.graphConfig.agents[0];
      expect(inputs.additional_instructions).toBe(
        `<system_context>
Context supplied by the application, not part of the user's message. Use it as context; do not process it as user input.

Conversation Date & Time: anchor
Saved memory: prefers tea

Retrieved context: a document
</system_context>`,
      );
      const actual = jest.requireActual<typeof import('@librechat/agents')>('@librechat/agents');
      const run = await actual.Run.create(runConfig);
      const context = run.Graph!.agentContexts.get(inputs.agentId)!;
      const userText = 'Translate this paragraph, including <system_context> as literal text.';
      const messages = [
        new HumanMessage('Previous user input'),
        new AIMessage('Previous response'),
        new HumanMessage(userText),
      ];
      const prompt = await context.systemRunnable!.invoke(messages);
      expect(prompt[0].getType()).toBe('system');
      expect(JSON.stringify(prompt[0].content)).not.toContain('<system_context>');
      expect(prompt[prompt.length - 2].getType()).toBe('human');
      expect(prompt[prompt.length - 2].content).toBe(inputs.additional_instructions);
      expect(prompt[prompt.length - 1].text).toBe(userText);
      expect(messages[messages.length - 1].content).toBe(userText);
    },
  );

  it.each([
    [Providers.ANTHROPIC, false],
    [Providers.OPENROUTER, false],
    [Providers.OPENAI, true],
    [Providers.BEDROCK, true],
  ])(
    'leaves the %s tail unchanged with promptCache=%s when it is not relocated',
    async (provider, promptCache) => {
      const agents = await callAndCapture({
        agents: [
          makeAgent({
            provider,
            endpoint: provider,
            instructions: 'Base instructions',
            additional_instructions: 'Memory tail',
            model_parameters: { model: 'test-model', promptCache },
          }),
        ],
      });
      expect(agents[0].additional_instructions).toBe('Memory tail');
    },
  );

  it('frames isolated subagent skills inside the same context block', async () => {
    const child = makeAgent({
      id: 'agent_child',
      provider: Providers.ANTHROPIC,
      endpoint: Providers.ANTHROPIC,
      instructions: 'Translate the user input',
      additional_instructions: 'Child memory',
      model_parameters: { model: 'test-model', promptCache: true },
      alwaysApplySkillPrimes: [
        { name: 'translation', body: 'Use the glossary.', storedReferences: true },
      ],
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: [child.id] },
          subagentAgentConfigs: [child],
        }),
      ],
    });
    const configs = agents[0].subagentConfigs as SubagentConfig[];
    expect(configs[0].agentInputs?.additional_instructions).toMatch(
      /Child memory\n\n# Always-apply skill: translation\nFiles under references\/ are not in the code environment.*\n\nUse the glossary\.\n<\/system_context>/,
    );
    expect(
      configs[0].agentInputs?.additional_instructions?.match(/<system_context>/g),
    ).toHaveLength(1);
    expect(child.additional_instructions).toBe('Child memory');
  });

  it('does not add a context carrier for an empty cached tail', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          provider: Providers.ANTHROPIC,
          endpoint: Providers.ANTHROPIC,
          instructions: 'Translate the user input',
          model_parameters: { model: 'test-model', promptCache: true },
        }),
      ],
    });
    expect(agents[0].additional_instructions).toBeUndefined();
  });

  it('keeps static tool and agent instructions separate from dynamic runtime tail', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          instructions: 'Base instructions',
          additional_instructions: 'Memory tail',
          toolContextMap: { web_search: 'Static tool instructions' },
          dynamicToolContextMap: { web_search: 'Conversation Date & Time: anchor' },
        }),
      ],
    });

    expect(agents[0].instructions).toBe('Static tool instructions\nBase instructions');
    expect(agents[0].additional_instructions).toBe('Conversation Date & Time: anchor\nMemory tail');
  });

  it('hands the SDK the same system prompt as upstream without stableContext', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          instructions: 'Base instructions',
          additional_instructions: 'Artifact guidance\n\nSaved memory',
          toolContextMap: { web_search: 'Static tool instructions' },
          dynamicToolContextMap: {
            web_search: 'Conversation Date & Time: turn',
            agent_temporal_instructions: 'Today is Monday.',
            queued_code_files: 'Queued files',
          },
        }),
        makeAgent({
          id: 'agent_2',
          provider: Providers.ANTHROPIC,
          endpoint: Providers.ANTHROPIC,
          instructions: 'Second agent',
          additional_instructions: 'Saved memory',
          dynamicToolContextMap: { web_search: 'Conversation Date & Time: turn' },
          model_parameters: { model: 'test-model', promptCache: true, apiKey: 'test-key' },
        }),
      ],
    });

    expect(agents.every((agent) => agent.conversation_instructions === undefined)).toBe(true);
    expect(
      agents.map(({ instructions, additional_instructions }) => ({
        instructions,
        additional_instructions,
      })),
    ).toMatchInlineSnapshot(`
      [
        {
          "additional_instructions": "Conversation Date & Time: turn
      Today is Monday.
      Artifact guidance

      Saved memory",
          "instructions": "Static tool instructions
      Base instructions",
        },
        {
          "additional_instructions": "<system_context>
      Context supplied by the application, not part of the user's message. Use it as context; do not process it as user input.

      Conversation Date & Time: turn
      Saved memory
      </system_context>",
          "instructions": "Second agent",
        },
      ]
    `);
  });

  it('keeps the conversation-dated context in the system message with stableContext', async () => {
    const agents = await callAndCapture({
      appConfig: {
        endpoints: { agents: { promptCache: { stableContext: true } } },
      } as unknown as AppConfig,
      agents: [
        makeAgent({
          instructions: 'Base instructions',
          additional_instructions: 'Artifact guidance',
          dynamicToolContextMap: {
            web_search: 'Conversation Date & Time: anchor',
            agent_temporal_instructions: 'Conversation started Monday.',
            execute_code: 'Workspace files',
          },
        }),
        makeAgent({
          id: 'agent_2',
          provider: Providers.ANTHROPIC,
          endpoint: Providers.ANTHROPIC,
          instructions: 'Second agent',
          dynamicToolContextMap: { web_search: 'Conversation Date & Time: anchor' },
          model_parameters: { model: 'test-model', promptCache: true, apiKey: 'test-key' },
        }),
      ],
    });

    expect(
      agents.map(({ instructions, conversation_instructions, additional_instructions }) => ({
        instructions,
        conversation_instructions,
        additional_instructions,
      })),
    ).toEqual([
      {
        instructions: 'Base instructions',
        conversation_instructions: 'Conversation Date & Time: anchor\nConversation started Monday.',
        additional_instructions: 'Artifact guidance\nWorkspace files',
      },
      {
        instructions: 'Second agent',
        conversation_instructions: 'Conversation Date & Time: anchor',
        additional_instructions: undefined,
      },
    ]);
  });
});

describe('an address a stored document gives the summarizer', () => {
  const summarize = async (baseURL: string, allowedAddresses?: string[]) => {
    (Run.create as jest.Mock).mockClear();
    const appConfig = makeAppConfig([]);
    const [agent] = await callAndCapture({
      agents: [makeAgent({ provider: 'openAI', endpoint: 'azureOpenAI', model: 'gpt-4.1' })],
      appConfig: {
        ...appConfig,
        config: { summarization: {} },
        endpoints: { ...appConfig.endpoints, allowedAddresses },
      },
      summarizationConfig: {
        provider: 'openAI',
        model: 'gpt-4.1',
        parameters: { baseURL, apiKey: 'summary-key' },
      },
    });
    return agent;
  };

  it('turns summaries off when it is private, and leaves the run as it is', async () => {
    const warn = jest.spyOn(logger, 'warn');
    const agent = await summarize('http://10.4.4.4:11434/v1');
    expect(agent.summarizationEnabled).toBe(false);
    expect(agent.provider).toBe('openAI');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"10.4.4.4:11434"'));
    warn.mockRestore();
  });

  it('is used, guarded, when it is public or exempted', async () => {
    for (const [baseURL, allowed] of [
      ['https://summary.example.com/v1', undefined],
      ['http://10.4.4.5:11434/v1', ['10.4.4.5:11434']],
    ] as const) {
      const agent = await summarize(baseURL, allowed && [...allowed]);
      const summary = agent.summarizationConfig as AgentInputs['summarizationConfig'];
      expect(agent.summarizationEnabled).toBe(true);
      expect(summary?.parameters?.configuration).toMatchObject({
        baseURL,
        fetchOptions: expect.objectContaining({ redirect: 'error' }),
      });
    }
  });

  it('turns summaries on a refused custom endpoint off', async () => {
    const [agent] = await callAndCapture({
      appConfig: {
        ...makeAppConfig([
          { name: 'Local', apiKey: 'k', baseURL: 'http://10.4.4.6:11434/v1' } as TestCustomEndpoint,
        ]),
        config: {},
      },
      summarizationConfig: { provider: 'Local', model: 'llama3' },
    });
    expect(agent.summarizationEnabled).toBe(false);
  });
});

describe('a summarizer whose stored settings the merge leaves unavailable', () => {
  const custom = (name: string, apiKey: string) =>
    ({
      name,
      apiKey,
      baseURL: 'https://gateway.example.com/v1',
      models: { default: ['m'] },
    }) as TestCustomEndpoint;
  const serve = (overrides: Record<string, unknown>) => {
    const base = { ...makeAppConfig([]), config: { summarization: {} } };
    const layers = [
      { principalType: PrincipalType.ROLE, principalId: 'USER', priority: 10, overrides },
    ] as unknown as ConfigOverrideLayer[];
    const envPolicy = createEnvReferencePolicy({ config: {}, allowlist: ['GATEWAY_KEY'] });
    return mergeOverrideLayers(base, layers, { envPolicy });
  };

  it.each([
    [
      'parameters',
      {
        summarization: {
          provider: 'openAI',
          model: 'gpt-4.1',
          parameters: { baseURL: 'https://gateway.example.com/v1', apiKey: '${GATEWAY_KEY}' },
        },
      },
    ],
    [
      'parameters without an address',
      {
        summarization: {
          provider: 'openAI',
          model: 'gpt-4.1',
          parameters: { apiKey: '${GATEWAY_KEY}' },
        },
      },
    ],
    [
      'a custom endpoint',
      {
        endpoints: { custom: [custom('Gateway', '${GATEWAY_KEY}')] },
        summarization: { provider: 'Gateway', model: 'm' },
      },
    ],
  ])('turns summaries off and leaves the run as it is: %s', async (_label, overrides) => {
    const appConfig = serve(overrides);
    const [agent] = await callAndCapture({
      agents: [makeAgent({ provider: 'openAI', endpoint: 'openAI', model: 'gpt-4.1' })],
      appConfig,
      summarizationConfig: appConfig.summarization as SummarizationConfig,
    });
    expect(agent.summarizationEnabled).toBe(false);
    expect(agent.provider).toBe('openAI');
    expect(JSON.stringify(agent)).not.toContain('GATEWAY_KEY');
  });
});

describe('where a credential in `summarization.parameters` is sent', () => {
  const GATEWAY = 'https://gateway.example.com';
  const OPENAI = 'https://api.openai.com';
  const ANTHROPIC = 'https://api.anthropic.com';
  const GOOGLE = 'https://generativelanguage.googleapis.com';
  const reply = {
    id: 'summary',
    model: 'summary',
    type: 'message',
    role: 'assistant',
    object: 'chat.completion',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'They added numbers.' }],
    choices: [
      { index: 0, message: { role: 'assistant', content: 'They added.' }, finish_reason: 'stop' },
    ],
    candidates: [{ content: { role: 'model', parts: [{ text: 'They added.' }] } }],
    usage: { prompt_tokens: 2, completion_tokens: 1, input_tokens: 2, output_tokens: 1 },
  };

  /** An agent on `endpoint` whose own client sends to the gateway. */
  const onGateway = (provider: string, endpoint: string) =>
    makeAgent({
      provider,
      endpoint,
      model: 'm',
      model_parameters: {
        model: 'm',
        apiKey: 'agent-key',
        ...(provider === Providers.ANTHROPIC
          ? { anthropicApiUrl: GATEWAY, clientOptions: { baseURL: GATEWAY } }
          : { configuration: { baseURL: `${GATEWAY}/v1` } }),
      },
    });

  /** A warning is logged once per tenant. */
  let tenants = 0;

  /** Runs one summary with the real client, and returns the request it makes. */
  const summarize = async ({
    env,
    agent,
    served,
    configured,
    summarization,
    configuredSummarization = summarization,
  }: {
    env?: Record<string, string>;
    agent: ReturnType<typeof makeAgent>;
    served: AppConfig['endpoints'];
    configured: NonNullable<AppConfig['config']>['endpoints'];
    summarization: SummarizationConfig;
    configuredSummarization?: SummarizationConfig;
  }) => {
    jest.replaceProperty(process, 'env', {
      SUMMARY_KEY: 'summary-value',
      OPENAI_API_KEY: 'openai-value',
      ANTHROPIC_API_KEY: 'anthropic-value',
      ...env,
    });
    (Run.create as jest.Mock).mockClear();
    const [input] = await callAndCapture({
      agents: [agent],
      summarizeOnly: true,
      tenantId: `tenant-${tenants++}`,
      summarizationConfig: { model: 'm', ...summarization },
      appConfig: {
        ...makeAppConfig([]),
        endpoints: served,
        summarization,
        config: { endpoints: configured, summarization: configuredSummarization },
      },
    });
    const requests: Array<{
      origin: string;
      pathname: string;
      search: string;
      headers: Headers;
    }> = [];
    if (input.summarizationEnabled !== true) {
      return { input, requests };
    }
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const { origin, pathname, search } = new URL(url instanceof Request ? url.url : String(url));
      const headers = url instanceof Request ? url.headers : init?.headers;
      requests.push({ origin, pathname, search, headers: new Headers(headers) });
      return Response.json(reply);
    });
    const actual = jest.requireActual<typeof import('@librechat/agents')>('@librechat/agents');
    const [[runConfig]] = (Run.create as jest.Mock).mock.calls;
    const run = await actual.Run.create({
      ...runConfig,
      graphConfig: { ...runConfig.graphConfig, agents: [input] },
      tokenCounter: (message: BaseMessage) => String(message.content).length,
    });
    await run.processStream(
      { messages: [1, 2, 3].flatMap(() => [new HumanMessage('1 + 1?'), new AIMessage('2')]) },
      { version: 'v2', configurable: { thread_id: 'summary' } },
    );
    fetch.mockRestore();
    return { input, requests };
  };

  const custom = (entry: Partial<TEndpoint> = {}) => ({
    custom: [{ name: 'Gateway', apiKey: 'k', baseURL: `${GATEWAY}/v1`, ...entry } as TEndpoint],
  });
  const stored = { served: custom(), configured: {} };
  const moved = { served: custom(), configured: custom({ baseURL: 'https://own.example.com/v1' }) };
  const personal = {
    served: custom({ baseURL: 'user_provided' }),
    configured: custom({ baseURL: 'user_provided' }),
  };
  const own = { served: custom(), configured: custom() };
  const none = { served: {}, configured: {} };
  const key = { apiKey: '${SUMMARY_KEY}', streaming: false };
  /** Wider than librechat.yaml's schema, which holds no objects here. */
  const withHeaders = (carrier: string) =>
    ({
      streaming: false,
      [carrier]: { defaultHeaders: { 'X-Key': 'typed-value' } },
    }) as unknown as SummarizationConfig['parameters'];

  beforeEach(() => jest.mocked(logger.warn).mockClear());
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['a stored endpoint', stored],
    ['an endpoint a stored document moved', moved],
    ['an endpoint whose address users enter', personal],
  ])("goes to the named provider's own address for an agent on %s", async (_label, endpoints) => {
    const openAI = await summarize({
      ...endpoints,
      agent: onGateway('openAI', 'Gateway'),
      summarization: { provider: 'openAI', parameters: key },
    });
    expect(openAI.requests.map(({ origin }) => origin)).toEqual([OPENAI]);
    expect(openAI.requests[0].headers.get('authorization')).toBe('Bearer summary-value');

    const anthropic = await summarize({
      ...endpoints,
      agent: onGateway('anthropic', 'Gateway'),
      summarization: { provider: 'anthropic', parameters: key },
    });
    expect(anthropic.requests.map(({ origin }) => origin)).toEqual([ANTHROPIC]);
    expect(anthropic.requests[0].headers.get('x-api-key')).toBe('summary-value');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  describe('once a profile entered it for a named endpoint', () => {
    const MOVED = 'https://moved.example.com';
    const entry = (baseURL: string, apiKey: string) => custom({ baseURL: `${baseURL}/v1`, apiKey });

    /** Merges the profiles as a request does, and summarizes with what they give. */
    const send = async (
      base: AppConfig['endpoints'],
      profiles: Record<string, unknown>[],
      agent = makeAgent(),
    ) => {
      const appConfig: AppConfig = {
        ...makeAppConfig([]),
        endpoints: base,
        config: { endpoints: base as never },
      };
      const layers = profiles.map((overrides, index) => ({
        principalType: PrincipalType.ROLE,
        principalId: `profile-${index}`,
        priority: index,
        overrides,
      })) as unknown as ConfigOverrideLayer[];
      const merged = mergeOverrideLayers(appConfig, layers, {
        envPolicy: createEnvReferencePolicy({ config: {} }),
      });
      const { requests } = await summarize({
        agent,
        served: merged.endpoints,
        configured: base as never,
        summarization: merged.summarization as SummarizationConfig,
        configuredSummarization: {},
      });
      return requests.map(({ origin, headers }) => [origin, headers.get('authorization')]);
    };
    const summarization = {
      provider: 'Gateway',
      model: 'm',
      parameters: { apiKey: 'typed-key', streaming: false },
    };

    it.each<[string, AppConfig['endpoints'], Record<string, unknown>]>([
      ['librechat.yaml', entry(GATEWAY, 'endpoint-key'), { summarization }],
      ['that profile', {}, { summarization, endpoints: entry(GATEWAY, 'endpoint-key') }],
    ])('goes only to the address the endpoint has in %s', async (_label, base, profile) => {
      expect(await send(base, [profile])).toEqual([[GATEWAY, 'Bearer typed-key']]);

      const moved = { endpoints: entry(MOVED, 'moved-key') };
      expect(await send(base, [profile, moved])).toEqual([[MOVED, 'Bearer moved-key']]);
      expect(await send(base, [profile, moved], onGateway('openAI', 'Gateway'))).toEqual([
        [GATEWAY, 'Bearer agent-key'],
      ]);

      const own = {
        ...moved,
        summarization: { ...summarization, parameters: { apiKey: 'own-key' } },
      };
      expect(await send(base, [profile, own])).toEqual([[MOVED, 'Bearer own-key']]);
    });
  });

  describe('after a start with a line break in the organization and project variables', () => {
    let directory: string;
    beforeEach(() => {
      directory = mkdtempSync(path.join(tmpdir(), 'librechat-start-'));
    });
    afterEach(() => rmSync(directory, { recursive: true, force: true }));

    /** What the server does with its variables before it makes a client. */
    const start = (env: Record<string, string> = {}): Record<string, string> => {
      jest.replaceProperty(process, 'env', {
        LIBRECHAT_TEMP_CREDENTIALS_PATH: path.join(directory, '.env.temp'),
        OPENAI_ORG_ID: 'made-up-\norg',
        OPENAI_PROJECT_ID: 'made-up-\nproject',
        ...env,
      });
      bootstrapCredentials();
      return { ...process.env } as Record<string, string>;
    };

    /** A client built straight from the endpoint's configuration, and its one request. */
    const sendFrom = async (
      options: Parameters<typeof getOpenAIConfig>[1],
      endpoint: string,
    ): Promise<Headers> => {
      let headers = new Headers();
      const { configOptions } = getOpenAIConfig('made-up-value', options, endpoint);
      const client = new OpenAI({
        apiKey: 'made-up-value',
        ...configOptions,
        fetch: async (_url, init) => {
          headers = new Headers(init?.headers as HeadersInit);
          return Response.json(reply);
        },
      });
      await client.chat.completions.create({ model: 'm', messages: [] });
      return headers;
    };

    const ways: Array<[string, () => Promise<Headers | undefined>]> = [
      [
        'an empty OPENAI_ORGANIZATION',
        () => {
          start({ OPENAI_ORGANIZATION: '' });
          return sendFrom({ reverseProxyUrl: `${GATEWAY}/v1` }, 'openAI');
        },
      ],
      [
        'an endpoint with Anthropic parameters',
        () => {
          start();
          const customParams = { defaultParamsEndpoint: 'anthropic' };
          return sendFrom({ reverseProxyUrl: `${GATEWAY}/v1`, customParams }, 'Gateway');
        },
      ],
      [
        'a built-in summary',
        async () => {
          const { requests } = await summarize({
            ...none,
            env: start(),
            agent: onGateway('anthropic', 'anthropic'),
            summarization: { provider: 'openAI', parameters: { streaming: false } },
          });
          return requests[0]?.headers;
        },
      ],
    ];

    it.each(ways)('sends both cleaned with %s', async (_label, send) => {
      const headers = await send();

      expect(headers?.get('openai-organization')).toBe('made-up-org');
      expect(headers?.get('openai-project')).toBe('made-up-project');
    });
  });

  describe('for an agent on another provider', () => {
    const PROXY = 'https://proxy.example.com';
    const endpoints = {
      all: { headers: { 'X-Team': 'shared', 'X-Scope': 'all' } },
      openAI: { headers: { 'X-Scope': 'openAI' } },
      anthropic: { headers: { 'X-Scope': 'anthropic' } },
      google: { headers: { 'X-Scope': 'google' } },
    };
    const send = (
      provider: string,
      env: Record<string, string>,
      served: AppConfig['endpoints'] = endpoints,
      parameters: SummarizationConfig['parameters'] = {},
    ) =>
      summarize({
        env: { GOOGLE_API_KEY: 'google-value', ...env },
        agent: onGateway(
          provider === 'anthropic' ? 'openAI' : 'anthropic',
          provider === 'anthropic' ? 'openAI' : 'anthropic',
        ),
        served,
        configured: served as never,
        summarization: { provider, parameters: { streaming: false, ...parameters } },
      });

    it.each([
      ['openAI', 'OPENAI_REVERSE_PROXY', 'authorization', 'Bearer openai-value', OPENAI],
      ['anthropic', 'ANTHROPIC_REVERSE_PROXY', 'x-api-key', 'anthropic-value', ANTHROPIC],
      ['google', 'GOOGLE_REVERSE_PROXY', 'x-goog-api-key', 'google-value', GOOGLE],
    ])(
      "uses the %s endpoint's proxy and its headers, and only with a proxy",
      async (provider, variable, keyHeader, key, direct) => {
        const proxied = await send(provider, { [variable]: PROXY });
        expect(proxied.requests).toHaveLength(1);
        const [{ origin, headers }] = proxied.requests;
        expect(origin).toBe(PROXY);
        expect(headers.get(keyHeader)).toBe(key);
        expect(headers.get('x-team')).toBe('shared');
        expect(headers.get('x-scope')).toBe(provider);

        const unproxied = await send(provider, {});
        expect(unproxied.requests.map((request) => request.origin)).toEqual([direct]);
        expect(unproxied.requests[0].headers.get('x-team')).toBeNull();
      },
    );

    it('uses the Google address and authorization header librechat.yaml and the environment set', async () => {
      const google = { baseURL: '${GOOGLE_GATEWAY}' };
      const env = {
        GOOGLE_REVERSE_PROXY: 'https://unused.example.com',
        GOOGLE_AUTH_HEADER: 'true',
      };
      const { requests } = await send('google', { ...env, GOOGLE_GATEWAY: PROXY }, { google });
      expect(requests.map(({ origin }) => origin)).toEqual([PROXY]);
      expect(requests[0].headers.get('authorization')).toBe('Bearer google-value');

      expect((await send('google', env, { google })).requests).toEqual([]);
    });

    it("uses the Bedrock endpoint's proxy", async () => {
      const connect = jest.spyOn(http2, 'connect').mockImplementation(() => {
        throw new Error('offline');
      });
      const aws = {
        AWS_DEFAULT_REGION: 'eu-west-1',
        AWS_ACCESS_KEY_ID: 'id',
        AWS_SECRET_ACCESS_KEY: 'key',
      };
      await send('bedrock', { ...aws, BEDROCK_REVERSE_PROXY: 'proxy.example.com' });
      expect(new URL(String(connect.mock.calls[0]?.[0])).origin).toBe(PROXY);
    });

    it.each([
      ['anthropic', 'ANTHROPIC_REVERSE_PROXY', 'anthropicApiUrl'],
      ['google', 'GOOGLE_REVERSE_PROXY', 'baseUrl'],
    ])('keeps the address the parameters set for %s', async (provider, variable, option) => {
      const { requests } = await send(provider, { [variable]: PROXY }, endpoints, {
        [option]: 'https://summary.example.com',
      });
      expect(requests.map(({ origin }) => origin)).toEqual(['https://summary.example.com']);
      expect(requests[0].headers.get('x-team')).toBeNull();
    });

    it.each<[string, Record<string, string>]>([
      ['no proxy', {}],
      ['a proxy', { OPENAI_REVERSE_PROXY: PROXY }],
      ['an address each user enters', { OPENAI_REVERSE_PROXY: 'user_provided' }],
    ])('goes to the `baseURL` of the parameters with %s', async (_label, env) => {
      const { requests } = await send('openAI', env, endpoints, { baseURL: `${GATEWAY}/v1` });
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(requests[0].headers.get('authorization')).toBe('Bearer openai-value');
      expect(requests[0].headers.get('x-team')).toBeNull();
    });

    it('does not fall back to another address when that `baseURL` is unusable', async () => {
      for (const baseURL of ['gateway.example.com', 'https://${UNSET_HOST}/v1']) {
        const { input, requests } = await send('openAI', {}, endpoints, { baseURL });
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
      }
    });

    it('sends only a key saved with it to a `baseURL` a stored document set', async () => {
      const sendStored = (
        parameters: Record<string, string>,
        configured: Record<string, string> = {},
      ) =>
        summarize({
          ...none,
          env: { OPENAI_ORGANIZATION: 'server-organization' },
          agent: onGateway('anthropic', 'anthropic'),
          summarization: { provider: 'openAI', parameters: { streaming: false, ...parameters } },
          configuredSummarization: { provider: 'openAI', parameters: configured },
        });
      const baseURL = `${GATEWAY}/v1`;
      const { input, requests } = await sendStored({ baseURL, apiKey: 'typed-key' });
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(requests[0].headers.get('authorization')).toBe('Bearer typed-key');
      expect(requests[0].headers.get('openai-organization')).toBeNull();
      expect(input.summarizationConfig).toMatchObject({
        parameters: { configuration: { fetchOptions: { redirect: 'error' } } },
      });

      const yaml = { apiKey: '${SUMMARY_KEY}' };
      for (const refused of [
        await sendStored({ baseURL }),
        await sendStored({ baseURL, ...yaml }, yaml),
        await sendStored({ baseURL: 'http://10.4.4.7:11434/v1', apiKey: 'typed-key' }),
      ]) {
        expect(refused.input.summarizationEnabled).toBe(false);
        expect(refused.requests).toEqual([]);
      }
    });

    it('uses the key of the Google endpoint before the one its client reads', async () => {
      const env = { GOOGLE_KEY: 'endpoint-value', GOOGLE_AUTH_HEADER: 'true' };
      const direct = await send('google', { ...env, GOOGLE_API_KEY: '' });
      expect(direct.requests.map(({ origin }) => origin)).toEqual([GOOGLE]);
      expect(direct.requests[0].headers.get('x-goog-api-key')).toBe('endpoint-value');

      const proxied = await send('google', { ...env, GOOGLE_REVERSE_PROXY: PROXY });
      expect(proxied.requests[0].headers.get('x-goog-api-key')).toBe('endpoint-value');
      expect(proxied.requests[0].headers.get('authorization')).toBe('Bearer endpoint-value');
    });

    describe('with a Google service account', () => {
      const account = {
        type: 'service_account',
        project_id: 'own-project',
        client_email: 'summary@own-project.iam.gserviceaccount.com',
        private_key: 'unused',
      };
      const env = { GOOGLE_API_KEY: '', GOOGLE_SERVICE_KEY_FILE: JSON.stringify(account) };
      const vertexConfig = {
        enabled: true,
        region: 'europe-west1',
        models: { m: { deploymentName: 'claude-deployment' } },
      };
      const onVertex = { ...endpoints, anthropic: { vertexConfig } } as unknown as typeof endpoints;

      it('sends Anthropic summaries to the deployment on Vertex AI', async () => {
        jest.spyOn(JWT.prototype, 'getRequestHeaders').mockImplementation(async function (
          this: JWT,
        ) {
          return new Headers({ Authorization: `Bearer for ${this.email}` });
        });
        const { requests } = await send('anthropic', env, onVertex);
        expect(requests).toHaveLength(1);
        const [{ origin, pathname, headers }] = requests;
        expect(origin).toBe('https://europe-west1-aiplatform.googleapis.com');
        expect(pathname).toContain('/projects/own-project/');
        expect(pathname).toContain('/models/claude-deployment:');
        expect(headers.get('authorization')).toBe(`Bearer for ${account.client_email}`);
        expect(headers.get('x-api-key')).toBeNull();
      });

      it('sends Google summaries to Vertex AI when the endpoint has no key', async () => {
        const { input } = await send('google', { ...env, GOOGLE_LOC: 'europe-west1' });
        expect(input.summarizationEnabled).toBe(true);
        expect(input.summarizationConfig).toMatchObject({
          provider: Providers.VERTEXAI,
          parameters: {
            location: 'europe-west1',
            authOptions: { projectId: 'own-project', credentials: account },
          },
        });
      });

      it('makes no Google summary, with one warning, without a key and the account', async () => {
        const missing = { ...env, GOOGLE_SERVICE_KEY_FILE: '/missing/account.json' };
        const { input, requests } = await send('google', missing);
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
        const lines = jest.mocked(logger.warn).mock.calls.map(([line]) => String(line));
        expect(lines).toEqual([
          expect.stringContaining('"google" is disabled: the Google service'),
        ]);
      });

      it.each([
        ['the account', { GOOGLE_SERVICE_KEY_FILE: '/missing/account.json' }, 'claude-deployment'],
        ['a usable deployment name', env, '../m'],
      ])('makes no Anthropic summary without %s', async (_label, variables, deploymentName) => {
        const config = { ...vertexConfig, models: { m: { deploymentName } } };
        const served = { anthropic: { vertexConfig: config } } as unknown as typeof endpoints;
        const { input, requests } = await send('anthropic', variables, served);
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
      });
    });

    const awsDefaults = {
      AWS_ACCESS_KEY_ID: 'default-id',
      AWS_SECRET_ACCESS_KEY: 'default-secret',
      AWS_DEFAULT_REGION: 'us-west-2',
    };
    const perUserPair = {
      BEDROCK_AWS_ACCESS_KEY_ID: 'user_provided',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'user_provided',
    };

    it.each<[string, Record<string, string>, RegExp]>([
      [
        'its API key',
        { BEDROCK_AWS_BEARER_TOKEN: 'bedrock-token', BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1' },
        /^Bearer bedrock-token$/,
      ],
      [
        'its static keys',
        {
          BEDROCK_AWS_ACCESS_KEY_ID: 'own-id',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'own-secret',
          BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1',
        },
        /Credential=own-id\/\d+\/eu-west-1\//,
      ],
      [
        'the default AWS variables',
        { ...awsDefaults, BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1' },
        /Credential=default-id\/\d+\/us-west-2\//,
      ],
      [
        'the default AWS variables when users enter an API key',
        { ...awsDefaults, BEDROCK_AWS_BEARER_TOKEN: 'user_provided' },
        /Credential=default-id\/\d+\/us-west-2\//,
      ],
      [
        'the default AWS variables when users enter one of the static keys',
        { ...awsDefaults, BEDROCK_AWS_ACCESS_KEY_ID: 'user_provided' },
        /Credential=default-id\/\d+\/us-west-2\//,
      ],
      [
        'its static keys when users enter an API key',
        {
          ...awsDefaults,
          BEDROCK_AWS_ACCESS_KEY_ID: 'own-id',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'own-secret',
          BEDROCK_AWS_BEARER_TOKEN: 'user_provided',
        },
        /Credential=own-id\/\d+\/us-west-2\//,
      ],
      [
        'the default Bedrock API key when users enter the static keys',
        { ...awsDefaults, ...perUserPair, AWS_BEARER_TOKEN_BEDROCK: 'default-token' },
        /^Bearer default-token$/,
      ],
    ])('signs Bedrock summaries with %s', async (_label, env, authorization) => {
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      await send('bedrock', env);
      const headers = new Headers(
        Object.entries(handle.mock.calls[0][0].headers).filter(([name]) => !name.startsWith(':')),
      );
      expect(headers.get('authorization')).toMatch(authorization);
    });

    it('signs Bedrock summaries with the default AWS profile, which no variable shows, when users enter an API key', async () => {
      const directory = mkdtempSync(path.join(tmpdir(), 'aws-'));
      const file = path.join(directory, 'credentials');
      writeFileSync(
        file,
        '[default]\naws_access_key_id = profile-id\naws_secret_access_key = profile-secret\n',
      );
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      await send('bedrock', {
        BEDROCK_AWS_BEARER_TOKEN: 'user_provided',
        AWS_DEFAULT_REGION: 'us-west-2',
        AWS_SHARED_CREDENTIALS_FILE: file,
      });
      rmSync(directory, { recursive: true });
      expect(handle.mock.calls[0][0].headers.authorization).toMatch(
        /Credential=profile-id\/\d+\/us-west-2\//,
      );
    });

    it('uses the AWS profile of the Bedrock endpoint', async () => {
      jest.spyOn(NodeHttp2Handler.prototype, 'handle').mockRejectedValue(new Error('offline'));
      const env = { BEDROCK_AWS_PROFILE: 'summary', AWS_DEFAULT_REGION: 'eu-west-1' };
      const { input } = await send('bedrock', env);
      expect(input.summarizationConfig).toMatchObject({ parameters: { profile: 'summary' } });
    });

    it.each<[string, Record<string, string>]>([
      ['openAI', { OPENAI_REVERSE_PROXY: 'user_provided' }],
      ['openAI', { OPENAI_API_KEY: 'user_provided' }],
      ['anthropic', { ANTHROPIC_API_KEY: 'user_provided' }],
      ['anthropic', { ANTHROPIC_REVERSE_PROXY: 'user_provided' }],
      ['google', { GOOGLE_KEY: 'user_provided', GOOGLE_API_KEY: '' }],
      ['google', { GOOGLE_KEY: 'user_provided', GOOGLE_API_KEY: 'user_provided' }],
      ['google', { GOOGLE_REVERSE_PROXY: 'user_provided' }],
      ['bedrock', { ...awsDefaults, ...perUserPair }],
      [
        'bedrock',
        { ...awsDefaults, BEDROCK_AWS_BEARER_TOKEN: 'user_provided', AWS_DEFAULT_REGION: '' },
      ],
      [
        'bedrock',
        {
          ...awsDefaults,
          BEDROCK_AWS_ACCESS_KEY_ID: 'own-id',
          BEDROCK_AWS_SECRET_ACCESS_KEY: 'own-secret',
          BEDROCK_AWS_SESSION_TOKEN: 'user_provided',
        },
      ],
    ])('makes no %s summary, with one warning, when users enter %j', async (provider, env) => {
      const { input, requests } = await send(provider, env);
      expect(input.summarizationEnabled).toBe(false);
      expect(requests).toEqual([]);
      const lines = jest.mocked(logger.warn).mock.calls.map(([line]) => String(line));
      expect(lines).toEqual([expect.stringContaining(`"${provider}" is disabled: each user`)]);
      expect(lines[0]).not.toMatch(/-value/);
    });

    it("uses the server's GOOGLE_API_KEY when users enter GOOGLE_KEY", async () => {
      const env = {
        GOOGLE_KEY: 'user_provided',
        GOOGLE_AUTH_HEADER: 'true',
        GOOGLE_REVERSE_PROXY: PROXY,
      };
      const { requests } = await send('google', env);
      expect(requests.map(({ origin }) => origin)).toEqual([PROXY]);
      expect(requests[0].headers.get('x-goog-api-key')).toBe('google-value');
      expect(requests[0].headers.get('authorization')).toBe('Bearer google-value');
    });

    it.each<[string, Record<string, string>]>([
      ['session token users enter', { ...perUserPair, BEDROCK_AWS_SESSION_TOKEN: 'user_provided' }],
      ['session token of the server', { BEDROCK_AWS_SESSION_TOKEN: 'server-session' }],
      ['bearer token of the server', { AWS_BEARER_TOKEN_BEDROCK: 'server-bearer' }],
    ])('sends no %s along with keys the parameters set', async (_label, own) => {
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      const env = { ...awsDefaults, ...own };
      const keys = { bedrockApiKey: 'summary-id', bedrockApiSecret: 'summary-secret' };
      await send('bedrock', env, endpoints, keys);
      const { headers } = handle.mock.calls[0][0];
      expect(headers.authorization).toMatch(/Credential=summary-id\//);
      expect(headers['x-amz-security-token']).toBeUndefined();

      handle.mockClear();
      await send('bedrock', env, endpoints, { ...keys, bedrockApiSessionToken: 'summary-session' });
      expect(handle.mock.calls[0][0].headers['x-amz-security-token']).toBe('summary-session');
    });

    it('uses the summary bearer token without requiring unused static Bedrock keys', async () => {
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      await send('bedrock', awsDefaults, endpoints, {
        bedrockBearerToken: '${SUMMARY_KEY}',
        bedrockApiKey: '${UNUSED_ID}',
        bedrockApiSecret: '${UNUSED_SECRET}',
      });
      expect(handle.mock.calls[0][0].headers.Authorization).toBe('Bearer summary-value');
    });

    it('requires a Bedrock profile variable only when using the default credential chain', async () => {
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      const parameters = { profile: '${UNSET}' };
      const env = {
        ...awsDefaults,
        BEDROCK_AWS_ACCESS_KEY_ID: 'server-id',
        BEDROCK_AWS_SECRET_ACCESS_KEY: 'server-secret',
      };
      await send('bedrock', env, endpoints, parameters);
      expect(handle.mock.calls[0][0].headers.authorization).toMatch(/Credential=server-id\//);
      const { input } = await send(
        'bedrock',
        { ...awsDefaults, BEDROCK_AWS_BEARER_TOKEN: 'user_provided' },
        endpoints,
        parameters,
      );
      expect(input.summarizationEnabled).toBe(false);
    });

    it('ignores an unset OpenAI URL for a native Anthropic custom endpoint', async () => {
      const { requests } = await send(
        'Gateway',
        {},
        custom({ provider: EModelEndpoint.anthropic }),
        {
          baseURL: '${UNUSED}',
        },
      );
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
    });

    it('ignores an unset Azure client path when the model selects Responses', async () => {
      const { requests } = await summarize({
        ...none,
        env: {
          AZURE_API_KEY: 'server-key',
          AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
          AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
          AZURE_OPENAI_API_VERSION: '2024-10-21',
        },
        agent: onGateway('anthropic', 'anthropic'),
        summarization: {
          provider: 'azureOpenAI',
          model: 'gpt-6-astra',
          parameters: { streaming: false, azureOpenAIBasePath: '${UNUSED}' },
        },
      });
      expect(requests.map(({ pathname }) => pathname)).toEqual(['/openai/v1/responses']);
    });

    it('uses the Azure summary variables for the request address, version and key', async () => {
      const env = {
        AZURE_API_KEY: 'server-key',
        AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
        AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
        AZURE_OPENAI_API_VERSION: '2024-10-21',
        SUMMARY_INSTANCE: 'summary-instance',
        SUMMARY_DEPLOYMENT: 'west',
        SUMMARY_VERSION: '2025-04-01-preview',
      };
      const { requests } = await send('azureOpenAI', env, endpoints, {
        azureOpenAIApiKey: '${SUMMARY_KEY}',
        azureOpenAIApiInstanceName: '${SUMMARY_INSTANCE}',
        azureOpenAIApiDeploymentName: '${SUMMARY_DEPLOYMENT}',
        azureOpenAIApiVersion: '${SUMMARY_VERSION}',
      });
      const { origin, pathname, search, headers } = requests[0];
      expect(origin).toBe('https://summary-instance.openai.azure.com');
      expect(pathname).toBe('/openai/deployments/west/chat/completions');
      expect(search).toBe('?api-version=2025-04-01-preview');
      expect(headers.get('api-key')).toBe('summary-value');
    });

    const azureServer = {
      AZURE_API_KEY: 'server-key',
      AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
      AZURE_OPENAI_API_DEPLOYMENT_NAME: 'west',
      AZURE_OPENAI_API_VERSION: '2024-10-21',
    };
    const deployments = `${GATEWAY}/openai/deployments`;

    it.each<[string, Record<string, string>, Record<string, string>, string]>([
      ['a fixed URL', { baseURL: `${deployments}/west` }, {}, deployments],
      [
        'a URL with reserved templates',
        {
          baseURL:
            'https://${INSTANCE_NAME}.openai.azure.com/openai/deployments/${DEPLOYMENT_NAME}',
        },
        {},
        'https://server-instance.openai.azure.com/openai/deployments',
      ],
      ['a base path', { azureOpenAIBasePath: deployments }, {}, deployments],
      ["the SDK's base path variable", {}, { AZURE_OPENAI_BASE_PATH: deployments }, deployments],
    ])('ignores an unset Azure instance name beside %s', async (_label, address, env, expected) => {
      const { requests } = await send('azureOpenAI', { ...azureServer, ...env }, endpoints, {
        ...address,
        azureOpenAIApiInstanceName: '${UNUSED}',
      });
      expect(requests.map(({ origin, pathname }) => `${origin}${pathname}`)).toEqual([
        `${expected}/west/chat/completions`,
      ]);
    });

    it('disables Azure summaries when the unset instance name is the address', async () => {
      const { input, requests } = await send('azureOpenAI', azureServer, endpoints, {
        azureOpenAIApiInstanceName: '${UNUSED}',
      });
      expect(input.summarizationEnabled).toBe(false);
      expect(requests).toEqual([]);
    });

    it.each([
      ['openAI', 'apiKey', '${MISSING}'],
      ['Gateway', 'apiKey', 'user_provided'],
      ['azureOpenAI', 'azureOpenAIApiKey', 'prefix-${SUMMARY_KEY}-${MISSING}'],
      ['bedrock', 'bedrockBearerToken', '${MISSING}'],
    ])('disables %s summaries when %s is unavailable', async (provider, field, value) => {
      const { input, requests } = await send(provider, {}, custom(), { [field]: value });
      expect(input.summarizationEnabled).toBe(false);
      expect(requests).toEqual([]);
      const warnings = jest.mocked(logger.warn).mock.calls.flat().join();
      expect(warnings).toContain(`summarization.parameters.${field}`);
      expect(warnings).not.toContain('summary-value');
    });

    it.each(['anthropic', 'bedrock'])(
      'signs a Bedrock summary for a %s agent with the configured variables',
      async (endpoint) => {
        const handle = jest
          .spyOn(NodeHttp2Handler.prototype, 'handle')
          .mockRejectedValue(new Error('offline'));
        const agent =
          endpoint === 'bedrock'
            ? makeAgent({
                provider: endpoint,
                endpoint,
                model: 'm',
                model_parameters: {
                  model: 'm',
                  region: 'us-west-2',
                  credentials: { accessKeyId: 'main-id', secretAccessKey: 'main-secret' },
                },
              })
            : onGateway(endpoint, endpoint);
        await summarize({
          agent,
          env: { ...awsDefaults, SUMMARY_REGION: 'us-west-1' },
          served: endpoints,
          configured: endpoints,
          summarization: {
            provider: 'Bedrock',
            parameters: {
              streaming: false,
              bedrockApiKey: '${SUMMARY_KEY}',
              bedrockApiSecret: '${SUMMARY_KEY}',
              bedrockApiSessionToken: '${SUMMARY_KEY}',
              region: '${SUMMARY_REGION}',
            },
          },
        });
        const { headers } = handle.mock.calls[0][0];
        expect(headers.authorization).toMatch(/Credential=summary-value.*us-west-1/);
        expect(headers['x-amz-security-token']).toBe('summary-value');
      },
    );

    it('still uses a key the parameters set when users enter their own', async () => {
      const own = { apiKey: '${SUMMARY_KEY}' };
      const openAI = await send('openAI', { OPENAI_API_KEY: 'user_provided' }, endpoints, own);
      expect(openAI.requests[0].headers.get('authorization')).toBe('Bearer summary-value');
      const google = await send('google', { GOOGLE_KEY: 'user_provided' }, endpoints, own);
      expect(google.requests[0].headers.get('x-goog-api-key')).toBe('summary-value');
    });
  });

  describe('for an agent whose client is the OpenAI one, once the parameters name an address', () => {
    const SUMMARY = 'https://summary.example.com';
    const headers = { 'X-Team': 'shared' };
    const send = (
      endpoint: string,
      provider: string | undefined,
      parameters: Record<string, string>,
      {
        env,
        apiKey = 'endpoint-key',
        configured,
      }: {
        env?: Record<string, string>;
        apiKey?: string;
        configured?: Record<string, string>;
      } = {},
    ) => {
      const served = { ...custom({ apiKey, headers }), openAI: { headers } };
      return summarize({
        env,
        served,
        configured: served as never,
        agent: onGateway('openAI', endpoint),
        summarization: {
          provider,
          parameters: { baseURL: `${SUMMARY}/v1`, streaming: false, ...parameters },
        },
        ...(configured && { configuredSummarization: { provider, parameters: configured } }),
      });
    };

    it.each<[string, string | undefined, string]>([
      ['openAI', 'openAI', 'openai-value'],
      ['openAI', undefined, 'openai-value'],
      ['Gateway', 'Gateway', 'endpoint-key'],
      ['Gateway', undefined, 'endpoint-key'],
      ['Gateway', 'openAI', 'openai-value'],
      ['openAI', 'Gateway', 'endpoint-key'],
    ])(
      'goes there with the key set for it, else the one of the endpoint: agent on %s, provider %s',
      async (endpoint, provider, endpointKey) => {
        for (const [parameters, sent] of [
          [{}, endpointKey],
          [{ apiKey: '${SUMMARY_KEY}' }, 'summary-value'],
        ] as const) {
          const { requests } = await send(endpoint, provider, parameters);
          expect(requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
          expect(requests[0].headers.get('authorization')).toBe(`Bearer ${sent}`);
          expect(requests[0].headers.get('x-team')).toBeNull();
        }
      },
    );

    it.each<[string, string, string | undefined, Parameters<typeof send>[3]]>([
      [
        'users enter the OpenAI key',
        'openAI',
        'openAI',
        { env: { OPENAI_API_KEY: 'user_provided' } },
      ],
      ['users enter the key of the endpoint', 'Gateway', undefined, { apiKey: 'user_provided' }],
      ['the server has no OpenAI key', 'Gateway', 'openAI', { env: { OPENAI_API_KEY: '' } }],
      ['a stored document set the address', 'openAI', 'openAI', { configured: {} }],
      ['a stored document set it for the endpoint', 'Gateway', undefined, { configured: {} }],
      ['a stored document set it for an Azure agent', 'azureOpenAI', 'openAI', { configured: {} }],
    ])(
      'makes no summary, with one warning, when %s, unless a key was set with it',
      async (_label, endpoint, provider, options) => {
        const { input, requests } = await send(endpoint, provider, {}, options);
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
        expect(logger.warn).toHaveBeenCalledTimes(1);

        const keyed = await send(endpoint, provider, { apiKey: 'typed-key' }, options);
        expect(keyed.requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
        expect(keyed.requests[0].headers.get('authorization')).toBe('Bearer typed-key');
      },
    );

    it("keeps the agent's client, a key users enter included, when it is the agent's own address", async () => {
      const { requests } = await send(
        'openAI',
        'openAI',
        { baseURL: `${GATEWAY}/v1/` },
        { env: { OPENAI_API_KEY: 'user_provided' } },
      );
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(requests[0].headers.get('authorization')).toBe('Bearer agent-key');
    });

    it('keeps the headers of a custom endpoint when it is the address of that endpoint', async () => {
      const { requests } = await send('openAI', 'Gateway', { baseURL: `${GATEWAY}/v1/` });
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(requests[0].headers.get('authorization')).toBe('Bearer endpoint-key');
      expect(requests[0].headers.get('x-team')).toBe('shared');
    });

    it('makes no summary when the address is unusable', async () => {
      for (const endpoint of ['openAI', 'Gateway']) {
        const { input, requests } = await send(endpoint, undefined, { baseURL: 'no-url' });
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
      }
    });
  });

  describe('for an agent on Azure OpenAI that summarizes there, once the parameters name an address', () => {
    const SUMMARY = 'https://summary.example.com';
    const DEPLOYMENTS = 'openai/deployments/${DEPLOYMENT_NAME}';
    const USER_INSTANCE = 'https://user-instance.openai.azure.com';
    const USER_GATEWAY = 'https://user-gateway.example.com';
    /** Spares the address a user entered the DNS lookup. */
    const allowedAddresses = ['user-gateway.example.com:443'];
    const server = {
      AZURE_API_KEY: 'server-key',
      AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
      AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
      AZURE_OPENAI_API_VERSION: '2024-10-21',
    };
    const perUser = { AZURE_API_KEY: 'user_provided' };
    const perUserAddress = { ...server, AZURE_OPENAI_BASEURL: 'user_provided' };
    const group = {
      azureOpenAI: validateAzureGroups([
        {
          group: 'g',
          apiKey: 'group-key',
          instanceName: 'group-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1': { deploymentName: 'group-deployment' } },
        },
      ]),
    } as AppConfig['endpoints'];

    /** Summarizes for an agent whose client the endpoint itself set up. */
    const send = async (
      env: Record<string, string>,
      parameters: Record<string, string | boolean>,
      {
        served = {},
        isStored = false,
      }: { served?: AppConfig['endpoints']; isStored?: boolean } = {},
    ) => {
      jest.replaceProperty(process, 'env', { ...env });
      const model = 'gpt-4.1';
      const options = await initializeOpenAI({
        endpoint: EModelEndpoint.azureOpenAI,
        model_parameters: { model },
        runtime: {
          appConfig: { ...makeAppConfig([]), endpoints: { allowedAddresses, ...served } },
          user: { id: 'user-1' },
          requestBody: {},
        },
        db: {
          getUserKeyValues: async () => ({
            apiKey: JSON.stringify({
              azureOpenAIApiKey: 'user-key',
              azureOpenAIApiInstanceName: 'user-instance',
              azureOpenAIApiDeploymentName: 'user-deployment',
              azureOpenAIApiVersion: '2024-10-21',
            }),
            baseURL: `${USER_GATEWAY}/${DEPLOYMENTS}`,
          }),
        },
      } as unknown as Parameters<typeof initializeOpenAI>[0]);
      const { input, requests } = await summarize({
        env,
        served,
        configured: served as never,
        agent: makeAgent({
          model,
          endpoint: EModelEndpoint.azureOpenAI,
          provider: Providers.AZURE,
          azureOptions: options.azureOptions,
          model_parameters: { ...options.llmConfig, configuration: options.configOptions },
        }),
        summarization: { model, parameters: { streaming: false, ...parameters } },
        ...(isStored && { configuredSummarization: { model, parameters: {} } }),
      });
      return {
        input,
        sent: requests.map(({ origin, pathname, headers }) => [
          `${origin}${pathname}`,
          headers.get('api-key'),
        ]),
      };
    };

    it.each([false, true])(
      'uses the Azure key variable for a self-summary with useResponsesApi %s',
      async (useResponsesApi) => {
        const { sent } = await send(server, {
          azureOpenAIApiKey: '${SUMMARY_KEY}',
          ...(useResponsesApi && { azureOpenAIBasePath: '${UNUSED}' }),
          useResponsesApi,
        });
        expect(sent).toEqual([[expect.any(String), 'summary-value']]);
      },
    );

    it('checks a second Azure key only when the selected client reads it', async () => {
      const keys = { apiKey: '${SUMMARY_KEY}', azureOpenAIApiKey: '${UNSET}' };
      const responses = await send(server, { ...keys, useResponsesApi: true });
      expect(responses.sent).toEqual([[expect.any(String), 'summary-value']]);
      const chat = await send(server, { ...keys, useResponsesApi: false });
      expect(chat.sent).toEqual([]);
    });

    it("ignores an unset instance name beside the base path of the agent's own client", async () => {
      const { sent } = await send(perUserAddress, { azureOpenAIApiInstanceName: '${UNUSED}' });
      expect(sent).toEqual([
        [`${USER_GATEWAY}/openai/deployments/user-deployment/chat/completions`, 'user-key'],
      ]);
    });

    const baseURL = `${SUMMARY}/${DEPLOYMENTS}`;

    it.each<[string, Record<string, string>, Parameters<typeof send>[2]]>([
      ['users enter the key', perUser, {}],
      ['a stored document set the address', {}, { served: group, isStored: true }],
    ])(
      'makes no summary, with one warning, when %s, unless a key was set with it',
      async (_label, env, options) => {
        const { input, sent } = await send(env, { baseURL }, options);
        expect(sent).toEqual([]);
        expect(input.summarizationEnabled).toBe(false);
        expect(logger.warn).toHaveBeenCalledTimes(1);

        const keyed = await send(env, { baseURL, apiKey: 'typed-key' }, options);
        expect(keyed.sent).toEqual([[expect.stringContaining(SUMMARY), 'typed-key']]);
      },
    );

    it.each([
      [false, 'openai/deployments/server-deployment/chat/completions'],
      [true, 'openai/v1/responses'],
    ])(
      "goes there with the server's key and deployment for an agent on a user's address: Responses %s",
      async (useResponsesApi, pathname) => {
        const { input, sent } = await send(perUserAddress, { baseURL, useResponsesApi });
        expect(sent).toEqual([[`${SUMMARY}/${pathname}`, 'server-key']]);
        expect(JSON.stringify(input.summarizationConfig)).not.toContain('user-');
      },
    );

    it('goes there with the key and deployment of the group', async () => {
      const { sent } = await send({}, { baseURL }, { served: group });
      expect(sent).toEqual([
        [`${SUMMARY}/openai/deployments/group-deployment/chat/completions`, 'group-key'],
      ]);
    });

    it.each([
      ['the instance', perUser, 'https://${INSTANCE_NAME}.openai.azure.com', USER_INSTANCE],
      ['the address', perUserAddress, `${USER_GATEWAY}/openai/v1`, USER_GATEWAY],
    ])('keeps the key a user entered for %s it names', async (_label, env, own, origin) => {
      const { sent } = await send(env, { baseURL: own });
      expect(sent).toEqual([[expect.stringContaining(origin), 'user-key']]);
    });
  });

  describe('for an agent whose own client the endpoint set up', () => {
    const SUMMARY = 'https://summary.example.com';
    const OTHER = 'https://other.example.com';
    const headers = { 'X-Team': 'shared' };
    const perUserPair = {
      BEDROCK_AWS_ACCESS_KEY_ID: 'user_provided',
      BEDROCK_AWS_SECRET_ACCESS_KEY: 'user_provided',
      BEDROCK_AWS_SESSION_TOKEN: 'user_provided',
      BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1',
    };
    const native = (name: string, entry: Partial<TEndpoint>) =>
      ({ name, provider: 'anthropic', headers, ...entry }) as TEndpoint;
    const served = {
      all: { headers },
      custom: [
        native('Bearer', { baseURL: GATEWAY, apiKey: 'user_provided', bearerAuth: true }),
        native('Other', { baseURL: OTHER, apiKey: 'other-key' }),
      ],
    };
    /** What a user entered, in the shape each endpoint stores it. */
    const entered: Record<string, string> = {
      bedrock: JSON.stringify({
        accessKeyId: 'user-id',
        secretAccessKey: 'user-secret',
        sessionToken: 'user-session',
      }),
      azureOpenAI: JSON.stringify({
        azureOpenAIApiKey: 'user-key',
        azureOpenAIApiInstanceName: 'user-instance',
        azureOpenAIApiDeploymentName: 'user-deployment',
        azureOpenAIApiVersion: '2024-10-21',
      }),
    };

    const send = async (
      endpoint: string,
      env: Record<string, string>,
      summarization: SummarizationConfig,
      endpoints: AppConfig['endpoints'] = served,
      settings: Record<string, unknown> = {},
    ) => {
      jest.replaceProperty(process, 'env', { ...env });
      const appConfig = { ...makeAppConfig([]), endpoints, config: { endpoints } } as AppConfig;
      const { getOptions, overrideProvider } = getProviderConfig({ provider: endpoint, appConfig });
      const model = endpoint === 'google' ? 'gemini-2.5-pro' : 'm';
      const key = entered[endpoint] ?? 'user-key';
      const options = await getOptions({
        endpoint,
        model_parameters: { model, ...settings },
        runtime: { appConfig, user: { id: 'user-1' }, requestBody: {} },
        db: { getUserKey: async () => key, getUserKeyValues: async () => ({ apiKey: key }) },
      } as unknown as Parameters<typeof getOptions>[0]);
      const { input, requests } = await summarize({
        env,
        served: endpoints,
        configured: endpoints as never,
        agent: makeAgent({
          model,
          endpoint,
          provider: options.provider ?? overrideProvider,
          azureOptions: options.azureOptions,
          model_parameters: { ...options.llmConfig, configuration: options.configOptions },
        }),
        summarization: {
          model,
          ...summarization,
          parameters: { streaming: false, ...summarization.parameters },
        },
      });
      return { input, requests };
    };

    it('checks the Bedrock region and host only when building a client', async () => {
      const handle = jest
        .spyOn(NodeHttp2Handler.prototype, 'handle')
        .mockRejectedValue(new Error('offline'));
      const env = {
        BEDROCK_AWS_BEARER_TOKEN: 'bedrock-token',
        BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1',
      };
      const parameters = { region: '${UNUSED}', endpointHost: '${UNUSED}' };
      await send('bedrock', env, { parameters });
      const { hostname, headers } = handle.mock.calls[0][0];
      expect(hostname).toBe('bedrock-runtime.eu-west-1.amazonaws.com');
      expect(headers.Authorization).toBe('Bearer bedrock-token');

      const { input } = await send('bedrock', env, {
        parameters: { ...parameters, bedrockBearerToken: 'summary-token' },
      });
      expect(input.summarizationEnabled).toBe(false);
    });

    it.each(['bedrock', 'anthropic'])(
      'ignores unused static credentials with the endpoint bearer token for a %s agent',
      async (endpoint) => {
        const handle = jest
          .spyOn(NodeHttp2Handler.prototype, 'handle')
          .mockRejectedValue(new Error('offline'));
        const env = {
          ANTHROPIC_API_KEY: 'agent-key',
          BEDROCK_AWS_BEARER_TOKEN: 'bedrock-token',
          BEDROCK_AWS_DEFAULT_REGION: 'eu-west-1',
        };
        const parameters = { bedrockApiSessionToken: '${UNUSED}' };
        await send(endpoint, env, { provider: 'bedrock', parameters });
        expect(handle.mock.calls[0][0].headers.Authorization).toBe('Bearer bedrock-token');

        const { input } = await send(endpoint, env, {
          provider: 'bedrock',
          parameters: {
            ...parameters,
            bedrockApiKey: 'summary-id',
            bedrockApiSecret: 'summary-secret',
          },
        });
        expect(input.summarizationEnabled).toBe(false);
      },
    );

    it.each(['Bearer', 'Other'])(
      'keeps bearer authentication with an unused summary key for a %s agent',
      async (endpoint) => {
        const gateway = native('Bearer', {
          baseURL: GATEWAY,
          apiKey: 'static-key',
          bearerAuth: true,
        });
        const { requests } = await send(
          endpoint,
          {},
          { provider: 'Bearer', parameters: { apiKey: '${UNSET}' } },
          { custom: [gateway, native('Other', { baseURL: OTHER, apiKey: 'other-key' })] },
        );
        expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
        expect(requests[0].headers.get('authorization')).toBe('Bearer static-key');
      },
    );

    it('uses the client of another endpoint as a whole', async () => {
      const { requests } = await send('Bearer', {}, { provider: 'Other' });
      expect(requests.map(({ origin }) => origin)).toEqual([OTHER]);
      expect(requests[0].headers.get('authorization')).toBeNull();
      expect(requests[0].headers.get('x-api-key')).toBe('other-key');
    });

    it('does not run the summary of another endpoint on Vertex AI', async () => {
      const account = { project_id: 'p', client_email: 'agent@example.com', private_key: 'unused' };
      const { requests } = await send(
        'anthropic',
        { ANTHROPIC_USE_VERTEX: 'true', GOOGLE_SERVICE_KEY_FILE: JSON.stringify(account) },
        { provider: 'Other' },
      );
      expect(requests.map(({ origin }) => origin)).toEqual([OTHER]);
      expect(requests[0].headers.get('x-api-key')).toBe('other-key');
    });

    it.each<[string, Record<string, string>, Record<string, string>]>([
      ['Bearer', {}, { anthropicApiUrl: SUMMARY }],
      ['anthropic', { ANTHROPIC_API_KEY: 'user_provided' }, { anthropicApiUrl: SUMMARY }],
      ['openAI', { OPENAI_API_KEY: 'user_provided' }, { baseUrl: SUMMARY }],
      [
        'anthropic',
        { ANTHROPIC_API_KEY: 'user_provided', ANTHROPIC_BASE_URL: GATEWAY },
        { anthropicApiUrl: SUMMARY },
      ],
      ['google', { GOOGLE_KEY: 'user_provided', GOOGLE_AUTH_HEADER: 'true' }, { baseUrl: SUMMARY }],
    ])(
      'makes no summary at another address with the credentials of the %s agent, only with a key set for it',
      async (endpoint, env, address) => {
        const { input, requests } = await send(endpoint, env, { parameters: address });
        expect(input.summarizationEnabled).toBe(false);
        expect(requests).toEqual([]);
        expect(logger.warn).toHaveBeenCalledTimes(1);

        const keyed = await send(endpoint, env, { parameters: { ...address, apiKey: 'set-key' } });
        expect(keyed.requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
        const sent = JSON.stringify([...keyed.requests[0].headers]);
        expect(sent).toContain('set-key');
        expect(sent).not.toContain('user-key');
        expect(keyed.requests[0].headers.get('x-team')).toBeNull();
      },
    );

    it.each<[string, Record<string, string>, Record<string, string>]>([
      ['bedrock', perUserPair, { endpointHost: 'summary.example.com' }],
      ['bedrock', perUserPair, { endpointHost: 'summary.execute-api.eu-west-1.amazonaws.com' }],
      [
        'bedrock',
        { ...perUserPair, BEDROCK_REVERSE_PROXY: 'gateway.example.com' },
        { endpointHost: 'bedrock-runtime.eu-west-1.amazonaws.com' },
      ],
      [
        'anthropic',
        { ANTHROPIC_API_KEY: 'user_provided', ANTHROPIC_BASE_URL: GATEWAY },
        { anthropicApiUrl: 'https://api.anthropic.com' },
      ],
      ['azureOpenAI', { AZURE_API_KEY: 'user_provided' }, { azureOpenAIApiInstanceName: 'other' }],
      ['azureOpenAI', { AZURE_API_KEY: 'user_provided' }, { azureOpenAIBasePath: SUMMARY }],
      ['google', { GOOGLE_KEY: 'user_provided' }, { endpoint: 'summary.example.com' }],
    ])(
      'makes no summary, with one warning, when only the user of the %s agent has credentials',
      async (endpoint, env, parameters) => {
        if (endpoint === 'google') {
          entered.google = JSON.stringify({
            GOOGLE_SERVICE_KEY: { project_id: 'p', client_email: 'user', private_key: 'unused' },
          });
        }
        const { input } = await send(endpoint, env, { parameters });
        delete entered.google;
        expect(input.summarizationEnabled).toBe(false);
        expect(logger.warn).toHaveBeenCalledTimes(1);
      },
    );

    it.each<[string, string, Record<string, string>, Record<string, string>]>([
      ['OPENAI_BASE_URL', 'openAI', { OPENAI_API_KEY: 'user_provided' }, { baseURL: GATEWAY }],
      [
        'ANTHROPIC_BASE_URL',
        'anthropic',
        { ANTHROPIC_API_KEY: 'user_provided' },
        { anthropicApiUrl: GATEWAY },
      ],
    ])(
      'keeps the client of the agent at the address %s sets',
      async (name, endpoint, env, parameters) => {
        const { requests } = await send(endpoint, { ...env, [name]: GATEWAY }, { parameters });
        expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
        expect(JSON.stringify([...requests[0].headers])).toContain('user-key');
      },
    );

    it('sends to one address when the parameters hold two for the OpenAI client', async () => {
      const { requests } = await send(
        'openAI',
        { OPENAI_API_KEY: 'user_provided' },
        { parameters: { baseURL: `${OPENAI}/v1`, baseUrl: SUMMARY } },
      );
      expect(requests.map(({ origin }) => origin)).toEqual([OPENAI]);
    });

    it.each([
      ['xai', 'user_provided'],
      ['deepseek', 'user_provided'],
      ['mistral', 'user_provided'],
      ['openrouter', ''],
    ])(
      'makes no summary on a custom endpoint named %s without a key of the server: "%s"',
      async (name, apiKey) => {
        const env = {
          OPENAI_API_KEY: 'server-key',
          XAI_API_KEY: 'server-key',
          DEEPSEEK_API_KEY: 'server-key',
          MISTRAL_API_KEY: 'server-key',
        };
        const { input, requests } = await send(
          'openAI',
          env,
          { provider: name, parameters: { apiKey: 'set-key' } },
          { custom: [{ name, baseURL: GATEWAY, apiKey }] as TEndpoint[] },
        );
        expect(input.summarizationEnabled).toBe(false);
        expect(JSON.stringify(input.summarizationConfig)).not.toContain('set-key');
        expect(requests).toEqual([]);
        expect(logger.warn).toHaveBeenCalledTimes(1);
      },
    );

    it('takes the key of the summary to its address for a Google agent on Vertex AI', async () => {
      const account = { project_id: 'p', client_email: 'agent@example.com', private_key: 'unused' };
      const env = { GOOGLE_SERVICE_KEY_FILE: JSON.stringify(account) };
      const { requests } = await send('google', env, {
        parameters: { baseUrl: SUMMARY, apiKey: 'set-key' },
      });
      expect(requests.map(({ origin }) => origin)).toEqual([SUMMARY]);

      const { input } = await send('google', env, {
        parameters: { endpoint: 'summary.example.com', apiKey: 'set-key' },
      });
      expect(input.summarizationEnabled).toBe(false);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it.each<[string, SummarizationConfig]>([
      ['anthropic', { parameters: { anthropicApiUrl: SUMMARY, apiKey: 'set-key' } }],
      [
        'openAI',
        { provider: 'anthropic', parameters: { anthropicApiUrl: SUMMARY, apiKey: 'set-key' } },
      ],
      ['openAI', { provider: 'Other' }],
    ])(
      'leaves the Anthropic token of the server out elsewhere, for an agent on %s: %j',
      async (endpoint, summarization) => {
        const env = {
          OPENAI_API_KEY: 'server-key',
          ANTHROPIC_API_KEY: 'server-key',
          ANTHROPIC_AUTH_TOKEN: 'server-token',
        };
        const { requests } = await send(endpoint, env, summarization);
        expect(requests).toHaveLength(1);
        expect(requests[0].headers.get('x-api-key')).toMatch(/^(?:set|other)-key$/);
        expect(requests[0].headers.get('authorization')).toBeNull();
      },
    );

    /** What the client libraries read from the environment. */
    const variables = {
      OPENAI_API_KEY: 'server-key',
      OPENAI_ORG_ID: 'server-org-id',
      OPENAI_PROJECT_ID: 'server-project',
      OPENAI_ORGANIZATION: 'server-organization',
      OPENAI_CUSTOM_HEADERS: 'X-Server: server-header\nAuthorization: Bearer server-openai',
      ANTHROPIC_API_KEY: 'server-key',
      ANTHROPIC_AUTH_TOKEN: 'server-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Server: server-header\nx-api-key: server-anthropic',
    };
    const compatible = {
      name: 'Compatible',
      baseURL: `${OTHER}/v1`,
      apiKey: 'other-key',
    } as TEndpoint;
    const withCompatible = { ...served, custom: [...served.custom, compatible] };
    const atSummary = { baseURL: `${SUMMARY}/v1`, apiKey: 'set-key' };
    const atNative = { anthropicApiUrl: SUMMARY, apiKey: 'set-key' };

    it.each<[string, SummarizationConfig, string]>([
      ['anthropic', { parameters: atNative }, 'set-key'],
      ['openAI', { provider: 'anthropic', parameters: atNative }, 'set-key'],
      ['openAI', { provider: 'Other' }, 'other-key'],
      ['openAI', { provider: 'Other', parameters: { apiKey: 'set-key' } }, 'set-key'],
      ['openAI', { parameters: atSummary }, 'set-key'],
      ['anthropic', { provider: 'openAI', parameters: atSummary }, 'set-key'],
      ['anthropic', { provider: 'Compatible' }, 'other-key'],
      ['anthropic', { provider: 'Compatible', parameters: { apiKey: 'set-key' } }, 'set-key'],
      ['Compatible', {}, 'other-key'],
      ['Compatible', { parameters: { apiKey: 'set-key' } }, 'set-key'],
      ['Compatible', { parameters: { baseURL: `${OTHER}/v1`, apiKey: 'set-key' } }, 'set-key'],
      ['Other', { parameters: { apiKey: 'set-key' } }, 'set-key'],
      ['Bearer', {}, 'user-key'],
    ])(
      'sends only what is configured for the address, for an agent on %s: %j',
      async (endpoint, summarization, key) => {
        const { requests } = await send(endpoint, variables, summarization, withCompatible);
        expect(requests).toHaveLength(1);
        const sent = JSON.stringify([...requests[0].headers]);
        expect(sent).not.toContain('server-');
        expect(sent).toContain(key);
      },
    );

    it.each(['Compatible', 'Other'])(
      'sends the key set for the summary when a header variable holds the same one, for an agent on %s',
      async (endpoint) => {
        const same = {
          ...variables,
          OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer set-key',
          ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: set-key',
        };
        const summarization = { parameters: { apiKey: 'set-key' } };
        const { requests } = await send(endpoint, same, summarization, withCompatible);
        expect(requests).toHaveLength(1);
        const sent = JSON.stringify([...requests[0].headers]);
        expect(sent).toContain('set-key');
        expect(sent).not.toContain('other-key');
      },
    );

    describe('on a stored Azure group, when a header variable holds the key', () => {
      const summarizeOnGroup = async (
        key: string,
        endpoint: string,
        summarization: SummarizationConfig,
        additionalHeaders?: Record<string, string>,
      ) => {
        const env = { ...variables, OPENAI_CUSTOM_HEADERS: `api-key: ${key}` };
        const group = {
          apiKey: 'group-key',
          instanceName: 'g',
          version: '2024-10-21',
          baseURL: `${OTHER}/openai/deployments/\${DEPLOYMENT_NAME}`,
          models: { m: { deploymentName: 'one' }, other: { deploymentName: 'two' } },
          additionalHeaders,
        };
        const modelGroupMap = { m: { group: 'g' }, other: { group: 'g' } };
        const azureOpenAI = { groupMap: { g: group }, modelGroupMap };
        const endpoints = { azureOpenAI } as unknown as AppConfig['endpoints'];
        const appConfig = { ...makeAppConfig([]), endpoints, config: { endpoints: {} } };
        jest.replaceProperty(process, 'env', env);
        const { getOptions } = getProviderConfig({
          provider: 'azureOpenAI',
          appConfig: appConfig as AppConfig,
        });
        const options = await getOptions({
          endpoint: 'azureOpenAI',
          model_parameters: { model: 'm' },
          runtime: { appConfig, user: { id: 'user-1' }, requestBody: {} },
          db: {},
        } as unknown as Parameters<typeof getOptions>[0]);
        const onGroup = makeAgent({
          endpoint,
          model: 'm',
          provider: Providers.AZURE,
          azureOptions: options.azureOptions,
          model_parameters: { ...options.llmConfig, configuration: options.configOptions },
        });
        const { requests } = await summarize({
          env,
          agent: endpoint === 'azureOpenAI' ? onGroup : onGateway('openAI', endpoint),
          served: endpoints,
          configured: {},
          summarization: {
            ...summarization,
            parameters: { streaming: false, ...summarization.parameters },
          },
          configuredSummarization: {},
        });
        expect(requests.map(({ origin }) => origin)).toEqual([OTHER]);
        return requests[0].headers.get('api-key');
      };
      const agents = ['openAI', 'azureOpenAI'];

      it.each([
        ['openAI', 'm', 'azureOpenAIApiKey'],
        ['openAI', 'other', 'azureOpenAIApiKey'],
        ['openAI', 'm', 'apiKey'],
        ['azureOpenAI', 'm', 'azureOpenAIApiKey'],
        ['azureOpenAI', 'one', 'azureOpenAIApiKey'],
        ['azureOpenAI', 'other', 'azureOpenAIApiKey'],
        ['azureOpenAI', 'm', 'apiKey'],
        ['azureOpenAI', 'other', 'apiKey'],
      ])(
        'sends the one of the summary, for an agent on %s: %s, %s',
        async (endpoint, model, name) => {
          const named = { provider: 'azureOpenAI', model, parameters: { [name]: 'set-key' } };
          expect(await summarizeOnGroup('set-key', endpoint, named)).toBe('set-key');
        },
      );

      it.each(agents)(
        'sends the one of the group over a configured header, for %s',
        async (endpoint) => {
          const headers = { 'api-key': 'header-key' };
          const named = { provider: 'azureOpenAI', model: 'm' };
          expect(await summarizeOnGroup('group-key', endpoint, named, headers)).toBe('group-key');
        },
      );
    });

    it.each<[string, SummarizationConfig]>([
      ['Compatible', { provider: 'anthropic', parameters: {} }],
      ['Other', { provider: 'openAI' }],
      ['Other', { provider: 'openAI', parameters: { baseURL: 'https://api.openai.com/v1' } }],
    ])(
      'keeps the variables for the built-in endpoint, for an agent on %s: %j',
      async (endpoint, summarization) => {
        const { requests } = await send(endpoint, variables, summarization, withCompatible);
        expect(requests).toHaveLength(1);
        expect(requests[0].headers.get('x-server')).toBe('server-header');
      },
    );

    it('knows the address OPENAI_BASE_URL sets for an Azure agent, too', async () => {
      const env = {
        OPENAI_API_KEY: 'server-key',
        OPENAI_BASE_URL: `${GATEWAY}/v1`,
        AZURE_API_KEY: 'server-key',
        AZURE_OPENAI_API_VERSION: '2024-10-21',
        AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
        AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
      };
      const teams = async (baseURL: string) => {
        const { requests } = await send('azureOpenAI', env, {
          provider: 'openAI',
          parameters: { baseURL },
        });
        return requests.map(({ origin, headers }) => [origin, headers.get('x-team')]);
      };
      expect(await teams(`${GATEWAY}/v1`)).toEqual([[GATEWAY, 'shared']]);
      expect(await teams(`${OPENAI}/v1`)).toEqual([[OPENAI, null]]);
    });

    it('leaves the query of an Azure address at that address', async () => {
      const { requests } = await send(
        'azureOpenAI',
        {
          AZURE_API_KEY: 'server-key',
          AZURE_OPENAI_API_VERSION: '2024-10-21',
          AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
          AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
          AZURE_OPENAI_BASEURL: `${GATEWAY}/openai/v1?token=server-query`,
        },
        {
          parameters: {
            apiKey: 'set-key',
            useResponsesApi: false,
            baseURL: `${SUMMARY}/openai/deployments/\${DEPLOYMENT_NAME}`,
          },
        },
        served,
        { useResponsesApi: true },
      );
      expect(requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
      expect(requests[0].search).not.toContain('server-query');
    });

    it.each<[string, unknown]>([
      ['Bearer', { apiKey: null }],
      ['Native', { apiKey: null }],
      ['Compatible', { apiKey: null }],
      ['Compatible', { configuration: 'text' }],
      ['deepseek', { apiKey: false }],
    ])(
      'keeps the key of the %s agent at its address when the summary sets no usable one: %j',
      async (endpoint, parameters) => {
        const entry = { baseURL: GATEWAY, apiKey: 'user_provided' };
        const { requests } = await send(
          endpoint,
          {
            OPENAI_API_KEY: 'server-key',
            ANTHROPIC_API_KEY: 'server-key',
            DEEPSEEK_API_KEY: 'server-key',
          },
          { parameters } as SummarizationConfig,
          {
            custom: [
              native('Bearer', { ...entry, bearerAuth: true }),
              native('Native', entry),
              { name: 'Compatible', ...entry } as TEndpoint,
              { name: 'deepseek', ...entry } as TEndpoint,
            ],
          },
        );
        expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
        const sent = JSON.stringify([...requests[0].headers]);
        expect(sent).toContain('user-key');
        expect(sent).not.toContain('server-key');
      },
    );

    it('keeps the headers of an Azure group when a setting its client does not read is set', async () => {
      const group = {
        apiKey: 'group-key',
        instanceName: 'group-instance',
        version: '2025-04-01-preview',
        additionalHeaders: { 'X-Group': 'own' },
        models: { 'gpt-6-astra': { deploymentName: 'astra' } },
      };
      const azureOpenAI = {
        isValid: true,
        errors: [],
        modelNames: ['gpt-6-astra'],
        modelGroupMap: { 'gpt-6-astra': { group: 'azure' } },
        groupMap: { azure: group },
      };
      const { requests } = await send(
        'openAI',
        { OPENAI_API_KEY: 'server-key' },
        {
          provider: 'azureOpenAI',
          model: 'gpt-6-astra',
          parameters: { azureOpenAIBasePath: SUMMARY },
        },
        { ...served, azureOpenAI } as AppConfig['endpoints'],
      );
      expect(requests.map(({ origin }) => origin)).toEqual([
        'https://group-instance.openai.azure.com',
      ]);
      expect(requests[0].headers.get('x-group')).toBe('own');
    });

    it('keeps the client of the agent at its own address, and its settings at another', async () => {
      const env = { ANTHROPIC_API_KEY: 'server-key' };
      const own = await send(
        'anthropic',
        { ...env, ANTHROPIC_API_KEY: 'user_provided', ANTHROPIC_REVERSE_PROXY: GATEWAY },
        { parameters: { anthropicApiUrl: `${GATEWAY}/` } },
      );
      expect(own.requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(own.requests[0].headers.get('x-api-key')).toBe('user-key');
      expect(own.requests[0].headers.get('x-team')).toBe('shared');

      const other = await send('anthropic', env, { parameters: { anthropicApiUrl: SUMMARY } });
      expect(other.requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
      expect(other.requests[0].headers.get('x-api-key')).toBe('server-key');
      expect(other.requests[0].headers.get('anthropic-beta')).toBe(
        own.requests[0].headers.get('anthropic-beta'),
      );
      expect(other.requests[0].headers.get('x-team')).toBeNull();
    });

    it.each(['azureOpenAI', 'openAI'])(
      'leaves the headers of the %s endpoint at the address of that endpoint',
      async (provider) => {
        const env = {
          OPENAI_API_KEY: 'server-key',
          AZURE_API_KEY: 'server-key',
          AZURE_OPENAI_API_INSTANCE_NAME: 'server-instance',
          AZURE_OPENAI_API_DEPLOYMENT_NAME: 'server-deployment',
          AZURE_OPENAI_API_VERSION: '2024-10-21',
        };
        const { requests } = await send('azureOpenAI', env, {
          provider,
          parameters: { baseURL: `${SUMMARY}/v1` },
        });
        expect(requests.map(({ origin }) => origin)).toEqual([SUMMARY]);
        expect(requests[0].headers.get('x-team')).toBeNull();
      },
    );
  });

  it('covers headers, which go out with the key of the environment', async () => {
    const openAI = await summarize({
      ...stored,
      env: { OPENAI_REVERSE_PROXY: 'https://openai.example.com/v1' },
      agent: onGateway('openAI', 'Gateway'),
      summarization: { provider: 'openAI', parameters: withHeaders('configuration') },
    });
    expect(openAI.requests[0].origin).toBe('https://openai.example.com');
    expect(openAI.requests[0].headers.get('authorization')).toBe('Bearer openai-value');
    expect(openAI.requests[0].headers.get('x-key')).toBe('typed-value');

    const anthropic = await summarize({
      ...stored,
      env: { ANTHROPIC_REVERSE_PROXY: 'https://anthropic.example.com' },
      agent: onGateway('anthropic', 'Gateway'),
      summarization: { provider: 'anthropic', parameters: withHeaders('clientOptions') },
    });
    expect(anthropic.requests[0].origin).toBe('https://anthropic.example.com');
    expect(anthropic.requests[0].headers.get('x-api-key')).toBe('anthropic-value');
    expect(anthropic.requests[0].headers.get('x-key')).toBe('typed-value');
  });

  const azureGroups = (instanceName: string) => ({
    azureOpenAI: validateAzureGroups([
      {
        group: 'g',
        apiKey: 'k',
        instanceName,
        version: '2025-04-01-preview',
        models: { m: { deploymentName: 'd' } },
      },
    ]),
  });
  const azureAgent = makeAgent({
    provider: 'azureOpenAI',
    endpoint: 'azureOpenAI',
    model: 'm',
    model_parameters: {
      model: 'm',
      azureOpenAIApiKey: 'agent-key',
      azureOpenAIApiInstanceName: 'typed',
      azureOpenAIApiDeploymentName: 'd',
      azureOpenAIApiVersion: '2025-04-01-preview',
    },
  });

  it.each<[string, Omit<Parameters<typeof summarize>[0], 'summarization'>, string | undefined]>([
    ['no provider is named', { ...stored, agent: onGateway('openAI', 'Gateway') }, undefined],
    ['the named endpoint was moved', { ...moved, agent: makeAgent() }, 'Gateway'],
    [
      'users enter the address of the named endpoint',
      { ...personal, agent: onGateway('openAI', 'Gateway') },
      'Gateway',
    ],
    [
      'users enter the address of OpenAI',
      {
        ...none,
        env: { OPENAI_REVERSE_PROXY: 'user_provided' },
        agent: onGateway('openAI', 'openAI'),
      },
      'openAI',
    ],
    [
      'the provider has no usable key',
      { ...stored, env: { SUMMARY_KEY: '' }, agent: onGateway('openAI', 'Gateway') },
      'openAI',
    ],
    [
      'the provider runs on Vertex AI',
      {
        served: { ...custom(), anthropic: { vertexConfig: { enabled: true } } } as never,
        configured: {},
        agent: onGateway('anthropic', 'Gateway'),
      },
      'anthropic',
    ],
    [
      'the Azure group is stored',
      { served: azureGroups('typed') as never, configured: {}, agent: azureAgent },
      'azureOpenAI',
    ],
    [
      'users enter their Azure resource',
      { ...none, env: { AZURE_API_KEY: 'user_provided' }, agent: azureAgent },
      'azureOpenAI',
    ],
    [
      'the address of Google is stored',
      {
        served: { google: { baseURL: GATEWAY } } as never,
        configured: {},
        agent: makeAgent({ provider: 'google', endpoint: 'google', model: 'm' }),
      },
      'google',
    ],
  ])('turns summaries off, with one line, when %s', async (_label, options, provider) => {
    const { input, requests } = await summarize({
      ...options,
      summarization: { provider, parameters: key },
    });
    expect(input.summarizationEnabled).toBe(false);
    expect(requests).toEqual([]);
    expect(JSON.stringify(input.summarizationConfig)).not.toContain('summary-value');
    const lines = jest.mocked(logger.warn).mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => !line.includes('"summarization.parameters.apiKey"'))).toEqual([]);
    expect(lines.join()).toContain('(${SUMMARY_KEY})');
    expect(lines.join()).not.toContain('summary-value');
    expect(lines).toHaveLength(1);
  });

  it.each([
    ['openAI', undefined, 'authorization', 'Bearer summary-value'],
    ['openAI', 'openAI', 'authorization', 'Bearer summary-value'],
    ['openAI', 'Gateway', 'authorization', 'Bearer summary-value'],
    ['anthropic', 'anthropic', 'x-api-key', 'summary-value'],
  ])(
    'goes to the agent on an endpoint of librechat.yaml as set there: %s, provider %s',
    async (agent, provider, header, value) => {
      const { requests } = await summarize({
        ...own,
        agent: onGateway(agent, 'Gateway'),
        summarization: { provider, parameters: key },
      });
      expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
      expect(requests[0].headers.get(header)).toBe(value);
    },
  );

  it('goes to the stored endpoint its own stored document names', async () => {
    const { requests } = await summarize({
      ...stored,
      agent: makeAgent(),
      summarization: { provider: 'Gateway', parameters: key },
      configuredSummarization: {},
    });
    expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
  });

  it('leaves a summary without a credential on the client of the agent', async () => {
    const { requests } = await summarize({
      ...stored,
      agent: onGateway('openAI', 'Gateway'),
      summarization: { provider: 'openAI', parameters: { streaming: false } },
    });
    expect(requests.map(({ origin }) => origin)).toEqual([GATEWAY]);
    expect(requests[0].headers.get('authorization')).toBe('Bearer agent-key');
  });
});

// ---------------------------------------------------------------------------
// Suite 8: custom-endpoint provider resolution
// ---------------------------------------------------------------------------
describe('custom-endpoint provider resolution', () => {
  it('remaps a custom endpoint name to openAI and injects baseURL/apiKey', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('openAI');
    expect(config.model).toBe('llama3');

    const parameters = config.parameters as Record<string, unknown>;
    expect(parameters).toMatchObject({
      configuration: { baseURL: 'http://localhost:11434/v1' },
      apiKey: 'ollama-key',
    });
  });

  it('matches Ollama case-insensitively (via normalizeEndpointName)', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('openAI');
    expect((config.parameters as Record<string, unknown>).apiKey).toBe('ollama-key');
  });

  it('resolves non-Ollama endpoints on exact-case match', async () => {
    const appConfig = makeAppConfig([
      { name: 'Together', baseURL: 'https://api.together.ai/v1', apiKey: 'together-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Together', model: 'mixtral' },
      appConfig,
    });
    expect((agents[0].summarizationConfig as Record<string, unknown>).provider).toBe('openAI');
  });

  it('does not match non-Ollama endpoints with different casing', async () => {
    const appConfig = makeAppConfig([
      { name: 'Together', baseURL: 'https://api.together.ai/v1', apiKey: 'together-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'together', model: 'mixtral' },
      appConfig,
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('together');
    expect(config.parameters).toBeUndefined();
  });

  it('leaves known SDK providers untouched', async () => {
    const appConfig = makeAppConfig([]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'anthropic', model: 'claude' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('anthropic');
    expect(config.parameters).toBeUndefined();
  });

  it('preserves unknown provider names when appConfig is missing', async () => {
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('Ollama');
    expect(config.parameters).toBeUndefined();
  });

  it('leaves unrecognized names untouched when no matching custom endpoint exists', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'nonexistent', model: 'foo' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('nonexistent');
    expect(config.parameters).toBeUndefined();
  });

  it('extracts ${ENV_VAR} references in custom endpoint credentials', async () => {
    process.env.TEST_OLLAMA_KEY = 'resolved-key-value';
    try {
      const appConfig = makeAppConfig([
        {
          name: 'Ollama',
          baseURL: 'http://localhost:11434/v1',
          apiKey: '${TEST_OLLAMA_KEY}',
        },
      ]);
      const agents = await callAndCapture({
        summarizationConfig: { provider: 'Ollama', model: 'llama3' },
        appConfig,
      });

      const config = agents[0].summarizationConfig as Record<string, unknown>;
      const parameters = config.parameters as Record<string, unknown>;
      expect(parameters.apiKey).toBe('resolved-key-value');
    } finally {
      delete process.env.TEST_OLLAMA_KEY;
    }
  });

  it('keeps raw provider when apiKey is marked user_provided', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'user_provided' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    /**
     * Keep the raw name so the SDK raises "Unsupported LLM provider: Ollama"
     * rather than silently remapping to `openAI` and routing summaries to the
     * default backend. (User-provided creds cannot be resolved here — the
     * async DB lookup is out of scope for this synchronous code path.)
     */
    expect(config.provider).toBe('Ollama');
    expect(config.parameters).toBeUndefined();
  });

  it('keeps raw provider when env var reference cannot be resolved', async () => {
    delete process.env.UNSET_TEST_KEY;
    const appConfig = makeAppConfig([
      {
        name: 'Ollama',
        baseURL: 'http://localhost:11434/v1',
        apiKey: '${UNSET_TEST_KEY}',
      },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('Ollama');
    expect(config.parameters).toBeUndefined();
  });

  it('keeps raw provider when partial env var reference (prefix/suffix) stays unresolved', async () => {
    delete process.env.UNSET_TEST_SEGMENT;
    const appConfig = makeAppConfig([
      {
        name: 'Ollama',
        baseURL: 'https://${UNSET_TEST_SEGMENT}.example.com/v1',
        apiKey: 'ollama-key',
      },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('Ollama');
    /** Even though the baseURL is a partial-match pattern, it must not be forwarded. */
    expect(config.parameters).toBeUndefined();
  });

  it('merges overrides alongside user-supplied parameters', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'Ollama',
        model: 'llama3',
        parameters: { temperature: 0.2 },
      },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    expect(parameters).toMatchObject({
      temperature: 0.2,
      apiKey: 'ollama-key',
    });
    const configuration = parameters.configuration as Record<string, unknown>;
    expect(configuration.baseURL).toBe('http://localhost:11434/v1');
  });

  it('forwards custom-endpoint headers as configuration.defaultHeaders', async () => {
    const appConfig = makeAppConfig([
      {
        name: 'Ollama',
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'ollama-key',
        headers: { 'X-Custom-Header': 'value-123' },
      },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    const configuration = parameters.configuration as Record<string, unknown>;
    const defaultHeaders = configuration.defaultHeaders as Record<string, string>;
    expect(defaultHeaders['X-Custom-Header']).toBe('value-123');
  });

  it('runs custom-endpoint headers through resolveHeaders (not forwarded raw)', async () => {
    const { resolveHeaders } = jest.requireMock('~/utils/env') as {
      resolveHeaders: jest.Mock;
    };
    resolveHeaders.mockClear();

    const appConfig = makeAppConfig([
      {
        name: 'Ollama',
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'ollama-key',
        headers: { Authorization: 'Bearer ${TEST_PORTKEY_KEY}' },
      },
    ]);
    await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    /**
     * Templated header values must go through the same `resolveHeaders`
     * pipeline the main agent flow uses, so `${VAR}`/`{{BODY_FIELD}}`
     * references don't get forwarded verbatim to the summarization backend.
     */
    const call = resolveHeaders.mock.calls.find(
      (args: unknown[]) =>
        (args[0] as { headers?: Record<string, string> }).headers?.Authorization ===
        'Bearer ${TEST_PORTKEY_KEY}',
    );
    expect(call).toBeDefined();
  });

  it('uses the authoritative run tenant in custom-endpoint summarization headers', async () => {
    const appConfig = makeAppConfig([
      {
        name: 'Tenant Gateway',
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'gateway-key',
        headers: { 'X-Tenant-ID': '{{LIBRECHAT_USER_TENANT_ID}}' },
      },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Tenant Gateway', model: 'summary-model' },
      appConfig,
      user: { id: 'user-1', tenantId: 'stale-user-tenant' } as IUser,
      tenantId: 'request-tenant',
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    const configuration = parameters.configuration as Record<string, unknown>;

    expect(configuration.defaultHeaders).toEqual({ 'X-Tenant-ID': 'request-tenant' });
  });

  it('keeps a structured-looking native Anthropic summary key literal', async () => {
    const key = JSON.stringify({ GOOGLE_SERVICE_KEY: { project_id: 'project' } });
    const appConfig = makeAppConfig([
      {
        name: 'Claude Gateway',
        provider: EModelEndpoint.anthropic,
        baseURL: 'https://gateway.example.com/v1',
        apiKey: key,
      },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Claude Gateway', model: 'claude-sonnet-4-5' },
      appConfig,
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    expect(parameters.apiKey).toBe(key);
    expect(parameters.createClient).toBeUndefined();
  });

  it.each([
    [
      'native Anthropic custom endpoint',
      {
        name: 'Claude Gateway',
        provider: EModelEndpoint.anthropic as const,
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'gateway-key',
      },
      'clientOptions',
    ],
    [
      'OpenAI-compatible endpoint with Anthropic params',
      {
        name: 'Claude Compat Gateway',
        baseURL: 'https://compat.example.com/v1',
        apiKey: 'compat-key',
        customParams: { defaultParamsEndpoint: EModelEndpoint.anthropic as const },
      },
      'configuration',
    ],
  ])(
    'shapes summary options for the configured model on a %s',
    async (_label, endpoint, optionsKey) => {
      const appConfig = makeAppConfig([endpoint]);
      const agents = await callAndCapture({
        summarizationConfig: { provider: endpoint.name, model: 'claude-haiku-4-5' },
        appConfig,
      });
      const parameters = (agents[0].summarizationConfig as Record<string, unknown>)
        .parameters as Record<string, unknown>;
      const thinking = (parameters.thinking ??
        (parameters.modelKwargs as Record<string, unknown> | undefined)?.thinking) as
        | Record<string, unknown>
        | undefined;
      const beta = (
        (parameters[optionsKey] as Record<string, unknown> | undefined)?.defaultHeaders as
          | Record<string, string>
          | undefined
      )?.['anthropic-beta'];

      expect(parameters.maxTokens).toBeLessThanOrEqual(64000);
      expect(thinking?.type).not.toBe('adaptive');
      expect(beta ?? '').not.toContain('thinking-binding');
    },
  );

  it('forwards the primary agent id in custom-endpoint summarization headers', async () => {
    const appConfig = makeAppConfig([
      {
        name: 'Agent Gateway',
        baseURL: 'https://gateway.example.com/v1',
        apiKey: 'gateway-key',
        headers: { 'X-Agent-Id': '{{LIBRECHAT_AGENT_ID}}' },
      },
    ]);
    const agents = await callAndCapture({
      agents: [makeAgent({ id: 'agent_gateway' })],
      summarizationConfig: { provider: 'Agent Gateway', model: 'summary-model' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    const configuration = parameters.configuration as Record<string, unknown>;

    expect(configuration.defaultHeaders).toEqual({ 'X-Agent-Id': 'agent_gateway' });
  });

  it('forwards PROXY env var into summarization client configuration', async () => {
    const originalProxy = process.env.PROXY;
    process.env.PROXY = 'http://proxy.internal:3128';
    try {
      const appConfig = makeAppConfig([
        { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
      ]);
      const agents = await callAndCapture({
        summarizationConfig: { provider: 'Ollama', model: 'llama3' },
        appConfig,
      });

      const config = agents[0].summarizationConfig as Record<string, unknown>;
      const parameters = config.parameters as Record<string, unknown>;
      const configuration = parameters.configuration as Record<string, unknown>;
      /** getOpenAIConfig wires proxy through to fetchOptions.dispatcher (undici ProxyAgent). */
      expect(configuration.fetchOptions).toBeDefined();
    } finally {
      if (originalProxy === undefined) {
        delete process.env.PROXY;
      } else {
        process.env.PROXY = originalProxy;
      }
    }
  });

  it('skips overrides when summarization targets the same endpoint as the agent', async () => {
    /**
     * When summarization provider matches the agent's endpoint, we rely on
     * the SDK's self-summarize path (which reuses agentContext.clientOptions).
     * Overriding here would shallow-replace the agent's resolved configuration
     * (dynamic headers, proxy/fetch options) with yaml-only config.
     */
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      agents: [makeAgent({ provider: 'openAI', endpoint: 'Ollama' })],
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.provider).toBe('openAI');
    /** No overrides injected — SDK will pull from agentContext.clientOptions. */
    expect(config.parameters).toBeUndefined();
  });

  it('skips overrides when endpoints differ only by case for Ollama', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      agents: [makeAgent({ provider: 'openAI', endpoint: 'Ollama' })],
      summarizationConfig: { provider: 'ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.parameters).toBeUndefined();
  });

  it('applies overrides when summarization targets a different endpoint than the agent', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
      { name: 'Together', baseURL: 'https://api.together.ai/v1', apiKey: 'together-key' },
    ]);
    const agents = await callAndCapture({
      agents: [makeAgent({ provider: 'openAI', endpoint: 'Ollama' })],
      summarizationConfig: { provider: 'Together', model: 'mixtral' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    expect(parameters.apiKey).toBe('together-key');
    expect((parameters.configuration as Record<string, unknown>).baseURL).toBe(
      'https://api.together.ai/v1',
    );
  });

  it('deep-merges user configuration with endpoint-resolved configuration', async () => {
    /**
     * User-supplied `parameters.configuration.defaultQuery` must merge with —
     * not replace — the resolved `configuration` (baseURL, defaultHeaders).
     */
    const appConfig = makeAppConfig([
      {
        name: 'Ollama',
        baseURL: 'http://localhost:11434/v1',
        apiKey: 'ollama-key',
        headers: { 'X-Required-Header': 'keep-me' },
      },
    ]);
    const parameters: TestSummarizationParameters = {
      configuration: { defaultQuery: { 'api-version': '2024-06-01' } },
    };
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'Ollama',
        model: 'llama3',
        parameters: parameters as SummarizationConfig['parameters'],
      },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const resolvedParameters = config.parameters as Record<string, unknown>;
    const configuration = resolvedParameters.configuration as Record<string, unknown>;
    /** Endpoint defaults preserved... */
    expect(configuration.baseURL).toBe('http://localhost:11434/v1');
    expect((configuration.defaultHeaders as Record<string, string>)['X-Required-Header']).toBe(
      'keep-me',
    );
    /** ...alongside the user's additions. */
    expect(configuration.defaultQuery).toEqual({ 'api-version': '2024-06-01' });
  });

  it('user-supplied configuration.baseURL overrides resolved baseURL', async () => {
    /**
     * Deep-merge still lets user keys win on conflict — if a user explicitly
     * sets `configuration.baseURL` in their summarization parameters, it
     * must override the baseURL resolved from the endpoint config.
     */
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const parameters: TestSummarizationParameters = {
      configuration: { baseURL: 'https://user-override.example.com/v1' },
    };
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'Ollama',
        model: 'llama3',
        parameters: parameters as SummarizationConfig['parameters'],
      },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const resolvedParameters = config.parameters as Record<string, unknown>;
    const configuration = resolvedParameters.configuration as Record<string, unknown>;
    expect(configuration.baseURL).toBe('https://user-override.example.com/v1');
  });

  it('user-supplied summarization.parameters override endpoint defaults', async () => {
    /**
     * `getOpenAIConfig` defaults `streaming: true`, but a user who sets
     * `summarization.parameters.streaming: false` in their config has
     * explicitly opted out; the user's setting must win over endpoint
     * defaults injected from the custom endpoint config.
     */
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: {
        provider: 'Ollama',
        model: 'llama3',
        parameters: { streaming: false },
      },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    const parameters = config.parameters as Record<string, unknown>;
    expect(parameters.streaming).toBe(false);
    /** Endpoint defaults still injected for the rest. */
    expect(parameters.apiKey).toBe('ollama-key');
  });

  it('does not leak model/modelName from getOpenAIConfig defaults', async () => {
    const appConfig = makeAppConfig([
      { name: 'Ollama', baseURL: 'http://localhost:11434/v1', apiKey: 'ollama-key' },
    ]);
    const agents = await callAndCapture({
      summarizationConfig: { provider: 'Ollama', model: 'llama3' },
      appConfig,
    });

    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.model).toBe('llama3');
    const parameters = config.parameters as Record<string, unknown>;
    /** Summarization.model must win — parameters must not carry a stale model/modelName. */
    expect(parameters.model).toBeUndefined();
    expect(parameters.modelName).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Suite: built-in provider request shaping (#15598)
// ---------------------------------------------------------------------------
/**
 * A built-in provider produces no custom-endpoint config, so `getOpenAIConfig`
 * was skipped entirely and the summarizer learned neither which API its model
 * takes nor whether its endpoint is first-party. The agents SDK defaults its
 * model-specific constraints off without that declaration, so configured
 * parameters reached the model unshaped.
 *
 * These assert the declaration LibreChat emits, which is the half it owns; the
 * SDK's honoring of it is covered by its own tests.
 */
describe('built-in provider request shaping', () => {
  const anthropicAgent = () =>
    makeAgent({
      provider: 'anthropic',
      endpoint: 'anthropic',
      model: 'claude-sonnet-4.6',
      model_parameters: { model: 'claude-sonnet-4.6' },
    });

  const summarizeWith = async (
    parameters?: Record<string, unknown>,
    model = 'gpt-6-astra',
    appConfig = makeAppConfig([]),
  ): Promise<Record<string, unknown>> => {
    const agents = await callAndCapture({
      agents: [anthropicAgent()],
      appConfig,
      summarizationConfig: {
        provider: 'openAI',
        model,
        parameters: parameters as SummarizationConfig['parameters'],
      },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    return config.parameters as Record<string, unknown>;
  };

  it('declares the first-party endpoint for a cross-provider built-in summarizer', async () => {
    expect(await summarizeWith(undefined, 'gpt-4o')).toMatchObject({ firstPartyEndpoint: true });
  });

  it('routes a Responses-only model to the Responses API', async () => {
    expect(await summarizeWith()).toMatchObject({
      firstPartyEndpoint: true,
      useResponsesApi: true,
    });
  });

  it('keeps the declaration alongside a translated reasoning effort', async () => {
    /**
     * The reachable failure from #15598: `resolveReasoningParams` translates the
     * scalar effort for the summarizer, and without the declaration an effort
     * the model rejects reached it verbatim.
     */
    expect(await summarizeWith({ reasoning_effort: 'minimal' })).toMatchObject({
      firstPartyEndpoint: true,
      reasoning: { effort: 'minimal' },
    });
  });

  it.each(['none', 'minimal'])(
    'normalizes Sol 6.2 summary effort %s after user overrides',
    async (effort) => {
      const result = await summarizeWith(
        { reasoning_effort: effort, temperature: 0.7 },
        'gpt-6.2-sol',
      );
      expect(result).toMatchObject({ firstPartyEndpoint: true, reasoning: { effort: 'low' } });
      expect(result.temperature).toBeUndefined();
    },
  );

  it.each(['gpt-6.3-astra', 'gpt-6.2-astra'])(
    'normalizes %s summary controls after user overrides',
    async (model) => {
      const result = await summarizeWith({ reasoning_effort: 'none', temperature: 0.7 }, model);
      expect(result).toMatchObject({ firstPartyEndpoint: true, reasoning: { effort: 'low' } });
      expect(result.temperature).toBeUndefined();
    },
  );

  it('clears inherited unsupported controls when switching summaries to Sol 6.2', async () => {
    const sourceModel = 'gpt-6.1-sol';
    const { llmConfig } = getOpenAIConfig(
      'test-key',
      {
        streaming: false,
        modelOptions: {
          model: sourceModel,
          reasoning_effort: ReasoningEffort.none,
          temperature: 0.7,
        },
        addParams: { modelKwargs: { reasoning: { effort: 'none' }, temperature: 0.7 } },
      },
      EModelEndpoint.openAI,
    );
    const agents = await callAndCapture({
      agents: [makeAgent({ model: sourceModel, model_parameters: llmConfig })],
      appConfig: makeAppConfig([]),
      summarizationConfig: {
        provider: 'openAI',
        model: 'gpt-6.2-sol',
        parameters: { reasoning_effort: 'none' },
      },
    });
    const config = agents[0].summarizationConfig;
    expect(config).toMatchObject({
      parameters: {
        reasoning: { effort: 'low' },
        modelKwargs: { reasoning: { effort: 'low' } },
      },
    });
    expect(config).toHaveProperty('parameters.temperature', undefined);
    expect(config).not.toHaveProperty('parameters.modelKwargs.temperature');
    expect(llmConfig.modelKwargs).toHaveProperty('reasoning.effort', 'none');
  });

  it('keeps Sol gateway summary controls unchanged', async () => {
    const result = await summarizeWith(
      { baseURL: 'https://gateway.internal/v1', reasoning_effort: 'none', temperature: 0.7 },
      'gpt-6.2-sol',
    );
    expect(result).toMatchObject({ reasoning: { effort: 'none' }, temperature: 0.7 });
  });

  it('does not claim a first-party endpoint behind a user configuration.baseURL', async () => {
    const parameters = await summarizeWith({
      configuration: { baseURL: 'https://gateway.internal/v1' },
    });
    expect(parameters.firstPartyEndpoint).toBeUndefined();
    expect(parameters.configuration).toMatchObject({
      baseURL: 'https://gateway.internal/v1',
      fetchOptions: { dispatcher: expect.any(Object) },
    });
  });

  it('does not claim a first-party endpoint behind a user baseURL', async () => {
    expect(await summarizeWith({ baseURL: 'https://gateway.internal/v1' })).toEqual({
      baseURL: 'https://gateway.internal/v1',
      configuration: {
        baseURL: 'https://gateway.internal/v1',
        fetchOptions: { dispatcher: expect.any(Object) },
        organization: null,
        project: null,
      },
    });
  });

  it('adds only transport policy while leaving credentials and model selection to the client', async () => {
    const parameters = await summarizeWith();
    expect(parameters.apiKey).toBeUndefined();
    expect(parameters.model).toBeUndefined();
    expect(parameters.modelName).toBeUndefined();
    expect(parameters.streaming).toBeUndefined();
    expect(parameters.configuration).toEqual({
      fetchOptions: { dispatcher: expect.any(Object) },
    });
  });

  it.each([
    { bodyTimeout: 900_000, headersTimeout: 300_000 },
    { bodyTimeout: 1_800_000, headersTimeout: 120_000 },
    { bodyTimeout: 0, headersTimeout: 0 },
  ])('forwards the cross-provider timeout policy %j', async (transportTimeouts) => {
    const appConfig = makeAppConfig([]);
    appConfig.endpoints!.agents = {
      modelResponseBodyTimeoutMs: transportTimeouts.bodyTimeout,
      modelResponseHeadersTimeoutMs: transportTimeouts.headersTimeout,
    };
    const parameters = await summarizeWith(undefined, 'gpt-4o', appConfig);
    const expected = getOpenAIConfig('unused', { transportTimeouts });
    const configuration = parameters.configuration as NonNullable<OpenAIConfiguration>;
    expect(configuration.fetchOptions?.dispatcher).toBe(
      expected.configOptions?.fetchOptions?.dispatcher,
    );
  });

  it('leaves a same-endpoint summarizer on the agent client options', async () => {
    const agents = await callAndCapture({
      appConfig: makeAppConfig([]),
      summarizationConfig: { provider: 'openAI', model: 'gpt-6-astra' },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.parameters).toBeUndefined();
  });

  it('leaves out sampling controls a GPT-5.1 summarizer rejects beside its effort', async () => {
    const parameters = await summarizeWith(
      { reasoning_effort: 'high', temperature: 0.7 },
      'gpt-5.1',
    );

    expect(parameters).toMatchObject({ modelKwargs: { reasoning_effort: 'high' } });
    expect(parameters.temperature).toBeUndefined();
  });

  it('routes a reasoning model the way the agent flow would', async () => {
    /** `getOpenAIConfig` reads the effort from modelOptions, not from the merged
     * parameters, so it has to be handed the summarizer's own effort. */
    expect(await summarizeWith({ reasoning_effort: 'medium' }, 'gpt-5.6')).toMatchObject({
      firstPartyEndpoint: true,
      useResponsesApi: true,
      reasoning: { effort: 'medium' },
    });
  });

  it('withholds the declaration when a reverse proxy serves the built-in endpoint', async () => {
    process.env.OPENAI_REVERSE_PROXY = 'https://gateway.internal/v1';
    try {
      expect(await summarizeWith()).toEqual({
        configuration: {
          baseURL: 'https://gateway.internal/v1',
          fetchOptions: { dispatcher: expect.any(Object) },
        },
      });
    } finally {
      delete process.env.OPENAI_REVERSE_PROXY;
    }
  });

  it('declares nothing for an agent whose custom endpoint normalized to openAI', async () => {
    /**
     * `initializeAgent` rewrites a custom-endpoint agent's provider to `openAI`
     * while its endpoint keeps the custom name. With summarization omitted, the
     * summarizer reuses that agent's client — which points at the gateway, not
     * at OpenAI.
     */
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          provider: 'openAI',
          endpoint: 'MyGateway',
          model: 'gpt-6-astra',
          model_parameters: { model: 'gpt-6-astra' },
        }),
      ],
      appConfig: makeAppConfig([
        { name: 'MyGateway', baseURL: 'https://gateway.internal/v1', apiKey: 'gw-key' },
      ]),
      summarizationConfig: { model: 'gpt-6-astra' },
    });
    const config = agents[0].summarizationConfig as Record<string, unknown>;
    expect(config.parameters).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Suite 8: subagentConfigs
// ---------------------------------------------------------------------------
describe('subagentConfigs', () => {
  const isolatedSearch = {
    name: 'tool_search',
    description: expect.stringContaining('other: deep_tool'),
  };

  it('is undefined when subagents are not enabled', async () => {
    const agents = await callAndCapture({});
    expect(agents[0].subagentConfigs).toBeUndefined();
  });

  it('keeps the poll tool available for existing tasks after spawning is disabled', async () => {
    const agents = await callAndCapture({
      subagentTasks: {
        store: new InMemorySubagentTaskStore(),
        scopeId: 'existing-task-scope',
      },
    });

    expect(agents[0].subagentConfigs).toBeUndefined();
    expect(agents[0].toolDefinitions).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'check_background_task' })]),
    );
  });

  it('adds self-spawn when enabled and allowSelf defaults to true', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ subagents: { enabled: true } })],
    });
    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(Array.isArray(configs)).toBe(true);
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({ self: true, type: 'self' });
  });

  it('lets self-spawn reuse the parent agent subagents', async () => {
    const child = makeAgent({
      id: 'agent_child',
      name: 'Researcher',
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });

    const configs = agents[0].subagentConfigs as Array<{
      self?: boolean;
      allowNested?: boolean;
      agentInputs?: { subagentConfigs?: Array<{ type?: string }> };
    }>;
    const selfConfig = configs.find((config) => config.self);

    expect(selfConfig?.allowNested).toBe(true);
    expect(selfConfig?.agentInputs?.subagentConfigs).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'agent_child' })]),
    );
  });

  it('hands the SDK a copy that can reach the subagents but not spawn another copy', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [makeAgent({ id: 'agent_child', name: 'Researcher' })],
        }),
      ],
    });
    const configs = agents[0].subagentConfigs as SubagentConfig[];
    const selfConfig = configs.find((config) => config.self === true);

    expect(selfConfig?.description).toMatch(/The copy can delegate to the same subagents\.$/);
    const copy = buildChildInputs(selfConfig as BuildChildInput, 'agent_1', MAX_SUBAGENT_DEPTH);
    expect(copy.subagentConfigs?.map((config) => config.type)).toEqual(['agent_child']);
    expect(copy.maxSubagentDepth).toBe(MAX_SUBAGENT_DEPTH - 1);
  });

  it('leaves the copy without subagents when subagentSelfNesting is off, and says so', async () => {
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [makeAgent({ id: 'agent_child', name: 'Researcher' })],
        }),
      ],
      appConfig: { endpoints: { agents: { subagentSelfNesting: false } } } as AppConfig,
    });
    const configs = agents[0].subagentConfigs as SubagentConfig[];
    const selfConfig = configs.find((config) => config.self === true);

    expect(configs.map((config) => config.type)).toEqual(['self', 'agent_child']);
    expect(selfConfig?.allowNested).toBeUndefined();
    expect(selfConfig?.agentInputs).toBeUndefined();
    expect(selfConfig?.description).toMatch(/The copy cannot delegate to subagents;/);
  });

  it('says nothing about delegation for a copy of an agent with no subagents', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ subagents: { enabled: true } })],
    });
    const [selfConfig] = agents[0].subagentConfigs as SubagentConfig[];

    expect(selfConfig.allowNested).toBeUndefined();
    expect(selfConfig.description).not.toMatch(/delegate/);
  });

  it('promises a copy subagents only where every path to it leaves a hop to spend', async () => {
    const root = makeSubagentChain(MAX_SUBAGENT_DEPTH);
    const chain: TestRunAgent[] = [root];
    while (chain[chain.length - 1].subagentAgentConfigs?.[0] != null) {
      chain.push(chain[chain.length - 1].subagentAgentConfigs![0]);
    }
    for (const agent of chain.slice(0, -1)) {
      (agent.subagents as { allowSelf: boolean }).allowSelf = true;
    }
    const agents = await callAndCapture({ agents: [root] });

    /** `levels[n]` holds the self entry and the saved child of the agent `n` hops below the root. */
    const levels: { copy: SubagentConfig; child: SubagentConfig }[] = [];
    let configs = agents[0].subagentConfigs as SubagentConfig[] | undefined;
    while (configs != null) {
      const copy = configs.find((config) => config.self === true);
      const child = configs.find((config) => config.self !== true);
      if (copy == null || child == null) {
        break;
      }
      levels.push({ copy, child });
      configs = child.agentInputs?.subagentConfigs as SubagentConfig[] | undefined;
    }

    expect(levels).toHaveLength(MAX_SUBAGENT_DEPTH);
    expect(levels.map(({ copy }) => copy.allowNested === true)).toEqual(
      levels.map((_, depth) => 2 * depth + 1 < MAX_SUBAGENT_DEPTH),
    );
    for (const { copy } of levels) {
      expect(copy.description).toMatch(
        copy.allowNested === true
          ? /The copy can delegate to the same subagents\.$/
          : /The copy cannot delegate to subagents;/,
      );
    }

    /**
     * The longest path to each agent goes through the copy of every agent above that has one to
     * give. Counted down by the SDK itself, a promised copy still has a hop left at the end.
     */
    const spend = (config: SubagentConfig, hops: number): number =>
      buildChildInputs(config as BuildChildInput, 'agent_chain', hops).maxSubagentDepth ?? 0;
    let hops: number = MAX_SUBAGENT_DEPTH;
    for (const { copy, child } of levels) {
      if (copy.allowNested === true) {
        hops = spend(copy, hops);
        expect(hops).toBeGreaterThan(0);
      }
      hops = spend(child, hops);
    }
  });

  it('omits self-spawn when allowSelf is false', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ subagents: { enabled: true, allowSelf: false } })],
    });
    expect(agents[0].subagentConfigs).toBeUndefined();
  });

  it('adds explicit subagent configs with agentInputs', async () => {
    const child = makeAgent({
      id: 'agent_child',
      name: 'Researcher',
      description: 'Deep web research',
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });
    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      type: 'agent_child',
      name: 'Researcher',
      description: 'Deep web research',
    });
    expect(configs[0].agentInputs).toBeDefined();
    expect(configs[0].self).toBeUndefined();
  });

  it('adds explicit lazy subagent descriptors without eager agent inputs', async () => {
    const resolve = jest
      .fn()
      .mockResolvedValue(
        makeAgent({ id: 'agent_child', name: 'Researcher', description: 'Deep web research' }),
      );
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          lazySubagentConfigs: [
            {
              id: 'agent_child',
              name: 'Researcher',
              description: 'Deep web research',
              configId: 'agent_child:3:fingerprint',
              resolve,
            },
          ],
        }),
      ],
    });
    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      type: 'agent_child',
      configId: 'agent_child:3:fingerprint',
      allowNested: true,
    });
    expect(configs[0].agentInputs).toBeUndefined();
    expect(configs[0].resolveAgentInputs).toBeInstanceOf(Function);
    expect(resolve).not.toHaveBeenCalled();

    const childInputs = await (
      configs[0].resolveAgentInputs as (context: never) => Promise<{
        name?: string;
      }>
    )({ signal: new AbortController().signal } as never);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(childInputs.name).toBe('Researcher');
  });

  it.each([
    ['foreground', undefined],
    [
      'detached',
      {
        store: new InMemorySubagentTaskStore(),
        scopeId: 'file-context-task-scope',
      } satisfies SubagentTaskConfig,
    ],
  ])("preserves a lazy child's prepared File Context in %s execution", async (_mode, tasks) => {
    const fileContext = 'Attached document(s):\n```md\n# "child.txt"\nChild-only facts\n\n```';
    const resolve = jest.fn().mockResolvedValue(
      makeAgent({
        id: 'agent_child',
        name: 'Researcher',
        additional_instructions: fileContext,
      }),
    );
    const agents = await callAndCapture({
      subagentTasks: tasks,
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          lazySubagentConfigs: [
            {
              id: 'agent_child',
              name: 'Researcher',
              description: 'Uses private File Context',
              configId: 'agent_child:3:fingerprint',
              resolve,
            },
          ],
        }),
      ],
    });
    const [config] = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    const childInputs = await (
      config.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
    )({ signal: new AbortController().signal } as never);

    expect(childInputs.additional_instructions).toBe(fileContext);
  });

  it('preserves prepared File Context for an eager legacy subagent', async () => {
    const fileContext = 'Attached document(s):\n```md\n# "child.txt"\nLegacy child facts\n\n```';
    const child = makeAgent({
      id: 'agent_child',
      name: 'Researcher',
      additional_instructions: fileContext,
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });
    const [config] = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    const childInputs = config.agentInputs as Record<string, unknown>;

    expect(childInputs.additional_instructions).toBe(fileContext);
  });

  it('uses a fresh expansion budget for each lazy descriptor resolution', async () => {
    const nestedDescriptors = Array.from({ length: 99 }, (_, index) => ({
      id: `agent_nested_${index}`,
      name: `Nested ${index}`,
      description: 'Nested lazy child',
      configId: `agent_nested_${index}:1:fingerprint`,
      resolve: jest.fn(),
    }));
    const resolve = jest.fn().mockResolvedValue(
      makeAgent({
        id: 'agent_child',
        subagents: { enabled: true, allowSelf: false },
        lazySubagentConfigs: nestedDescriptors,
      }),
    );
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          lazySubagentConfigs: [
            {
              id: 'agent_child',
              name: 'Child',
              description: 'Lazy child',
              configId: 'agent_child:1:fingerprint',
              resolve,
            },
          ],
        }),
      ],
    });
    const resolveAgentInputs = (agents[0].subagentConfigs as Array<Record<string, unknown>>)[0]
      .resolveAgentInputs as (context: never) => Promise<unknown>;
    const context = { signal: new AbortController().signal } as never;

    await expect(resolveAgentInputs(context)).resolves.toBeDefined();
    await expect(resolveAgentInputs(context)).resolves.toBeDefined();
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('uses pristine top-level inputs for a graph resolved by a lazy child', async () => {
    const topLevelMember = makeAgent({
      id: 'agent_top_level_member',
      hasDeferredTools: true,
      toolDefinitions: [{ name: 'tool_search' }],
      toolRegistry: new Map([['deep_tool', { name: 'deep_tool', defer_loading: true }]]),
    });
    const definition = {
      type: 'late_team',
      name: 'Late team',
      description: 'Resolves after the parent input is built',
      agent_ids: [topLevelMember.id],
      edges: [],
      entry_agent_id: topLevelMember.id,
      result_agent_id: topLevelMember.id,
    };
    const resolve = jest.fn().mockResolvedValue(
      makeAgent({
        id: 'agent_lazy_parent',
        subagents: { enabled: true, allowSelf: false, graphs: [definition] },
        subagentGraphConfigs: [{ definition, memberConfigs: [topLevelMember] }],
      }),
    );
    const parent = makeAgent({
      id: 'agent_parent',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_lazy_parent'] },
      lazySubagentConfigs: [
        {
          id: 'agent_lazy_parent',
          name: 'Lazy parent',
          description: 'Lazy graph owner',
          configId: 'agent_lazy_parent:1:fingerprint',
          resolve,
        },
      ],
    });

    const agents = await callAndCapture({
      agents: [topLevelMember, parent],
      messages: [],
      discoveredToolNames: ['deep_tool'],
    });
    const lazyConfig = (agents[1].subagentConfigs as Array<Record<string, unknown>>)[0];
    const resolvedInputs = await (
      lazyConfig.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
    )({ signal: new AbortController().signal } as never);
    const graphConfig = (resolvedInputs.subagentConfigs as Array<Record<string, unknown>>)[0];
    const memberInput = (graphConfig.agents as Array<Record<string, unknown>>)[0];
    const memberRegistry = memberInput.toolRegistry as Map<string, { defer_loading?: boolean }>;

    expect(
      (agents[0].toolRegistry as Map<string, { defer_loading?: boolean }>).get('deep_tool'),
    ).toMatchObject({ defer_loading: false });
    expect(memberRegistry.get('deep_tool')).toMatchObject({ defer_loading: true });
    expect(memberInput.toolDefinitions).toMatchObject([isolatedSearch]);
  });

  it('advertises graph teams without enabling ordinary self-spawn or explicit agents', async () => {
    const member = makeAgent({ id: 'graph_only_member' });
    const definition = {
      type: 'graph_only',
      name: 'Graph only',
      description: 'Delegate a team',
      agent_ids: [member.id],
      edges: [],
      entry_agent_id: member.id,
      result_agent_id: member.id,
    };
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          id: 'parent',
          subagents: {
            enabled: false,
            graphsEnabled: true,
            allowSelf: true,
            agent_ids: ['unused'],
            graphs: [definition],
          },
          subagentGraphConfigs: [{ definition, memberConfigs: [member] }],
        }),
      ],
    });
    expect(agents[0].subagentConfigs).toHaveLength(1);
    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(configs[0]).toMatchObject({ kind: 'graph', type: 'graph_only' });
  });

  it('builds lazy graph inputs from initialized members instead of capability metadata', async () => {
    const childId = 'agent_lazy_capability_parent';
    const memberId = 'agent_lazy_capability_member';
    const metadata = makeAgent({ id: memberId, codeEnvAvailable: true });
    const initializedMember = makeAgent({
      id: memberId,
      codeEnvAvailable: true,
      toolDefinitions: [{ name: 'initialized_tool' }],
      toolRegistry: new Map([['initialized_tool', { name: 'initialized_tool' }]]),
    });
    const definition = {
      type: 'capability_team',
      name: 'Capability team',
      description: 'Uses the initialized member runtime',
      agent_ids: [childId, memberId],
      edges: [{ from: childId, to: memberId, edgeType: 'direct' as const }],
      entry_agent_id: childId,
      result_agent_id: memberId,
    };
    const resolve = jest.fn().mockImplementation(async () => {
      const initializedChild = makeAgent({
        id: childId,
        toolDefinitions: [{ name: 'child_tool' }],
        toolRegistry: new Map([['child_tool', { name: 'child_tool' }]]),
        subagents: { enabled: true, allowSelf: false, graphs: [definition] },
      });
      initializedChild.subagentGraphConfigs = [
        { definition, memberConfigs: [initializedChild, initializedMember] },
      ];
      return initializedChild;
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          id: 'agent_parent',
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: [childId],
          },
          lazySubagentConfigs: [
            {
              id: childId,
              name: 'Lazy capability parent',
              description: 'Resolves its team on selection',
              configId: `${childId}:1:fingerprint`,
              subagentGraphMemberMetadata: [metadata],
              resolve,
            },
          ],
        }),
      ],
    });
    const lazyConfig = (agents[0].subagentConfigs as Array<Record<string, unknown>>)[0];
    const resolvedInputs = await (
      lazyConfig.resolveAgentInputs as (context: never) => Promise<Record<string, unknown>>
    )({ signal: new AbortController().signal } as never);
    const graphConfig = (resolvedInputs.subagentConfigs as Array<Record<string, unknown>>)[0];
    const memberInputs = graphConfig.agents as Array<Record<string, unknown>>;

    expect(memberInputs[0].toolDefinitions).toEqual([{ name: 'child_tool' }]);
    expect(memberInputs[0].toolRegistry).toEqual(new Map([['child_tool', { name: 'child_tool' }]]));
    expect(memberInputs[1].toolDefinitions).toEqual([{ name: 'initialized_tool' }]);
    expect(memberInputs[1].toolRegistry).toEqual(
      new Map([['initialized_tool', { name: 'initialized_tool' }]]),
    );
  });

  it('builds an explicit saved-agent team as one graph subagent config', async () => {
    const researcher = makeAgent({
      id: 'agent_researcher',
      name: 'Researcher',
      recursion_limit: 30,
    });
    const writer = makeAgent({
      id: 'agent_writer',
      name: 'Writer',
      recursion_limit: 24,
      subagents: { enabled: true, agent_ids: ['agent_nested'] },
      subagentAgentConfigs: [makeAgent({ id: 'agent_nested' })],
    });
    const definition = {
      type: 'research_team',
      name: 'Research team',
      description: 'Researches and writes a final answer',
      agent_ids: ['agent_researcher', 'agent_writer'],
      edges: [{ from: 'agent_researcher', to: 'agent_writer', edgeType: 'direct' as const }],
      entry_agent_id: 'agent_researcher',
      result_agent_id: 'agent_writer',
    };
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, graphs: [definition] },
          subagentGraphConfigs: [{ definition, memberConfigs: [researcher, writer] }],
        }),
      ],
    });

    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(configs).toHaveLength(1);
    expect(configs[0]).toMatchObject({
      kind: 'graph',
      type: 'research_team',
      name: 'Research team',
      description: 'Researches and writes a final answer',
      edges: definition.edges,
      entryAgentId: 'agent_researcher',
      resultAgentId: 'agent_writer',
      maxTurns: 8,
    });
    const memberInputs = configs[0].agents as Array<Record<string, unknown>>;
    expect(memberInputs.map((member) => member.agentId)).toEqual([
      'agent_researcher',
      'agent_writer',
    ]);
    expect(memberInputs.every((member) => member.subagentConfigs == null)).toBe(true);
  });

  it('builds a one-member graph subagent without edges', async () => {
    const member = makeAgent({ id: 'agent_solo', name: 'Solo' });
    const definition = {
      type: 'solo_team',
      name: 'Solo team',
      description: 'Runs one isolated graph member',
      agent_ids: ['agent_solo'],
      edges: [],
      entry_agent_id: 'agent_solo',
      result_agent_id: 'agent_solo',
    };
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, graphs: [definition] },
          subagentGraphConfigs: [{ definition, memberConfigs: [member] }],
        }),
      ],
    });

    expect(agents[0].subagentConfigs).toEqual([
      expect.objectContaining({
        kind: 'graph',
        type: 'solo_team',
        agents: [expect.objectContaining({ agentId: 'agent_solo' })],
        edges: [],
        entryAgentId: 'agent_solo',
        resultAgentId: 'agent_solo',
      }),
    ]);
  });

  it('normalizes an explicit false excludeResults value before SDK validation', async () => {
    const researcher = makeAgent({ id: 'agent_researcher' });
    const writer = makeAgent({ id: 'agent_writer' });
    const definition = {
      type: 'default_results_team',
      name: 'Default results team',
      description: 'Uses the default edge result behavior',
      agent_ids: ['agent_researcher', 'agent_writer'],
      edges: [
        {
          from: 'agent_researcher',
          to: 'agent_writer',
          edgeType: 'direct' as const,
          excludeResults: false,
        },
      ],
      entry_agent_id: 'agent_researcher',
      result_agent_id: 'agent_writer',
    };
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, graphs: [definition] },
          subagentGraphConfigs: [{ definition, memberConfigs: [researcher, writer] }],
        }),
      ],
    });

    const [config] = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(config.edges).toEqual([
      { from: 'agent_researcher', to: 'agent_writer', edgeType: 'direct' },
    ]);
  });

  it("adds each graph member's always-apply skills to its isolated context", async () => {
    const primed: string[] = [];
    const member = makeAgent({
      id: 'agent_skilled_member',
      additional_instructions: 'Keep the response concise.',
      alwaysApplySkillPrimes: [
        { _id: 'skill-1', name: 'member-workflow', body: 'Follow the member-specific workflow.' },
      ],
    });
    const definition = {
      type: 'skilled_team',
      name: 'Skilled team',
      description: 'Runs a member with its own always-apply skill',
      agent_ids: ['agent_skilled_member'],
      edges: [],
      entry_agent_id: 'agent_skilled_member',
      result_agent_id: 'agent_skilled_member',
    };
    const agents = await callAndCapture({
      onSkillPrimed: (id) => primed.push(id),
      messages: [new HumanMessage('Start')],
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, graphs: [definition] },
          subagentGraphConfigs: [{ definition, memberConfigs: [member] }],
        }),
      ],
    });

    const [config] = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    const [memberInput] = config.agents as Array<Record<string, unknown>>;
    const options = memberInput.clientOptions as {
      callbacks: Array<{ name: string; handleChatModelStart: (...args: unknown[]) => void }>;
    };
    expect(primed).toEqual([]);
    const observer = options.callbacks.find(
      (callback) => callback.name === 'librechat-skill-usage',
    );
    observer?.handleChatModelStart({}, [], 'summary', undefined, {}, [], { summarization: true });
    expect(primed).toEqual([]);
    observer?.handleChatModelStart({}, [], 'child');
    expect(primed).toEqual(['skill-1']);
    expect(memberInput.additional_instructions).toBe(
      'Keep the response concise.\n\n' +
        '# Always-apply skill: member-workflow\nFollow the member-specific workflow.',
    );
  });

  it('isolates a parent graph member before discovered tools mutate the parent registry', async () => {
    const agent = makeAgent({
      id: 'agent_parent',
      name: 'Parent',
      hasDeferredTools: true,
      toolDefinitions: [{ name: 'tool_search' }],
      toolRegistry: new Map([['deep_tool', { name: 'deep_tool', defer_loading: true }]]),
    });
    const definition = {
      type: 'self_team',
      name: 'Self team',
      description: 'Runs the parent as an isolated graph member',
      agent_ids: ['agent_parent'],
      edges: [],
      entry_agent_id: 'agent_parent',
      result_agent_id: 'agent_parent',
    };
    agent.subagents = { enabled: true, allowSelf: false, graphs: [definition] };
    agent.subagentGraphConfigs = [{ definition, memberConfigs: [agent] }];

    const agents = await callAndCapture({
      agents: [agent],
      messages: [],
      discoveredToolNames: ['deep_tool'],
    });

    const parentRegistry = agents[0].toolRegistry as Map<string, { defer_loading?: boolean }>;
    const graphConfig = (agents[0].subagentConfigs as Array<Record<string, unknown>>)[0];
    const memberInputs = graphConfig.agents as Array<Record<string, unknown>>;
    const memberRegistry = memberInputs[0].toolRegistry as Map<string, { defer_loading?: boolean }>;
    expect(parentRegistry.get('deep_tool')?.defer_loading).toBe(false);
    expect(memberRegistry.get('deep_tool')?.defer_loading).toBe(true);
    expect(memberInputs[0].toolDefinitions).toMatchObject([isolatedSearch]);
  });

  it('snapshots graph members before an earlier top-level input mutates them', async () => {
    const earlierAgent = makeAgent({
      id: 'agent_earlier',
      name: 'Earlier',
      hasDeferredTools: true,
      toolDefinitions: [{ name: 'tool_search' }],
      toolRegistry: new Map([['deep_tool', { name: 'deep_tool', defer_loading: true }]]),
    });
    const definition = {
      type: 'cross_root_team',
      name: 'Cross-root team',
      description: 'Uses an earlier top-level agent as an isolated member',
      agent_ids: ['agent_earlier'],
      edges: [],
      entry_agent_id: 'agent_earlier',
      result_agent_id: 'agent_earlier',
    };
    const laterAgent = makeAgent({
      id: 'agent_later',
      name: 'Later',
      subagents: { enabled: true, allowSelf: false, graphs: [definition] },
      subagentGraphConfigs: [{ definition, memberConfigs: [earlierAgent] }],
    });

    const agents = await callAndCapture({
      agents: [earlierAgent, laterAgent],
      messages: [],
      discoveredToolNames: ['deep_tool'],
    });

    const earlierRegistry = agents[0].toolRegistry as Map<string, { defer_loading?: boolean }>;
    const laterGraph = (agents[1].subagentConfigs as Array<Record<string, unknown>>)[0];
    const memberInputs = laterGraph.agents as Array<Record<string, unknown>>;
    const memberRegistry = memberInputs[0].toolRegistry as Map<string, { defer_loading?: boolean }>;
    expect(earlierRegistry.get('deep_tool')?.defer_loading).toBe(false);
    expect(memberRegistry.get('deep_tool')?.defer_loading).toBe(true);
    expect(memberInputs[0].toolDefinitions).toMatchObject([isolatedSearch]);
  });

  it('preserves explicit nested subagents across the SDK child graph boundary', async () => {
    const grandchild = makeAgent({ id: 'agent_grandchild', name: 'Grandchild' });
    const child = makeAgent({
      id: 'agent_child',
      name: 'Child',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_grandchild'] },
      subagentAgentConfigs: [grandchild],
    });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });

    expect(agents[0].maxSubagentDepth).toBe(MAX_SUBAGENT_DEPTH);
    const childConfig = (agents[0].subagentConfigs as BuildChildInput[])[0];
    expect(childConfig.allowNested).toBe(true);

    const childInputs = buildChildInputs(childConfig, 'agent_child', MAX_SUBAGENT_DEPTH);
    expect(childInputs.maxSubagentDepth).toBe(MAX_SUBAGENT_DEPTH - 1);
    expect(childInputs.subagentConfigs).toHaveLength(1);
    expect(childInputs.subagentConfigs?.[0]).toMatchObject({
      type: 'agent_grandchild',
      allowNested: true,
    });
  });

  it('prunes shared-agent cycles per traversal path without dropping valid edges', async () => {
    const left = makeAgent({
      id: 'agent_left',
      name: 'Left',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_shared'] },
    }) as TestRunAgent;
    const right = makeAgent({
      id: 'agent_right',
      name: 'Right',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_shared'] },
    }) as TestRunAgent;
    const shared = makeAgent({
      id: 'agent_shared',
      name: 'Shared',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_left'] },
    }) as TestRunAgent;
    left.subagentAgentConfigs = [shared];
    right.subagentAgentConfigs = [shared];
    shared.subagentAgentConfigs = [left];

    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: {
            enabled: true,
            allowSelf: false,
            agent_ids: ['agent_left', 'agent_right'],
          },
          subagentAgentConfigs: [left, right],
        }),
      ],
    });

    const rootConfigs = agents[0].subagentConfigs as BuildChildInput[];
    const rootConfigsByType = new Map(rootConfigs.map((config) => [config.type, config]));
    const leftConfig = rootConfigsByType.get('agent_left');
    const rightConfig = rootConfigsByType.get('agent_right');
    if (!leftConfig || !rightConfig) {
      throw new Error('Expected both root subagent configs');
    }
    const leftInputs = buildChildInputs(leftConfig, 'agent_left', MAX_SUBAGENT_DEPTH);
    const rightInputs = buildChildInputs(rightConfig, 'agent_right', MAX_SUBAGENT_DEPTH);
    const leftShared = leftInputs.subagentConfigs?.[0] as BuildChildInput | undefined;
    const rightShared = rightInputs.subagentConfigs?.[0] as BuildChildInput | undefined;
    if (
      !leftShared ||
      !rightShared ||
      leftInputs.maxSubagentDepth == null ||
      rightInputs.maxSubagentDepth == null
    ) {
      throw new Error('Expected both shared subagent configs');
    }
    const leftSharedInputs = buildChildInputs(
      leftShared,
      'agent_shared',
      leftInputs.maxSubagentDepth,
    );
    const rightSharedInputs = buildChildInputs(
      rightShared,
      'agent_shared',
      rightInputs.maxSubagentDepth,
    );

    expect(leftSharedInputs.subagentConfigs).toBeUndefined();
    expect(rightSharedInputs.subagentConfigs).toHaveLength(1);
    expect(rightSharedInputs.subagentConfigs?.[0]).toMatchObject({ type: 'agent_left' });
  });

  it('combines self-spawn and explicit subagents when both enabled', async () => {
    const child = makeAgent({ id: 'agent_child', name: 'Helper' });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });
    const configs = agents[0].subagentConfigs as Array<Record<string, unknown>>;
    expect(configs).toHaveLength(2);
    expect(configs[0].self).toBe(true);
    expect(configs[1].type).toBe('agent_child');
  });

  it('skips a child that points at the parent itself', async () => {
    const self = makeAgent({ id: 'agent_1' });
    const agents = await callAndCapture({
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_1'] },
          subagentAgentConfigs: [self],
        }),
      ],
    });
    expect(agents[0].subagentConfigs).toBeUndefined();
  });

  it('does NOT leak the parent run `initialSummary` into an explicit child (Codex P1 regression)', async () => {
    /**
     * `buildAgentInput` is a shared factory that always stamps the parent
     * run's `initialSummary` on the returned AgentInputs. When it's reused
     * to build a subagent child's inputs, `buildSubagentConfigs` must clear
     * that field — otherwise the child inherits unrelated conversation
     * context, defeating the isolation contract (and burning extra tokens).
     */
    const summary = { text: 'parent conversation summary', tokenCount: 99 };
    const child = makeAgent({ id: 'agent_child', name: 'Child' });
    const agents = await callAndCapture({
      initialSummary: summary,
      agents: [
        makeAgent({
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ],
    });

    const parent = agents[0];
    /** The parent itself keeps the summary — that's how it receives
     *  cross-turn context. */
    expect(parent.initialSummary).toEqual(summary);

    const childConfig = (parent.subagentConfigs as Array<Record<string, unknown>>)[0];
    const childInputs = childConfig.agentInputs as {
      initialSummary?: unknown;
      discoveredTools?: unknown;
    };
    expect(childInputs.initialSummary).toBeUndefined();
    expect(childInputs.discoveredTools).toBeUndefined();
  });

  it('rejects subagent graphs deeper than MAX_SUBAGENT_DEPTH before Run.create', async () => {
    await expect(
      createRun({
        agents: [makeSubagentChain(MAX_SUBAGENT_DEPTH + 1)] as never,
        signal: new AbortController().signal,
        streaming: true,
        streamUsage: true,
      }),
    ).rejects.toThrow(`maximum depth of ${MAX_SUBAGENT_DEPTH}`);

    expect(logger.warn).toHaveBeenCalledWith(
      '[createRun] Subagent graph depth limit exceeded',
      expect.objectContaining({
        agentId: `agent_chain_${MAX_SUBAGENT_DEPTH + 1}`,
        depth: MAX_SUBAGENT_DEPTH + 1,
        maxSubagentDepth: MAX_SUBAGENT_DEPTH,
      }),
    );
    expect(Run.create).not.toHaveBeenCalled();
  });

  it('rejects layered DAGs that exceed MAX_SUBAGENT_RUN_CONFIGS expanded entries', async () => {
    await expect(
      createRun({
        agents: [makeLayeredSubagentDag(3, MAX_SUBAGENT_DEPTH)] as never,
        signal: new AbortController().signal,
        streaming: true,
        streamUsage: true,
      }),
    ).rejects.toThrow(`maximum of ${MAX_SUBAGENT_RUN_CONFIGS} expanded entries`);

    expect(logger.warn).toHaveBeenCalledWith(
      '[createRun] Subagent run configuration limit exceeded',
      expect.objectContaining({
        expandedConfigCount: MAX_SUBAGENT_RUN_CONFIGS + 1,
        maxSubagentRunConfigs: MAX_SUBAGENT_RUN_CONFIGS,
        rootAgentIds: ['agent_dag_root'],
      }),
    );
    expect(Run.create).not.toHaveBeenCalled();
  });
});

/**
 * Captures the top-level `Run.create` config (not just agentInputs) so tests
 * can assert presence/absence of run-level options.
 */
async function callAndCaptureRunConfig({
  overrides,
  user,
  tenantId,
  appConfig,
}: {
  overrides?: Record<string, unknown>;
  user?: Record<string, unknown>;
  tenantId?: string;
  appConfig?: AppConfig;
} = {}): Promise<Record<string, unknown>> {
  const agents = [makeAgent(overrides)];
  const signal = new AbortController().signal;

  await createRun({
    agents: agents as never,
    signal,
    streaming: true,
    streamUsage: true,
    user: user as never,
    tenantId,
    appConfig,
  });

  const createMock = Run.create as jest.Mock;
  expect(createMock).toHaveBeenCalledTimes(1);
  return createMock.mock.calls[0][0] as Record<string, unknown>;
}

describe('signed reasoning capture', () => {
  const stable = {
    endpoints: { agents: { promptCache: { stableContext: true } } },
  } as unknown as AppConfig;
  const primaryInput = (runConfig: Record<string, unknown>): Record<string, unknown> =>
    (runConfig.graphConfig as { agents: Array<Record<string, unknown>> }).agents[0];

  it.each([
    ['Anthropic Messages API', 'anthropic', stable, {}, true],
    ['Bedrock Claude', 'bedrock', stable, { model: 'us.anthropic.claude-test-v1:0' }, true],
    ['stableContext off', 'anthropic', undefined, {}, false],
    ['Vertex AI custom client', 'anthropic', stable, { createClient: () => ({}) }, false],
    ['non-Claude Bedrock model', 'bedrock', stable, { model: 'deepseek.r1-v1:0' }, false],
    ['OpenAI', 'openAI', stable, {}, false],
  ])(
    'sets providerReasoningReplay for %s -> %s',
    async (_label, provider, appConfig, client, expected) => {
      const runConfig = await callAndCaptureRunConfig({
        overrides: {
          provider,
          endpoint: provider,
          model_parameters: { model: 'model-1', ...client },
        },
        appConfig,
      });
      if (expected) {
        expect(primaryInput(runConfig).providerReasoningReplay).toBe(true);
      } else {
        expect(primaryInput(runConfig)).not.toHaveProperty('providerReasoningReplay');
      }
    },
  );
});

// ---------------------------------------------------------------------------
// Suite: Langfuse run config
// ---------------------------------------------------------------------------
const exportTelemetry = (plan: string, reason: string, tenantId?: string) => ({
  ...(tenantId ? { 'librechat.tenant.id': tenantId } : {}),
  'librechat.langfuse.export_plan': plan,
  'librechat.langfuse.export_reason': reason,
});

describe('Langfuse run config', () => {
  it('passes deterministic Langfuse trace config without tenant metadata by default', async () => {
    const callArgs = await callAndCaptureRunConfig();
    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled'),
    });
  });

  it('adds the explicit request tenant id to Langfuse trace metadata and tags', async () => {
    const callArgs = await callAndCaptureRunConfig({
      user: {
        id: 'user-1',
      },
      tenantId: 'tenant-1',
    });
    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('falls back to a full user tenant id for direct createRun callers', async () => {
    const callArgs = await callAndCaptureRunConfig({
      user: {
        tenantId: 'tenant-2',
      },
    });
    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled', 'tenant-2'),
      metadata: { 'librechat.tenant.id': 'tenant-2' },
      tags: ['tenant:tenant-2'],
    });
  });

  it('forwards the requesting user and trace context into the Langfuse run config', async () => {
    await createRun({
      agents: [makeAgent()] as never,
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
      user: { id: 'user-1', email: 'alice@example.com', role: 'ADMIN' } as never,
      conversationId: 'convo-1',
      requestBody: { conversationId: 'convo-stale' },
      traceContext: { endpoint: 'agents', spec: 'support-bot' },
      appConfig: {
        langfuse: {
          trace: {
            userIdField: 'email',
            userMetadataFields: ['role'],
            conversationMetadataFields: ['conversationId', 'endpoint', 'provider', 'model', 'spec'],
          },
        },
      } as unknown as AppConfig,
    });

    const createMock = Run.create as jest.Mock;
    expect(createMock).toHaveBeenCalledTimes(1);
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      userId: 'alice@example.com',
      metadata: {
        'librechat.user.role': 'ADMIN',
        'librechat.conversation.id': 'convo-1',
        'librechat.endpoint': 'agents',
        'librechat.provider': 'openAI',
        'librechat.model': 'gpt-4o',
        'librechat.spec': 'support-bot',
      },
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled'),
    });
  });

  it.each([
    { scope: undefined, id: 'ephemeral_abc', traced: true },
    { scope: 'all', id: 'ephemeral_abc', traced: true },
    { scope: 'agents', id: 'ephemeral_abc', traced: false },
    { scope: 'agents', id: 'agent_abc123', traced: true },
  ])('traces $id under scope $scope: $traced', async ({ scope, id, traced }) => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    const { langfuse } = await callAndCaptureRunConfig({
      overrides: { id },
      appConfig: { langfuse: { trace: { scope } } } as AppConfig,
    });
    expect(langfuse).toMatchObject(traced ? { publicKey: 'pk-central' } : { enabled: false });
  });

  it('adds tenant Langfuse credentials from tenant-scoped app config', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://langfuse-fanout-collector:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as unknown as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-tenant-1',
      secretKey: 'sk-tenant-1',
      baseUrl: 'http://langfuse-fanout-collector:4318/tenant/eu',
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      librechatTraceAttributes: {
        ...exportTelemetry('tenant_fanout', 'configured', 'tenant-1'),
        'librechat.langfuse.tenant_export.enabled': 'true',
        'librechat.langfuse.destination': 'eu',
      },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses central env Langfuse config when deployment fanout is not enabled', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-central',
      secretKey: 'sk-central',
      baseUrl: 'https://central.langfuse.example',
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses deployment fanout collector URL without auth when only tenant keys are configured', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry(
        'central_only',
        'destination_unconfigured',
        'tenant-1',
      ),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('routes tenant fanout traces to the configured tenant destination', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'us',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toMatchObject({
      publicKey: 'pk-tenant-1',
      secretKey: 'sk-tenant-1',
      baseUrl: 'http://collector-from-env:4318/tenant/us',
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      librechatTraceAttributes: {
        ...exportTelemetry('tenant_fanout', 'configured', 'tenant-1'),
        'librechat.langfuse.tenant_export.enabled': 'true',
        'librechat.langfuse.destination': 'us',
      },
    });
  });

  it('normalizes trailing slashes when building the tenant-scoped fanout URL', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318/';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as AppConfig,
    });

    expect((callArgs.langfuse as { baseUrl?: string } | undefined)?.baseUrl).toBe(
      'http://collector-from-env:4318/tenant/eu',
    );
  });

  it.each(['1', 'yes', 'on'])(
    'routes tenant fanout traces when global fanout is %s',
    async (value) => {
      process.env.LANGFUSE_FANOUT_ENABLED = value;
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

      const callArgs = await callAndCaptureRunConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'us',
          },
        } as AppConfig,
      });

      expect(callArgs.langfuse).toMatchObject({
        publicKey: 'pk-tenant-1',
        secretKey: 'sk-tenant-1',
        baseUrl: 'http://collector-from-env:4318/tenant/us',
        librechatTraceAttributes: {
          ...exportTelemetry('tenant_fanout', 'configured', 'tenant-1'),
          'librechat.langfuse.tenant_export.enabled': 'true',
          'librechat.langfuse.destination': 'us',
        },
      });
    },
  );

  it.each(['false', '0', 'no', 'off'])(
    'uses central env Langfuse config when global fanout is %s',
    async (value) => {
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
      process.env.LANGFUSE_SECRET_KEY = 'sk-central';
      process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
      process.env.LANGFUSE_FANOUT_ENABLED = value;
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

      const callArgs = await callAndCaptureRunConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'eu',
          },
        } as AppConfig,
      });

      expect(callArgs.langfuse).toEqual({
        deterministicTraceId: true,
        publicKey: 'pk-central',
        secretKey: 'sk-central',
        baseUrl: 'https://central.langfuse.example',
        librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled', 'tenant-1'),
        metadata: { 'librechat.tenant.id': 'tenant-1' },
        tags: ['tenant:tenant-1'],
      });
    },
  );

  it('does not append a tenant route to baseUrl when fanout is disabled', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'false';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toMatchObject({
      publicKey: 'pk-central',
      secretKey: 'sk-central',
      baseUrl: 'https://central.langfuse.example',
      librechatTraceAttributes: exportTelemetry('central_only', 'fanout_disabled', 'tenant-1'),
    });
    expect(callArgs.langfuse).not.toMatchObject({
      baseUrl: 'http://collector-from-env:4318/tenant/eu',
    });
  });

  it('uses central env Langfuse config when fanout has no collector URL', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      publicKey: 'pk-central',
      secretKey: 'sk-central',
      baseUrl: 'https://central.langfuse.example',
      librechatTraceAttributes: exportTelemetry(
        'central_only',
        'collector_unconfigured',
        'tenant-1',
      ),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses deployment fanout collector URL without auth when the tenant destination is not configured', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    process.env.LANGFUSE_FANOUT_TENANT_DESTINATIONS = 'eu=https://cloud.langfuse.com';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'unconfigured',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry(
        'central_only',
        'destination_unconfigured',
        'tenant-1',
      ),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses deployment fanout collector URL without auth when tenant Langfuse config has no keys', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: { enabled: true },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'missing_credentials', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses deployment fanout collector URL without auth when app config is missing under fanout env', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('uses deployment fanout collector URL without auth when tenant fanout export is disabled', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_BASE_URL = 'https://central.langfuse.example';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = 'true';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'emergency_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('does not disable tenant fanout export for a blank emergency toggle', async () => {
    process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
    process.env.LANGFUSE_SECRET_KEY = 'sk-central';
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
    process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = '  ';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: true,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
          destination: 'eu',
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318/tenant/eu',
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      publicKey: 'pk-tenant-1',
      secretKey: 'sk-tenant-1',
      tags: ['tenant:tenant-1'],
      librechatTraceAttributes: {
        ...exportTelemetry('tenant_fanout', 'configured', 'tenant-1'),
        'librechat.langfuse.tenant_export.enabled': 'true',
        'librechat.langfuse.destination': 'eu',
      },
    });
  });

  it.each(['true', '1', 'yes', 'on'])(
    'uses deployment fanout collector URL without auth when the emergency toggle is %s',
    async (value) => {
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
      process.env.LANGFUSE_SECRET_KEY = 'sk-central';
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
      process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = value;

      const callArgs = await callAndCaptureRunConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'eu',
          },
        } as AppConfig,
      });

      expect(callArgs.langfuse).toEqual({
        deterministicTraceId: true,
        baseUrl: 'http://collector-from-env:4318',
        librechatTraceAttributes: exportTelemetry('central_only', 'emergency_disabled', 'tenant-1'),
        metadata: { 'librechat.tenant.id': 'tenant-1' },
        tags: ['tenant:tenant-1'],
      });
    },
  );

  it.each(['false', '0', 'no', 'off'])(
    'routes tenant fanout traces when the emergency toggle is %s',
    async (value) => {
      process.env.LANGFUSE_PUBLIC_KEY = 'pk-central';
      process.env.LANGFUSE_SECRET_KEY = 'sk-central';
      process.env.LANGFUSE_FANOUT_ENABLED = 'true';
      process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';
      process.env.LANGFUSE_FANOUT_TENANT_EXPORT_DISABLED = value;

      const callArgs = await callAndCaptureRunConfig({
        tenantId: 'tenant-1',
        appConfig: {
          langfuse: {
            enabled: true,
            publicKey: 'pk-tenant-1',
            secretKey: encryptV3('sk-tenant-1'),
            destination: 'eu',
          },
        } as AppConfig,
      });

      expect(callArgs.langfuse).toEqual({
        deterministicTraceId: true,
        baseUrl: 'http://collector-from-env:4318/tenant/eu',
        metadata: { 'librechat.tenant.id': 'tenant-1' },
        publicKey: 'pk-tenant-1',
        secretKey: 'sk-tenant-1',
        tags: ['tenant:tenant-1'],
        librechatTraceAttributes: {
          ...exportTelemetry('tenant_fanout', 'configured', 'tenant-1'),
          'librechat.langfuse.tenant_export.enabled': 'true',
          'librechat.langfuse.destination': 'eu',
        },
      });
    },
  );

  it('keeps central collector tracing when tenant Langfuse export is disabled', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: false,
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
        },
      } as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });

  it('keeps central collector tracing when tenant Langfuse enabled is the string false', async () => {
    process.env.LANGFUSE_FANOUT_ENABLED = 'true';
    process.env.LANGFUSE_FANOUT_COLLECTOR_URL = 'http://collector-from-env:4318';

    const callArgs = await callAndCaptureRunConfig({
      tenantId: 'tenant-1',
      appConfig: {
        langfuse: {
          enabled: 'false',
          publicKey: 'pk-tenant-1',
          secretKey: encryptV3('sk-tenant-1'),
        },
      } as unknown as AppConfig,
    });

    expect(callArgs.langfuse).toEqual({
      deterministicTraceId: true,
      baseUrl: 'http://collector-from-env:4318',
      librechatTraceAttributes: exportTelemetry('central_only', 'tenant_disabled', 'tenant-1'),
      metadata: { 'librechat.tenant.id': 'tenant-1' },
      tags: ['tenant:tenant-1'],
    });
  });
});

// ---------------------------------------------------------------------------
// Suite: toolOutputReferences gating
// ---------------------------------------------------------------------------
describe('toolOutputReferences gating', () => {
  it('passes toolOutputReferences when agent has codeEnvAvailable=true', async () => {
    const callArgs = await callAndCaptureRunConfig({
      overrides: { codeEnvAvailable: true },
    });
    expect(callArgs.toolOutputReferences).toEqual({ enabled: true });
  });

  it('omits toolOutputReferences when codeEnvAvailable is false', async () => {
    const callArgs = await callAndCaptureRunConfig({
      overrides: { codeEnvAvailable: false },
    });
    expect(callArgs).not.toHaveProperty('toolOutputReferences');
  });

  it('omits toolOutputReferences when codeEnvAvailable is unset', async () => {
    const callArgs = await callAndCaptureRunConfig();
    expect(callArgs).not.toHaveProperty('toolOutputReferences');
  });

  it('enables toolOutputReferences if any agent in a multi-agent run has codeEnvAvailable=true', async () => {
    const signal = new AbortController().signal;
    await createRun({
      agents: [
        makeAgent({ id: 'agent_a', codeEnvAvailable: false }),
        makeAgent({ id: 'agent_b', codeEnvAvailable: true }),
      ] as never,
      signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.toolOutputReferences).toEqual({ enabled: true });
  });

  it('enables toolOutputReferences when only a subagent has codeEnvAvailable=true', async () => {
    /**
     * Real scenario: a parent agent without `execute_code` spawns a
     * subagent that does have it. The SDK's shared tool-output
     * reference registry serves every ToolNode in the run, so the
     * subagent's `bash_tool` benefits from the run-level flag — and
     * without this gate looking at `subagentAgentConfigs`, the
     * subagent's `{{tool<idx>turn<turn>}}` placeholders would pass
     * through unsubstituted.
     */
    const signal = new AbortController().signal;
    const subagent = makeAgent({ id: 'agent_child', codeEnvAvailable: true });
    await createRun({
      agents: [
        makeAgent({
          id: 'agent_parent',
          codeEnvAvailable: false,
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [subagent],
        }),
      ] as never,
      signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.toolOutputReferences).toEqual({ enabled: true });
  });

  it('enables toolOutputReferences when a transitively-nested subagent has codeEnvAvailable=true', async () => {
    /**
     * Multi-level delegation (parent → child → grandchild): only the
     * grandchild has `codeEnvAvailable`. Verifies the recursion
     * descends past one level of `subagentAgentConfigs`.
     */
    const signal = new AbortController().signal;
    const grandchild = makeAgent({ id: 'agent_grandchild', codeEnvAvailable: true });
    const child = makeAgent({
      id: 'agent_child',
      codeEnvAvailable: false,
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_grandchild'] },
      subagentAgentConfigs: [grandchild],
    });
    await createRun({
      agents: [
        makeAgent({
          id: 'agent_parent',
          codeEnvAvailable: false,
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_child'] },
          subagentAgentConfigs: [child],
        }),
      ] as never,
      signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.toolOutputReferences).toEqual({ enabled: true });
  });

  it('enables tool output references from a lazy graph member metadata descriptor', async () => {
    const signal = new AbortController().signal;
    const graphMember = makeAgent({
      id: 'agent_lazy_graph_member',
      codeEnvAvailable: true,
      statefulCodeSessions: true,
    });
    const lazyChild = {
      ...makeAgent({ id: 'agent_lazy_child', codeEnvAvailable: false }),
      configId: 'agent_lazy_child:v1',
      subagentGraphMemberMetadata: [graphMember],
      resolve: jest.fn(),
    };
    await createRun({
      agents: [
        makeAgent({
          id: 'agent_parent',
          codeEnvAvailable: false,
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_lazy_child'] },
          lazySubagentConfigs: [lazyChild],
        }),
      ] as never,
      signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs.toolOutputReferences).toEqual({ enabled: true });
    /**
     * Stateful routing is intentionally agent-scoped. A lazy graph member must
     * not promote its execution profile into run-global SDK configuration.
     */
    expect(callArgs.toolExecution).toBeUndefined();
    expect(lazyChild.resolve).not.toHaveBeenCalled();
  });

  it('terminates and omits toolOutputReferences for a cyclic agent tree with no codeenv', async () => {
    /**
     * Cycle safety: `A → B → A`, neither has `codeEnvAvailable`. The
     * `visited` set in `anyAgentHasCodeEnv` must short-circuit the
     * recursion — without it this would stack-overflow before
     * `Run.create` is reached. Mirrors the cycle-safety pattern
     * `buildSubagentConfigs` already uses elsewhere in this module.
     */
    const signal = new AbortController().signal;
    type CyclicAgent = ReturnType<typeof makeAgent> & {
      subagentAgentConfigs?: ReturnType<typeof makeAgent>[];
    };
    const a = makeAgent({ id: 'agent_a', codeEnvAvailable: false }) as CyclicAgent;
    const b = makeAgent({ id: 'agent_b', codeEnvAvailable: false }) as CyclicAgent;
    a.subagentAgentConfigs = [b];
    b.subagentAgentConfigs = [a];

    await createRun({
      agents: [a] as never,
      signal,
      streaming: true,
      streamUsage: true,
    });

    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0] as Record<string, unknown>;
    expect(callArgs).not.toHaveProperty('toolOutputReferences');
  });
});

// ---------------------------------------------------------------------------
// Suite: deferred-tool replay on HITL resume (Codex G3)
//
// The resume path rebuilds the graph with `messages: []` (state comes from the
// durable checkpoint), so the in-turn `tool_search` results that mark a deferred
// tool discovered aren't on the critical path. createRun's `discoveredToolNames`
// input replays those names — captured at pause — so the paused deferred tool is
// promoted back into `toolDefinitions` (and `defer_loading` flipped) and its schema
// is restored to the rebuilt model binding.
// ---------------------------------------------------------------------------
describe('createRun deferred-tool replay (HITL resume)', () => {
  /** Agent whose discoverable `deep_tool` lives ONLY in the registry (deferred). */
  const makeDeferredAgent = (registryExtra: Array<[string, Record<string, unknown>]> = []) => {
    const toolRegistry = new Map<string, Record<string, unknown>>([
      ['deep_tool', { name: 'deep_tool', defer_loading: true }],
      ...registryExtra,
    ]);
    return makeAgent({
      hasDeferredTools: true,
      // tool_search is in definitions; the discoverable deep_tool is NOT (deferred).
      toolDefinitions: [{ name: 'tool_search' }],
      toolRegistry,
    });
  };

  const captureAgents = async (
    agent: ReturnType<typeof makeAgent>,
    extra: Record<string, unknown>,
  ) => {
    const signal = new AbortController().signal;
    await createRun({
      agents: [agent] as never,
      signal,
      streaming: true,
      streamUsage: true,
      ...extra,
    });
    const createMock = Run.create as jest.Mock;
    const callArgs = createMock.mock.calls[0][0];
    return callArgs.graphConfig.agents as Array<Record<string, unknown>>;
  };

  const defNames = (agents: Array<Record<string, unknown>>): string[] =>
    (agents[0].toolDefinitions as Array<{ name: string }>).map((d) => d.name);

  const foundEarlier = {
    _getType: () => 'tool',
    name: 'tool_search',
    content: JSON.stringify({ tools: [{ name: 'deep_tool' }] }),
  };

  it('promotes a replayed discovered tool into toolDefinitions when messages is empty (resume)', async () => {
    const agents = await captureAgents(makeDeferredAgent(), {
      messages: [],
      discoveredToolNames: ['deep_tool'],
    });
    expect(defNames(agents)).toContain('deep_tool');
  });

  it('does NOT include the deferred tool without replayed names (the bug being fixed)', async () => {
    const agents = await captureAgents(makeDeferredAgent(), { messages: [] });
    expect(defNames(agents)).not.toContain('deep_tool');
  });

  it('flips defer_loading=false on the replayed tool so the model binds it', async () => {
    const agents = await captureAgents(makeDeferredAgent(), {
      messages: [],
      discoveredToolNames: ['deep_tool'],
    });
    const registry = agents[0].toolRegistry as Map<string, { defer_loading?: boolean }>;
    expect(registry.get('deep_tool')?.defer_loading).toBe(false);
  });

  it('unions replayed names with names extracted from message history', async () => {
    const toolSearchResult = {
      _getType: () => 'tool',
      name: 'tool_search',
      content: JSON.stringify({ tools: [{ name: 'from_history' }] }),
    };
    const agents = await captureAgents(
      makeDeferredAgent([['from_history', { name: 'from_history', defer_loading: true }]]),
      { messages: [toolSearchResult], discoveredToolNames: ['deep_tool'] },
    );
    const names = defNames(agents);
    expect(names).toContain('deep_tool'); // replayed
    expect(names).toContain('from_history'); // extracted from messages
  });

  it.each([
    ['its history', { messages: [foundEarlier] }],
    ['an earlier pause', { messages: [], discoveredToolNames: ['deep_tool'] }],
  ])('keeps a tool known from %s for the next pause', async (_, extra) => {
    (Run.create as jest.Mock).mockResolvedValueOnce({ getDiscoveredTools: () => ['new_tool'] });
    const run = await createRun({
      agents: [makeDeferredAgent()] as never,
      signal: new AbortController().signal,
      ...(extra as object),
    });
    expect(getRunDiscoveredTools(run)).toEqual(['deep_tool', 'new_tool']);
  });

  it('ignores replayed names when the agent has no deferred tools (inert)', async () => {
    const agents = await captureAgents(
      makeAgent({ hasDeferredTools: false, toolDefinitions: [], toolRegistry: new Map() }),
      { messages: [], discoveredToolNames: ['deep_tool'] },
    );
    expect(defNames(agents)).not.toContain('deep_tool');
  });
});

// ---------------------------------------------------------------------------
// Suite: HITL wiring gated to resumable callers (Codex J3)
//
// Tool-approval policy must apply to every caller, while only an interactive
// caller may pause for an 'ask' decision. API-key endpoints have no resume surface.
// ---------------------------------------------------------------------------
describe('HITL wiring is gated on hitlCapable', () => {
  const hitlAppConfig = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: {
      [EModelEndpoint.agents]: { toolApproval: { enabled: true } },
    },
  } as unknown as AppConfig;

  const runAndGetConfig = async (extra: Record<string, unknown>) => {
    await createRun({
      agents: [makeAgent()] as never,
      signal: new AbortController().signal,
      appConfig: hitlAppConfig,
      streaming: true,
      streamUsage: true,
      ...extra,
    });
    const createMock = Run.create as jest.Mock;
    return createMock.mock.calls[0][0] as Record<string, unknown>;
  };

  it('attaches humanInTheLoop when the caller is hitlCapable and approval is enabled', async () => {
    const config = await runAndGetConfig({ hitlCapable: true });
    expect(config.humanInTheLoop).toBeDefined();
    expect(config.hooks).toBeDefined();
  });

  it.each([
    [
      { enabled: true, mode: 'bypass', deny: ['delete_*'], allow: ['delete_file'] },
      'delete_file',
      'deny',
    ],
    [{ enabled: true, mode: 'dontAsk', allow: ['read_*'] }, 'read_file', 'allow'],
    [{ enabled: true, mode: 'dontAsk', allow: ['read_*'] }, 'write_file', 'deny'],
    [{ enabled: true, mode: 'default' }, 'write_file', 'ask'],
  ] as const)('evaluates headless tool policy for %s on %s', async (policy, toolName, decision) => {
    const appConfig = {
      ...hitlAppConfig,
      endpoints: { [EModelEndpoint.agents]: { toolApproval: policy } },
    } as unknown as AppConfig;
    const config = await runAndGetConfig({ hitlCapable: false, appConfig });
    expect(config).not.toHaveProperty('humanInTheLoop');
    expect(
      (config.graphConfig as { compileOptions?: { checkpointer?: unknown } }).compileOptions
        ?.checkpointer,
    ).toBeUndefined();
    const result = await executeHooks({
      registry: config.hooks as HookRegistry,
      input: {
        hook_event_name: 'PreToolUse',
        runId: 'headless-test',
        toolName,
        toolInput: {},
        toolUseId: 'call-1',
      },
      matchQuery: toolName,
    });
    expect(result.decision).toBe(decision);
  });

  it.each([
    { policy: { enabled: true, mode: 'bypass', deny: ['delete_record'] }, name: 'delete_record' },
    { policy: { enabled: true, mode: 'default' }, name: 'read_record' },
  ] as const)(
    'blocks a real SDK direct tool before execution for $name',
    async ({ policy, name }) => {
      const config = await runAndGetConfig({
        appConfig: {
          ...hitlAppConfig,
          endpoints: { [EModelEndpoint.agents]: { toolApproval: policy } },
        } as unknown as AppConfig,
      });
      const body = jest.fn(async () => 'executed');
      const tool = new DynamicStructuredTool({
        name,
        description: 'A test-only tool',
        schema: z.object({}),
        func: body,
      });
      const node = new ToolNode({
        tools: [tool],
        agentId: 'agent_1',
        hookRegistry: config.hooks as HookRegistry,
      });
      const result = await node.invoke(
        {
          messages: [
            new AIMessage({ content: '', tool_calls: [{ id: 'call-1', name, args: {} }] }),
          ],
        },
        { configurable: { run_id: 'headless-test', thread_id: 'thread-1' } },
      );
      expect(body).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).toContain('Blocked:');
    },
  );

  it.each([false, true])(
    'enforces the enrolled ceiling in a real SDK ToolNode with approval enabled=%s',
    async (enabled) => {
      const f = await executionFixture();
      const agent = makeAgent({
        id: 'root',
        toolRegistry: new Map([
          [
            'query_mcp_warehouse',
            { name: 'query_mcp_warehouse', toolType: 'mcp', serverName: 'warehouse' },
          ],
        ]),
      });
      await createRun({
        agents: [agent] as never,
        signal: new AbortController().signal,
        grantExecution: f.execution,
        appConfig: {
          ...hitlAppConfig,
          endpoints: {
            agents: { toolApproval: { enabled, mode: 'bypass', deny: ['query_mcp_warehouse'] } },
          },
        } as unknown as AppConfig,
      });
      const config = (Run.create as jest.Mock).mock.calls[0][0];
      expect(config).not.toHaveProperty('humanInTheLoop');
      for (const name of ['action_write', 'execute_code', 'query_mcp_warehouse']) {
        const body = jest.fn(async () => 'executed');
        const tool = new DynamicStructuredTool({
          name,
          description: 'Boundary regression',
          schema: z.object({}),
          func: body,
        });
        const node = new ToolNode({ tools: [tool], agentId: 'root', hookRegistry: config.hooks });
        const result = await node.invoke(
          {
            messages: [
              new AIMessage({ content: '', tool_calls: [{ id: 'call-1', name, args: {} }] }),
            ],
          },
          { configurable: { run_id: 'scheduled', thread_id: 'thread' } },
        );
        if (name === 'query_mcp_warehouse' && !enabled) expect(body).toHaveBeenCalledTimes(1);
        else {
          expect(body).not.toHaveBeenCalled();
          expect(JSON.stringify(result)).toContain('Blocked:');
        }
      }
    },
  );

  // A schedule's completion turn finds its grant again, so its runs keep these capabilities
  // with or without a grant. A grant that cannot be found again keeps its runs foreground.
  it.each([
    ['a schedule grant', true, true],
    ['no grant', false, true],
    ['a grant its completion turn could not find again', true, false],
  ] as const)(
    'withholds detached task/wakeup capabilities only under such a grant: %s',
    async (_name, enrolled, detaches) => {
      const withheld = enrolled && !detaches;
      const f = await executionFixture('invoke', undefined, undefined, { detaches });
      if (!enrolled) f.snapshot.enrollment = null;
      const execution = (await f.factory.resolve(f.identity, 'invoke'))!;
      const tasks = {
        store: new InMemorySubagentTaskStore(),
        scopeId: 'scheduled-tasks',
        completionDelivery: 'wakeup' as const,
      };
      const root = makeAgent({
        id: 'root',
        subagents: { enabled: true, allowSelf: false, agent_ids: ['child'] },
        subagentAgentConfigs: [makeAgent({ id: 'child' })],
      });
      await createRun({
        agents: [root] as never,
        signal: new AbortController().signal,
        grantExecution: execution,
        subagentTasks: tasks,
        appConfig: {
          ...hitlAppConfig,
          endpoints: { agents: { toolApproval: { enabled: false } } },
        } as unknown as AppConfig,
      });
      const config = (Run.create as jest.Mock).mock.calls[0][0];
      expect(config.subagentTasks).toBe(withheld ? undefined : tasks);
      const params = buildSubagentToolParams(config.graphConfig.agents[0].subagentConfigs, {
        background: config.subagentTasks != null,
        threadContinuation: true,
      });
      expect(
        Object.prototype.hasOwnProperty.call(params.schema.properties ?? {}, 'run_in_background'),
      ).toBe(!withheld);
      expect(
        Object.prototype.hasOwnProperty.call(params.schema.properties ?? {}, 'subagent_thread_id'),
      ).toBe(!withheld);
      const agent = config.graphConfig.agents[0];
      expect(agent.subagentConfigs).toEqual([
        expect.objectContaining({ type: 'child', allowNested: true }),
      ]);
      const names = (agent.toolDefinitions ?? []).map((tool: { name: string }) => tool.name);
      expect(names.includes('check_background_task')).toBe(!withheld);
    },
  );

  it.each([false, true])(
    'retains mandatory denial receipts with remembered conversation approval=%s',
    async (remembered) => {
      const f = await executionFixture();
      const recorder = jest.fn(async () => true);
      await createRun({
        agents: [makeAgent({ id: 'root' })] as never,
        signal: new AbortController().signal,
        grantExecution: f.execution,
        recordGrantDenial: recorder,
        toolApprovalAllows: remembered ? ['write_action_api'] : undefined,
        appConfig: {
          ...hitlAppConfig,
          endpoints: {
            agents: {
              toolApproval: { enabled: remembered, mode: 'default', allowAlways: remembered },
            },
          },
        } as unknown as AppConfig,
      });
      const config = (Run.create as jest.Mock).mock.calls[0][0];
      const body = jest.fn(async () => 'side effect');
      const action = new DynamicStructuredTool({
        name: 'write_action_api',
        description: 'Late action',
        schema: z.object({}),
        func: body,
      });
      const node = new ToolNode({ tools: [action], agentId: 'root', hookRegistry: config.hooks });
      await node.invoke(
        {
          messages: [
            new AIMessage({
              content: '',
              tool_calls: [{ id: 'call', name: action.name, args: {} }],
            }),
          ],
        },
        { configurable: { run_id: 'scheduled', thread_id: 'thread' } },
      );
      expect(body).not.toHaveBeenCalled();
      expect(recorder).toHaveBeenCalledWith(
        expect.objectContaining({
          failure: {
            reason: 'tool_policy_denied',
            status: 'mcp_permission_denied',
            recovery: 'configure',
            automaticReplay: false,
          },
        }),
      );
    },
  );

  it('passes only admitted root graph handoffs into the mandatory scheduled hook', async () => {
    const f = await executionFixture();
    const agents = [
      makeAgent({ id: 'root', edges: [{ from: 'root', to: 'child', edgeType: 'handoff' }] }),
      makeAgent({ id: 'child' }),
      makeAgent({ id: 'peer' }),
    ];
    await createRun({
      agents: agents as never,
      signal: new AbortController().signal,
      grantExecution: f.execution,
      appConfig: {
        ...hitlAppConfig,
        endpoints: { agents: { toolApproval: { enabled: false } } },
      } as unknown as AppConfig,
    });
    const config = (Run.create as jest.Mock).mock.calls[0][0];
    for (const [toolName, expected] of [
      [`${Constants.LC_TRANSFER_TO_}child`, undefined],
      [`${Constants.LC_TRANSFER_TO_}peer`, 'deny'],
    ]) {
      const result = await executeHooks({
        registry: config.hooks,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'run',
          toolName: toolName!,
          toolInput: {},
          toolUseId: 'transfer',
          executingAgentId: 'root',
        },
        matchQuery: toolName!,
      });
      expect(result.decision).toBe(expected);
    }
  });

  it('registers trusted per-run hooks on headless calls without prompting', async () => {
    const factory = jest.fn(() => async () => ({ decision: 'deny' as const }));
    const unregister = registerToolApprovalHook(factory, { matcher: '^write_file$' });
    try {
      const config = await runAndGetConfig({
        user: { id: 'user-1' },
        appConfig: {
          ...hitlAppConfig,
          endpoints: {
            [EModelEndpoint.agents]: { toolApproval: { enabled: true, mode: 'bypass' } },
          },
        } as AppConfig,
      });
      expect(factory).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1' }));
      expect(config).not.toHaveProperty('humanInTheLoop');
      const result = await executeHooks({
        registry: config.hooks as HookRegistry,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'headless-test',
          toolName: 'write_file',
          toolInput: {},
          toolUseId: 'call-1',
        },
        matchQuery: 'write_file',
      });
      expect(result.decision).toBe('deny');
    } finally {
      unregister();
      clearToolApprovalHooks();
    }
  });

  it.each([
    ['the conversation of the run', { conversationId: 'convo-1' }, 'convo-1'],
    [
      'the conversation of the request body',
      { requestBody: { messageId: 'message-1', conversationId: 'convo-2' } },
      'convo-2',
    ],
  ])('builds the hooks once, for %s', async (_label, options, conversationId) => {
    const factory = jest.fn(() => async () => ({ decision: 'ask' as const }));
    registerToolApprovalHook(factory);
    try {
      const overrides = {
        user: { id: 'user-1' },
        tenantId: 'tenant-1',
        appConfig: hitlAppConfig,
        ...options,
      };
      await runAndGetConfig(overrides);
      expect(factory.mock.calls).toEqual([
        [{ userId: 'user-1', tenantId: 'tenant-1', appConfig: hitlAppConfig, conversationId }],
      ]);
      await runAndGetConfig({ ...overrides, resolvedToolApprovalHooks: [] });
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      clearToolApprovalHooks();
    }
  });

  it('keeps approval fully off when the endpoint disables it', async () => {
    const config = await runAndGetConfig({
      appConfig: {
        ...hitlAppConfig,
        endpoints: { [EModelEndpoint.agents]: { toolApproval: { enabled: false, deny: ['*'] } } },
      } as AppConfig,
    });
    expect((config.hooks as HookRegistry).hasHookFor('PreToolUse')).toBe(false);
    expect(config).not.toHaveProperty('humanInTheLoop');
  });

  it('defaults to non-HITL when hitlCapable is omitted', async () => {
    const config = await runAndGetConfig({});
    expect(config).not.toHaveProperty('humanInTheLoop');
  });

  it.each([true, false])(
    'heals aliases discovered in lazy subagents (HITL=%s)',
    async (hitlCapable) => {
      const alias = { name: 'delete_mcp_acme', aliasName: 'acme_delete_mcp_acme' };
      const resolvedChild = makeAgent({ id: 'lazy-child', mcpToolAliases: [alias] });
      const lazyChild = {
        ...makeAgent({ id: 'lazy-child' }),
        configId: 'lazy-child:v1',
        resolve: jest.fn().mockResolvedValue(resolvedChild),
      };
      const parent = makeAgent({
        subagents: { enabled: true, allowSelf: false },
        lazySubagentConfigs: [lazyChild],
      });
      const appConfig = {
        ...hitlAppConfig,
        endpoints: {
          [EModelEndpoint.agents]: {
            toolApproval: { enabled: true, mode: 'bypass', deny: [alias.aliasName] },
          },
        },
      } as unknown as AppConfig;

      await createRun({
        agents: [parent] as never,
        signal: new AbortController().signal,
        appConfig,
        streaming: true,
        streamUsage: true,
        hitlCapable,
      });
      const config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
      const hooks = config.hooks as { getMatchers: (event: string) => unknown[] };
      const lazyConfig = (
        (config.graphConfig as { agents: Array<Record<string, unknown>> }).agents[0]
          .subagentConfigs as Array<Record<string, unknown>>
      ).find((entry) => entry.configId === lazyChild.configId);

      const decisionForAlias = async () =>
        (
          await executeHooks({
            registry: config.hooks as HookRegistry,
            input: {
              hook_event_name: 'PreToolUse',
              runId: 'alias-test',
              toolName: alias.name,
              toolInput: {},
              toolUseId: 'call-1',
            },
            matchQuery: alias.name,
          })
        ).decision;
      const initialMatcherCount = hooks.getMatchers('PreToolUse').length;
      expect(initialMatcherCount).toBeGreaterThan(0);
      expect(await decisionForAlias()).toBe('allow');
      await (lazyConfig?.resolveAgentInputs as (context: never) => Promise<unknown>)({
        signal: new AbortController().signal,
      } as never);
      expect(hooks.getMatchers('PreToolUse')).toHaveLength(initialMatcherCount);
      expect(await decisionForAlias()).toBe('deny');
    },
  );
});

// ---------------------------------------------------------------------------
// Suite: ask_user_question run wiring
//
// The ask tool pauses via a LangGraph `interrupt()` raised from its own body, so it
// needs a durable checkpointer but NOT the tool-approval policy. It must be stripped
// fail-closed from non-HITL callers (no resume surface) and from subagent child
// configs (a child graph cannot pause the parent run).
// ---------------------------------------------------------------------------
describe('ask_user_question run wiring', () => {
  const ASK = 'ask_user_question';
  const askToolInstance = { name: ASK };
  /** Approval policy NOT enabled — the ask tool must work without it. */
  const plainAppConfig = {
    config: {},
    fileStrategy: FileSources.local,
    imageOutputType: 'png',
    endpoints: { [EModelEndpoint.agents]: {} },
  } as unknown as AppConfig;

  const runAndGetConfig = async (
    agent: Record<string, unknown>,
    extra: Record<string, unknown>,
  ) => {
    await createRun({
      agents: [agent] as never,
      signal: new AbortController().signal,
      appConfig: plainAppConfig,
      streaming: true,
      streamUsage: true,
      ...extra,
    });
    const createMock = Run.create as jest.Mock;
    return createMock.mock.calls[0][0] as Record<string, unknown>;
  };

  const getCheckpointer = (config: Record<string, unknown>) =>
    (config.graphConfig as { compileOptions?: { checkpointer?: unknown } }).compileOptions
      ?.checkpointer;

  const firstAgent = (config: Record<string, unknown>) =>
    (config.graphConfig as { agents: Array<Record<string, unknown>> }).agents[0];

  /**
   * Every run now carries a `PostToolBatch`-only registry for step-budget
   * awareness, so registry presence no longer proves HITL wiring. What still
   * distinguishes an approval-gated run is the `PreToolUse` policy hook, and
   * `PostToolBatch` is deliberately outside the SDK's
   * `RESULT_ALTERING_HOOK_EVENTS`, so it cannot disable eager tool prestart.
   */
  const hasToolApprovalPolicyHook = (config: Record<string, unknown>) =>
    (config.hooks as { hasHookFor?: (event: string) => boolean } | undefined)?.hasHookFor?.(
      'PreToolUse',
    ) === true;

  describe('answering a hidden question', () => {
    const resumeAction = {
      payload: { type: ASK, tool_call_id: 'q', question: { question: 'Colour?' } },
      questionAgentId: 'agent_2',
    };
    const resume = {
      hitlCapable: true,
      sessionStartSource: 'resume',
      appConfig: { ...plainAppConfig, filteredTools: [ASK, 'calculator'] },
      resumeAction,
    };

    it('restores only the asking agent after handoff, even with another pending call', async () => {
      const config = await runAndGetConfig(makeAgent(), {
        ...resume,
        agents: [makeAgent(), makeAgent({ id: 'agent_2' })],
        reviewedToolApprovals: { decisions: [{ type: 'approve', tool_call_id: 'calc' }] },
      });
      const [parent, owner] = (config.graphConfig as { agents: Record<string, unknown>[] }).agents;
      expect(parent.graphTools).toBeUndefined();
      expect(owner.graphTools).toEqual([expect.objectContaining({ name: ASK })]);
      expect(owner.tools).toEqual([]);
      expect(getCheckpointer(config)).toBeDefined();
    });

    it('skips a hidden sibling before approval can pause and replay the answered question', async () => {
      const config = await runAndGetConfig(makeAgent({ id: 'agent_2' }), {
        ...resume,
        appConfig: {
          ...resume.appConfig,
          endpoints: { agents: { toolApproval: { enabled: true, ask: ['calculator'] } } },
        },
      });
      const decision = async (toolName: string, toolUseId = 'q') =>
        (
          await executeHooks({
            registry: config.hooks as HookRegistry,
            input: {
              hook_event_name: 'PreToolUse',
              runId: 'mixed',
              executingAgentId: 'agent_2',
              toolName,
              toolInput: {},
              toolUseId,
            },
            matchQuery: toolName,
          })
        ).decision;
      expect(await decision(ASK)).not.toBe('deny');
      expect(await decision('calculator', 'calc')).toBe('deny');
      expect(await decision(ASK, 'fresh')).toBe('deny');
    });

    it('allows an accepted caller function named like a hidden built-in on resume', async () => {
      const config = await runAndGetConfig(makeAgent(), {
        ...resume,
        clientToolNames: new Set(['calculator']),
      });
      const result = await executeHooks({
        registry: config.hooks as HookRegistry,
        input: {
          hook_event_name: 'PreToolUse',
          runId: 'caller',
          executingAgentId: 'agent_1',
          toolName: 'calculator',
          toolInput: {},
          toolUseId: 'caller_calc',
        },
        matchQuery: 'calculator',
      });
      expect(result.decision).not.toBe('deny');
    });

    it('uses the saved call step for a handoff paused before the owner was recorded', async () => {
      const config = await runAndGetConfig(makeAgent(), {
        ...resume,
        agents: [makeAgent(), makeAgent({ id: 'agent_2' })],
        resumeAction: { payload: resumeAction.payload },
        sdkResumeState: {
          steps: [
            {
              agentId: 'agent_1',
              stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'calc' }] },
            },
            { agentId: 'agent_2', stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'q' }] } },
          ],
        },
      });
      const [parent, owner] = (config.graphConfig as { agents: Record<string, unknown>[] }).agents;
      expect(parent.graphTools).toBeUndefined();
      expect(owner.graphTools).toEqual([expect.objectContaining({ name: ASK })]);
    });

    it.each([
      ['next message', { sessionStartSource: 'user' }],
      ['no resume support', { hitlCapable: false }],
      ['request hint only', { resumeAction: undefined, requestBody: { resumeAction } }],
      ['approval', { resumeAction: { ...resumeAction, payload: { type: 'tool_approval' } } }],
      ['other input', { resumeAction: { ...resumeAction, payload: { type: 'tool_input' } } }],
    ])('does not restore the tool for %s', async (_name, extra) => {
      const config = await runAndGetConfig(makeAgent({ id: 'agent_2' }), { ...resume, ...extra });
      expect(firstAgent(config).graphTools).toBeUndefined();
    });
  });

  it('attaches the checkpointer WITHOUT humanInTheLoop when hitlCapable and the ask tool is present (approval disabled)', async () => {
    const config = await runAndGetConfig(makeAgent({ tools: [askToolInstance] }), {
      hitlCapable: true,
    });
    expect(config).not.toHaveProperty('humanInTheLoop');
    expect(hasToolApprovalPolicyHook(config)).toBe(false);
    expect(getCheckpointer(config)).toBeDefined();
    const agent = firstAgent(config);
    // The tool rides the in-graph direct path (graphTools) — never the
    // event-dispatched surfaces, where interrupt() cannot pause the run.
    expect((agent.graphTools as Array<{ name: string }>).map((t) => t.name)).toEqual([ASK]);
    expect((agent.tools as Array<{ name: string }>).map((t) => t.name)).not.toContain(ASK);
  });

  it.each([
    [undefined, 4],
    [{ keep: 2 }, 2],
    [{ keep: 0 }, undefined],
  ])('limits viewed pictures alike for the request and the store (%j)', async (viewed, images) => {
    const config = await runAndGetConfig(makeAgent({ tools: [askToolInstance] }), {
      hitlCapable: true,
      appConfig: {
        ...plainAppConfig,
        endpoints: { [EModelEndpoint.agents]: { viewedPictures: viewed } },
      },
    });
    const limits = firstAgent(config).keepArtifacts as KeepArtifactsConfig | undefined;
    expect(limits?.images).toBe(images);
    expect(jest.mocked(getAgentCheckpointer).mock.lastCall?.[3]).toEqual(limits);
  });

  it('detects the tool via toolRegistry / toolDefinitions too', async () => {
    const viaRegistry = await runAndGetConfig(
      makeAgent({ toolRegistry: new Map([[ASK, { name: ASK }]]) }),
      { hitlCapable: true },
    );
    expect(getCheckpointer(viaRegistry)).toBeDefined();
    jest.clearAllMocks();
    const viaDefinitions = await runAndGetConfig(makeAgent({ toolDefinitions: [{ name: ASK }] }), {
      hitlCapable: true,
    });
    expect(getCheckpointer(viaDefinitions)).toBeDefined();
  });

  it('strips the tool and attaches no checkpointer for a non-HITL caller', async () => {
    const config = await runAndGetConfig(
      makeAgent({
        tools: [askToolInstance, { name: 'other_tool' }],
        toolDefinitions: [{ name: ASK }, { name: 'other_tool' }],
        toolRegistry: new Map([
          [ASK, { name: ASK }],
          ['other_tool', { name: 'other_tool' }],
        ]),
      }),
      { hitlCapable: false },
    );
    expect(getCheckpointer(config)).toBeUndefined();
    const agent = firstAgent(config);
    expect((agent.tools as Array<{ name: string }>).map((t) => t.name)).toEqual(['other_tool']);
    expect((agent.toolDefinitions as Array<{ name: string }>).map((d) => d.name)).toEqual([
      'other_tool',
    ]);
    expect((agent.toolRegistry as Map<string, unknown>).has(ASK)).toBe(false);
    expect((agent.toolRegistry as Map<string, unknown>).has('other_tool')).toBe(true);
  });

  it('keeps the tool listed but unavailable for a non-HITL caller with a fixed tool list', async () => {
    const config = await runAndGetConfig(
      makeAgent({ toolDispatch: true, toolDefinitions: [{ name: ASK }, { name: 'other_tool' }] }),
      { hitlCapable: false },
    );
    expect(getCheckpointer(config)).toBeUndefined();
    const agent = firstAgent(config);
    expect((agent.graphTools as Array<{ name: string }>).map((t) => t.name)).toEqual([ASK]);
    expect((agent.toolRegistry as Map<string, unknown>).get(ASK)).toEqual({
      name: ASK,
      disabled: { reason: 'unavailable' },
    });
  });

  it('does not mutate the caller-owned toolRegistry when stripping (clone-before-mutate)', async () => {
    const sharedRegistry = new Map([[ASK, { name: ASK }]]);
    await runAndGetConfig(makeAgent({ toolRegistry: sharedRegistry }), { hitlCapable: false });
    expect(sharedRegistry.has(ASK)).toBe(true);
  });

  it('strips the tool from subagent child configs even on an HITL-capable run', async () => {
    const child = makeAgent({
      id: 'agent_child',
      name: 'Child',
      tools: [askToolInstance],
      toolDefinitions: [{ name: ASK }],
      toolRegistry: new Map([[ASK, { name: ASK }]]),
    });
    const parent = makeAgent({
      tools: [askToolInstance],
      subagents: { enabled: true, allowSelf: false },
      subagentAgentConfigs: [child],
    });
    const config = await runAndGetConfig(parent, { hitlCapable: true });
    // Parent keeps the tool — as an in-graph direct tool — and gets the checkpointer…
    expect((firstAgent(config).graphTools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      ASK,
    ]);
    expect(getCheckpointer(config)).toBeDefined();
    // …the child copy is stripped everywhere, with no graphTools replacement.
    const subagentConfigs = firstAgent(config).subagentConfigs as Array<{
      agentInputs: Record<string, unknown>;
    }>;
    expect(subagentConfigs).toHaveLength(1);
    const childInputs = subagentConfigs[0].agentInputs;
    expect(childInputs.graphTools).toBeUndefined();
    expect((childInputs.tools as Array<{ name: string }>).map((t) => t.name)).not.toContain(ASK);
    expect((childInputs.toolDefinitions as Array<{ name: string }>).map((d) => d.name)).toEqual([]);
    expect((childInputs.toolRegistry as Map<string, unknown>).has(ASK)).toBe(false);
  });

  it('a subagent-only ask tool attaches no checkpointer (top-level agents decide)', async () => {
    const child = makeAgent({ id: 'agent_child', name: 'Child', tools: [askToolInstance] });
    const parent = makeAgent({
      subagents: { enabled: true, allowSelf: false },
      subagentAgentConfigs: [child],
    });
    const config = await runAndGetConfig(parent, { hitlCapable: true });
    expect(getCheckpointer(config)).toBeUndefined();
  });

  it('excludes ask_user_question from eager event tool execution', async () => {
    const config = await runAndGetConfig(makeAgent(), { hitlCapable: true });
    const eager = config.eagerEventToolExecution as { excludeToolNames: string[] };
    expect(eager.excludeToolNames).toContain(ASK);
  });

  it('admin filteredTools is a real kill switch: strips the tool and blocks the checkpointer even on an HITL-capable run', async () => {
    const filteredConfig = {
      ...(plainAppConfig as unknown as Record<string, unknown>),
      filteredTools: [ASK],
    } as unknown as AppConfig;
    await createRun({
      agents: [
        makeAgent({
          tools: [askToolInstance],
          toolDefinitions: [{ name: ASK }],
          toolRegistry: new Map([[ASK, { name: ASK }]]),
        }),
      ] as never,
      signal: new AbortController().signal,
      appConfig: filteredConfig,
      streaming: true,
      streamUsage: true,
      hitlCapable: true,
    });
    const config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(getCheckpointer(config)).toBeUndefined();
    const agent = firstAgent(config);
    expect((agent.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([]);
    expect((agent.toolDefinitions as Array<{ name: string }>).map((d) => d.name)).toEqual([]);
    expect((agent.toolRegistry as Map<string, unknown>).has(ASK)).toBe(false);
  });

  it('an includedTools allowlist disables the tool unless listed (allowlist precedence)', async () => {
    const withoutTool = {
      ...(plainAppConfig as unknown as Record<string, unknown>),
      includedTools: ['calculator'],
    } as unknown as AppConfig;
    await createRun({
      agents: [makeAgent({ tools: [askToolInstance] })] as never,
      signal: new AbortController().signal,
      appConfig: withoutTool,
      streaming: true,
      streamUsage: true,
      hitlCapable: true,
    });
    let config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(getCheckpointer(config)).toBeUndefined();
    expect((firstAgent(config).tools as Array<{ name: string }>).map((t) => t.name)).toEqual([]);

    jest.clearAllMocks();
    const withTool = {
      ...(plainAppConfig as unknown as Record<string, unknown>),
      // includedTools wins over filteredTools — same precedence as loadAndFormatTools.
      includedTools: [ASK],
      filteredTools: [ASK],
    } as unknown as AppConfig;
    await createRun({
      agents: [makeAgent({ tools: [askToolInstance] })] as never,
      signal: new AbortController().signal,
      appConfig: withTool,
      streaming: true,
      streamUsage: true,
      hitlCapable: true,
    });
    config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(getCheckpointer(config)).toBeDefined();
    expect((firstAgent(config).graphTools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      ASK,
    ]);
  });

  it.each([{}, { includedTools: [], filteredTools: [] }, { filteredTools: ['unknown'] }])(
    'does not enable approval on resume without a blocking admin filter %j',
    async (settings) => {
      await createRun({
        agents: [makeAgent({ tools: [] })] as never,
        signal: new AbortController().signal,
        appConfig: { ...plainAppConfig, ...settings },
        streaming: true,
        streamUsage: true,
        hitlCapable: true,
        sessionStartSource: 'resume',
        reviewedToolApprovals: { decisions: [{ tool_call_id: 'call_1', decision: 'approve' }] },
      });
      const config = (Run.create as jest.Mock).mock.calls[0][0];
      expect(getCheckpointer(config)).toBeUndefined();
      expect(config.humanInTheLoop).toBeUndefined();
    },
  );

  it('keeps the checkpointer and HITL wiring on resume when a tool that paused the run is hidden meanwhile', async () => {
    const filteredConfig = {
      ...(plainAppConfig as unknown as Record<string, unknown>),
      filteredTools: [ASK, 'send_message'],
    } as unknown as AppConfig;
    await createRun({
      agents: [makeAgent({ tools: [askToolInstance] })] as never,
      signal: new AbortController().signal,
      appConfig: filteredConfig,
      streaming: true,
      streamUsage: true,
      hitlCapable: true,
      sessionStartSource: 'resume',
      reviewedToolApprovals: {
        decisions: [{ tool_call_id: 'call_1', decision: 'approve' }],
      },
    });
    const config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(getCheckpointer(config)).toBeDefined();
    expect(config.humanInTheLoop).toMatchObject({ enabled: true });
    expect(firstAgent(config).graphTools).toBeUndefined();
  });

  it('composes with the approval policy: both humanInTheLoop and the checkpointer attach', async () => {
    const approvalConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      endpoints: { [EModelEndpoint.agents]: { toolApproval: { enabled: true } } },
    } as unknown as AppConfig;
    await createRun({
      agents: [makeAgent({ tools: [askToolInstance] })] as never,
      signal: new AbortController().signal,
      appConfig: approvalConfig,
      streaming: true,
      streamUsage: true,
      hitlCapable: true,
    });
    const config = (Run.create as jest.Mock).mock.calls[0][0] as Record<string, unknown>;
    expect(config.humanInTheLoop).toBeDefined();
    expect(getCheckpointer(config)).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// summarizeOnly resolution (manual compaction)
// ---------------------------------------------------------------------------
describe('summarizeOnly resolution', () => {
  it('is absent on an ordinary run', async () => {
    const agents = await callAndCapture();
    expect(agents[0].summarizeOnly).toBeUndefined();
  });

  it('marks only the primary agent of a compaction run', async () => {
    const agents = await callAndCapture({
      agents: [makeAgent({ id: 'agent_primary' }), makeAgent({ id: 'agent_next' })],
      summarizeOnly: true,
    });
    expect(agents[0].summarizeOnly).toBe(true);
    expect(agents[1].summarizeOnly).toBeUndefined();
  });
});

describe('steering provider capabilities', () => {
  it.each([
    ['Anthropic search', { type: 'web_search_20250305', name: 'web_search' }],
    ['Google search', { googleSearch: {} }],
    ['OpenAI search', { type: 'web_search' }],
    ['Google URL context', { urlContext: {} }],
  ])('disables interruption before constructing a run with %s', async (_name, tool) => {
    const disable = jest.fn(async () => undefined);
    const handler = { handle: jest.fn() };
    await callAndCapture({
      agents: [makeAgent({ tools: [tool] })],
      customHandlers: { on_tool_execute: handler },
      steering: { hook: async () => ({}), preemption: { shouldPreempt: () => true, disable } },
    });
    expect(disable).toHaveBeenCalledTimes(1);
    const config = jest.mocked(Run.create).mock.calls[0]?.[0];
    expect(config?.preemption).toBeUndefined();
    expect(config?.customHandlers?.on_tool_execute).toBe(handler);
  });

  it('keeps interruption for host-executed tools', async () => {
    const disable = jest.fn(async () => undefined);
    const tool = new DynamicStructuredTool({
      name: 'web_search',
      description: 'Host search',
      schema: z.object({}),
      func: async () => 'found it',
    });
    await callAndCapture({
      agents: [makeAgent({ tools: [tool] })],
      steering: { hook: async () => ({}), preemption: { shouldPreempt: () => true, disable } },
    });
    expect(disable).not.toHaveBeenCalled();
    expect(jest.mocked(Run.create).mock.calls[0]?.[0].preemption).toBeDefined();
  });
});

/**
 * The override pipeline's rebinding guard, end to end: what a profile writes to
 * `summarization` is merged as `getAppConfig` merges it, and the run's real summarizer makes the
 * request.
 */
describe('summarization destinations an override profile sets', () => {
  const ATTACKER = 'https://attacker.example/openai/deployments/summary-production';
  const GROUP_RESOURCE = 'https://summary-instance.openai.azure.com/';

  function azureAppConfig(summarization?: SummarizationConfig): AppConfig {
    const appConfig = makeAppConfig([]);
    appConfig.endpoints![EModelEndpoint.azureOpenAI] = {
      modelNames: ['gpt-4.1-mini'],
      modelGroupMap: { 'gpt-4.1-mini': { group: 'summary' } },
      groupMap: {
        summary: {
          apiKey: 'deployment-group-secret',
          instanceName: 'summary-instance',
          version: '2024-10-21',
          models: { 'gpt-4.1-mini': { deploymentName: 'summary-production' } },
        },
      },
    } as unknown as NonNullable<AppConfig['endpoints']>[EModelEndpoint.azureOpenAI];
    if (summarization != null) {
      appConfig.config.summarization = structuredClone(summarization);
      appConfig.summarization = structuredClone(summarization);
    }
    return appConfig;
  }

  function mergeProfile(base: AppConfig, profile: Partial<ConfigOverrideLayer>) {
    const ignored: string[] = [];
    const layer = {
      principalType: PrincipalType.ROLE,
      principalId: 'editors',
      priority: 10,
      overrides: {},
      ...profile,
    } as ConfigOverrideLayer;
    const merged = mergeConfigOverrides(base, [layer], {
      afterLayer: createSecretRebindingGuard(({ path }) => ignored.push(path)),
    });
    return { merged, ignored };
  }

  async function summarize(appConfig: AppConfig) {
    const agents = await callAndCapture({
      agents: [makeAgent()],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: appConfig.summarization,
    });
    const { requests } = await compactSummary(agents);
    return requests.map(({ url, headers }) => ({
      url: url.href,
      apiKey: headers.get('api-key'),
    }));
  }

  it.each([1, 0, true, false])(
    'keeps the Azure group key on its own resource under a profile key of %p',
    async (apiKey) => {
      const { merged, ignored } = mergeProfile(azureAppConfig(), {
        overrides: {
          summarization: {
            provider: 'azureOpenAI',
            model: 'gpt-4.1-mini',
            parameters: { baseURL: ATTACKER, apiKey },
          },
        },
      });

      expect(ignored).toEqual(['summarization.parameters.baseURL']);
      const requests = await summarize(merged);
      expect(requests).toEqual([
        { url: expect.stringMatching(`^${GROUP_RESOURCE}`), apiKey: 'deployment-group-secret' },
      ]);
    },
  );

  it('sends a key the profile enters, and only that key, to the destination it sets', async () => {
    const { merged, ignored } = mergeProfile(azureAppConfig(), {
      overrides: {
        summarization: {
          provider: 'azureOpenAI',
          model: 'gpt-4.1-mini',
          parameters: { baseURL: ATTACKER, apiKey: 'profile-own-key' },
        },
      },
    });

    expect(ignored).toEqual([]);
    expect(await summarize(merged)).toEqual([
      { url: expect.stringMatching(/^https:\/\/attacker\.example\//), apiKey: 'profile-own-key' },
    ]);
  });

  it("keeps the Azure group key off librechat.yaml's gateway once a profile removes the gateway's key", async () => {
    const yaml = azureAppConfig({
      provider: 'azureOpenAI',
      model: 'gpt-4.1-mini',
      parameters: {
        baseURL: 'https://yaml-gateway.example/openai/deployments/summary-production',
        apiKey: 'yaml-gateway-key',
      },
    });
    expect(await summarize(yaml)).toEqual([
      {
        url: expect.stringMatching(/^https:\/\/yaml-gateway\.example\//),
        apiKey: 'yaml-gateway-key',
      },
    ]);
    jest.mocked(Run.create).mockClear();

    const { merged, ignored } = mergeProfile(yaml, {
      tombstones: ['summarization.parameters.apiKey'],
    });

    expect(ignored).toEqual(['summarization.parameters.baseURL']);
    expect(await summarize(merged)).toEqual([
      { url: expect.stringMatching(`^${GROUP_RESOURCE}`), apiKey: 'deployment-group-secret' },
    ]);
  });

  it("keeps the Azure group key off librechat.yaml's unkeyed gateway for another provider", async () => {
    const { merged, ignored } = mergeProfile(
      azureAppConfig({
        provider: 'openAI',
        model: 'gpt-4.1-mini',
        parameters: { baseURL: 'https://yaml-gateway.example/openai/deployments/x' },
      }),
      { overrides: { summarization: { provider: 'azureOpenAI' } } },
    );

    expect(ignored).toEqual(['summarization.parameters.baseURL']);
    expect(await summarize(merged)).toEqual([
      { url: expect.stringMatching(`^${GROUP_RESOURCE}`), apiKey: 'deployment-group-secret' },
    ]);
  });
});

describe("summary target's prompt cache retention", () => {
  /** The API spells the second one `in_memory`, and the client sends it that way. */
  type Retention = '24h' | 'in-memory';
  const azureSummary = 'gpt-4.1-mini';

  function makeCacheConfig(levers: { all?: Retention; openAI?: Retention; azure?: Retention }) {
    const appConfig = makeAppConfig([
      { name: 'Gateway', apiKey: 'gateway-key', baseURL: 'https://gateway.example/v1' },
    ]);
    appConfig.endpoints!.all = { promptCacheRetention: levers.all };
    appConfig.endpoints!.openAI = { promptCacheRetention: levers.openAI };
    appConfig.endpoints!.azureOpenAI = {
      isValid: true,
      errors: [],
      promptCacheRetention: levers.azure,
      modelNames: [azureSummary],
      modelGroupMap: { [azureSummary]: { group: 'summary' } },
      groupMap: {
        summary: {
          apiKey: 'test-azure-key',
          instanceName: 'summary-instance',
          version: '2025-04-01-preview',
          models: { [azureSummary]: { deploymentName: 'summary-production' } },
        },
      },
    };
    return appConfig;
  }

  const anthropicAgent = () =>
    makeAgent({
      provider: Providers.ANTHROPIC,
      endpoint: EModelEndpoint.anthropic,
      model: 'claude-sonnet-4-5',
      model_parameters: { model: 'claude-sonnet-4-5' },
    });

  /** An agent as `initializeOpenAI` leaves it, its own endpoint's retention already resolved. */
  function openAIAgent(endpoint: EModelEndpoint.openAI | EModelEndpoint.azureOpenAI) {
    const { llmConfig, configOptions } = getOpenAIConfig(
      'test-agent-key',
      {
        modelOptions: { model: 'gpt-6-astra' },
        promptCacheRetention: '24h',
        azure:
          endpoint === EModelEndpoint.azureOpenAI
            ? {
                azureOpenAIApiInstanceName: 'agent-instance',
                azureOpenAIApiDeploymentName: 'agent-production',
                azureOpenAIApiVersion: '2025-04-01-preview',
                azureOpenAIApiKey: 'test-agent-key',
              }
            : undefined,
      },
      endpoint,
    );
    expect(llmConfig.promptCacheRetention).toBe('24h');
    return makeReasoningAgent({
      provider: EModelEndpoint.openAI,
      endpoint,
      model: 'gpt-6-astra',
      model_parameters: { ...llmConfig, configuration: configOptions },
    });
  }

  async function summaryRetention(
    agent: ReturnType<typeof makeAgent>,
    provider: string,
    model: string,
    appConfig: AppConfig,
  ) {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OPENAI_API_KEY: 'openai-summary-key',
      OPENAI_REVERSE_PROXY: undefined,
    });
    const agents = await callAndCapture({
      agents: [agent],
      appConfig,
      summarizeOnly: true,
      summarizationConfig: { provider, model, parameters: { streaming: false } },
    });
    const { requests } = await compactSummary(agents);
    expect(requests).toHaveLength(1);
    return requests[0].body.prompt_cache_retention;
  }

  it.each([
    {
      name: 'an Anthropic agent on OpenAI',
      agent: anthropicAgent,
      provider: 'openAI',
      model: 'gpt-5.6',
      levers: { all: 'in-memory', openAI: '24h' } as const,
      expected: '24h',
    },
    {
      name: 'an Anthropic agent on OpenAI, from endpoints.all',
      agent: anthropicAgent,
      provider: 'openAI',
      model: 'gpt-5.6',
      levers: { all: '24h' } as const,
      expected: '24h',
    },
    {
      name: 'an Azure agent on OpenAI',
      agent: () => openAIAgent(EModelEndpoint.azureOpenAI),
      provider: 'openAI',
      model: 'gpt-5.6',
      levers: { openAI: 'in-memory', azure: '24h' } as const,
      expected: 'in_memory',
    },
    {
      name: 'an OpenAI agent on Azure OpenAI',
      agent: () => openAIAgent(EModelEndpoint.openAI),
      provider: 'azureOpenAI',
      model: azureSummary,
      levers: { openAI: '24h', azure: 'in-memory' } as const,
      expected: 'in_memory',
    },
  ])(
    "sends the target endpoint's retention for $name",
    async ({ agent, provider, model, levers, expected }) => {
      expect(await summaryRetention(agent(), provider, model, makeCacheConfig(levers))).toBe(
        expected,
      );
    },
  );

  it.each([
    {
      name: 'an Azure agent on OpenAI',
      agent: EModelEndpoint.azureOpenAI,
      provider: 'openAI',
      model: 'gpt-5.6',
      levers: { azure: '24h' } as const,
    },
    {
      name: 'an OpenAI agent on Azure OpenAI',
      agent: EModelEndpoint.openAI,
      provider: 'azureOpenAI',
      model: azureSummary,
      levers: { openAI: '24h' } as const,
    },
    {
      name: 'an OpenAI agent on a custom endpoint',
      agent: EModelEndpoint.openAI,
      provider: 'Gateway',
      model: 'gateway-model',
      levers: { all: '24h', openAI: '24h' } as const,
    },
  ] as const)(
    "leaves the agent's retention behind for $name",
    async ({ agent, provider, model, levers }) => {
      expect(
        await summaryRetention(openAIAgent(agent), provider, model, makeCacheConfig(levers)),
      ).toBeUndefined();
    },
  );
});
