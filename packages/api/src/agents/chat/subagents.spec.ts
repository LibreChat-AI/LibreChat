import { FileSources, AgentCapabilities, EImageOutputType } from 'librechat-data-provider';
import type { Agent, AgentSubagentsConfig } from 'librechat-data-provider';
import type { SubagentResolveContext } from '@librechat/agents';
import type { AppConfig } from '@librechat/data-schemas';
import type { SubagentThreadTaskStore as Store } from '~/agents/subagentThreads';
import type { WorkspaceAttachmentToolContext } from '~/code/attachments';
import type { GraphSubagentHostConfig } from '~/agents/discovery';
import type { SubagentRun, SubagentDeps } from './subagents';
import type { InitializedAgent } from '~/agents/initialize';
import type { TurnScope } from '~/agents/scope';
import type { RequestUser } from '~/types/http';
import { resolveTurnDeliveryRouting } from '~/agents/files/delivery';
import { SubagentThreadTaskStore } from '~/agents/subagentThreads';
import { createSubagentCodeRouting } from '~/code/targets';
import { prepareSubagents } from './subagents';

const user: RequestUser = {
  _id: 'user-1',
  id: 'user-1',
  email: 'user@example.test',
  emailVerified: true,
  provider: 'local',
};
const config: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: EImageOutputType.PNG,
};

function makeAgent(id: string, subagents?: AgentSubagentsConfig): Agent {
  return {
    _id: `${id}-doc`,
    id,
    name: id,
    description: null,
    created_at: 0,
    avatar: null,
    provider: 'openAI',
    model: 'gpt-test',
    model_parameters: {
      temperature: 1,
      maxContextTokens: 4096,
      max_context_tokens: 4096,
      max_output_tokens: 1024,
      top_p: 1,
      frequency_penalty: 0,
      presence_penalty: 0,
    },
    subagents,
  };
}

function makeConfig(agent: Agent): InitializedAgent {
  return {
    ...agent,
    tools: [],
    attachments: [],
    requestAttachments: [],
    currentRequestAttachments: [],
    agentContextAttachments: [],
    toolContextMap: {},
    maxContextTokens: 1000,
    useLegacyContent: false,
    resendFiles: false,
    deliveryRouting: resolveTurnDeliveryRouting({ agent: { provider: 'openAI' } }),
    codeEnvAvailable: false,
    statefulCodeSessions: false,
    statefulCodeEnvironment: undefined,
    codeSessionKey: 'execute_code',
    codeExecutionContext: {
      baseUrl: 'https://code.example.test/v1',
      codeSessionKey: 'execute_code',
      executionProfile: 'default',
      statefulSessions: false,
    },
    skillAuthoringAvailable: false,
  };
}

function makeStore(): Store {
  return new SubagentThreadTaskStore({
    acquireSubagentThreadLease: jest.fn(),
    claimSubagentTaskResult: jest.fn(),
    countActiveSubagentThreadLeases: jest.fn(),
    deleteConvos: jest.fn(),
    deleteMessages: jest.fn(),
    getConvo: jest.fn(),
    getSubagentTaskControlReplay: jest.fn(),
    getMessages: jest.fn(),
    listActiveSubagentThreadLeases: jest.fn(),
    recordSubagentTaskControlReceipt: jest.fn(),
    releaseSubagentThreadLease: jest.fn(),
    reserveSubagentThread: jest.fn(),
    renewSubagentThreadLease: jest.fn(),
    saveConvo: jest.fn(),
    saveMessage: jest.fn(),
  });
}

const CHILD_ID = 'agent_child';
const enabled: AgentSubagentsConfig = { enabled: true, allowSelf: false, agent_ids: [CHILD_ID] };

function setup({
  capabilities = [AgentCapabilities.subagents, AgentCapabilities.tools],
  depth,
  canView = true,
}: { capabilities?: string[]; depth?: number; canView?: boolean } = {}) {
  const req: TurnScope = { user, config, body: {} };
  const signal = new AbortController().signal;
  const primaryConfig: GraphSubagentHostConfig = makeConfig(makeAgent('agent_primary', enabled));
  const child = makeAgent(CHILD_ID);
  const calls: string[] = [];
  const getAppConfig = async () => config;
  const run: SubagentRun<WorkspaceAttachmentToolContext> = {
    req,
    signal,
    appConfig: config,
    enabledCapabilities: new Set(capabilities),
    runtimeRequestBody: {},
    requestConversation: depth == null ? null : { subagentThread: { depth } },
    conversationId: 'convo-1',
    allowedProviders: new Set(['openAI']),
    memoryAvailable: false,
    backgroundToolsAvailable: false,
    accessibleSkillIds: [],
    editableSkillIds: [],
    skillCreateAllowed: false,
    skillsCapabilityEnabled: false,
    ephemeralSkillsToggle: false,
    deferredToolsAvailable: false,
    programmaticToolsAvailable: false,
    primaryConfig,
    agentConfigs: new Map(),
    agentToolContexts: new Map(),
    endpointTokenConfigByAgentId: new Map(),
    userMCPAuthMap: {},
    toolExecuteOptions: {},
    subagentCodeRouting: createSubagentCodeRouting<WorkspaceAttachmentToolContext>({
      getAppConfig,
      getInheritedEnvironments: () => undefined,
      sharedRunFiles: false,
    }),
    primeAttachments: jest.fn(async () => undefined),
  };
  const deps: SubagentDeps<WorkspaceAttachmentToolContext> = {
    initializeAgent: jest.fn(async ({ agent }) => {
      calls.push(`initialize:${agent.id}`);
      return makeConfig(agent);
    }),
    validateAgentModel: jest.fn(async () => ({ isValid: true })),
    loadTools: jest.fn(() => undefined),
    loadAgentCopy: jest.fn(async ({ id }) => (id === CHILD_ID ? child : null)),
    checkPermission: jest.fn(async ({ resourceId }) => {
      calls.push(`view:${resourceId}`);
      return canView;
    }),
    getAppConfig,
    getAccessibleMcpServerNames: async () => [],
    buildAgentToolContext: () => ({}),
    createProvisionFilesCallback: () => async () => undefined,
    threadStore: makeStore(),
  };
  return { run, deps, primaryConfig, calls, signal };
}

describe('prepareSubagents', () => {
  it('leaves an agent without subagents when the capability is off', async () => {
    const { run, deps, primaryConfig } = setup({ capabilities: [AgentCapabilities.tools] });

    const { subagentTasks } = await prepareSubagents(run, deps);

    expect(primaryConfig.subagents).toBeUndefined();
    expect(primaryConfig).toMatchObject({
      lazySubagentConfigs: undefined,
      subagentGraphConfigs: undefined,
    });
    expect(subagentTasks).toBeUndefined();
    expect(deps.loadAgentCopy).not.toHaveBeenCalled();
  });

  it('leaves a subagent thread at the depth limit without subagents', async () => {
    const { run, deps, primaryConfig } = setup({ depth: 1_000 });

    await prepareSubagents(run, deps);

    expect(primaryConfig.subagents).toBeUndefined();
    expect(deps.loadAgentCopy).not.toHaveBeenCalled();
  });

  it('lists a viewable child without initializing it, and initializes it when selected', async () => {
    const { run, deps, primaryConfig, calls } = setup();

    await prepareSubagents(run, deps);

    const [descriptor] = primaryConfig.lazySubagentConfigs ?? [];
    expect(descriptor).toMatchObject({ id: CHILD_ID });
    expect(descriptor.configId).toEqual(expect.stringContaining(`${CHILD_ID}:`));
    expect(deps.initializeAgent).not.toHaveBeenCalled();

    const callSignal = new AbortController().signal;
    const context: SubagentResolveContext = {
      descriptor: {
        type: CHILD_ID,
        name: CHILD_ID,
        description: '',
        configId: descriptor.configId,
      },
      executionId: 'execution-1',
      parentRunId: 'run-1',
      signal: callSignal,
    };
    const resolved = await descriptor.resolve(context);

    expect(resolved.id).toBe(CHILD_ID);
    expect(calls).toEqual([
      `view:${CHILD_ID}-doc`,
      `view:${CHILD_ID}-doc`,
      `initialize:${CHILD_ID}`,
    ]);
    expect(deps.validateAgentModel).toHaveBeenCalledWith(expect.objectContaining({ id: CHILD_ID }));
    expect(deps.loadTools).toHaveBeenCalledWith(callSignal);
    expect(deps.initializeAgent).toHaveBeenCalledWith(
      expect.objectContaining({ signal: callSignal, conversationId: 'convo-1' }),
    );
  });

  it('leaves out a child the user cannot view', async () => {
    const { run, deps, primaryConfig } = setup({ canView: false });

    await prepareSubagents(run, deps);

    expect(primaryConfig.lazySubagentConfigs).toEqual([]);
    expect(primaryConfig.subagentAgentConfigs).toEqual([]);
    expect(deps.initializeAgent).not.toHaveBeenCalled();
  });
});
