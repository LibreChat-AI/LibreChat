import { Types } from 'mongoose';
import { HumanMessage } from '@langchain/core/messages';
import { modelSpecAgentId, loadModelSpecHandoff } from '../specs';
import { createTurnUsage } from '~/insights/record';
import { injectSkillPrimes } from '../skills';
/**
 * Stub `buildBashExecutionToolDescription` since the installed SDK version
 * may pre-date the export. Kept as a partial mock so `Providers` and the
 * rest of the namespace come through `jest.requireActual`.
 */
jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  ReadFileToolDefinition: {
    name: 'read_file',
    description: 'read skill files using {skillName}/{filePath} and SKILL.md',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'For skill files: "{skillName}/{path}".',
        },
      },
    },
    responseFormat: 'content',
  },
  BashExecutionToolDefinition: {
    name: 'bash_tool',
    description: 'bash',
    schema: { type: 'object', properties: {} },
  },
  buildBashExecutionToolDescription: ({
    enableToolOutputReferences,
  }: {
    enableToolOutputReferences?: boolean;
  } = {}): string =>
    enableToolOutputReferences === true ? 'bash {{tool<idx>turn<turn>}}' : 'bash',
}));

import { Providers, initializeModel } from '@librechat/agents';
import { createHash } from 'node:crypto';
import { logger } from '@librechat/data-schemas';
import {
  createRepositoryInstructionLoader,
  createRepositoryInstructionSource,
} from '../../code/instructions';
import {
  Tools,
  Constants,
  ErrorTypes,
  Permissions,
  EModelEndpoint,
  EImageOutputType,
  EToolResources,
  FileContext,
  FileSources,
  PermissionTypes,
  RetentionMode,
  MemoryAccess,
  AgentCapabilities,
  agentsEndpointSchema,
  exhibitsConfigSchema,
  configSchema,
  setFileConfigRegexCompiler,
} from 'librechat-data-provider';
import type { AppConfig, IMongoFile } from '@librechat/data-schemas';
import type {
  Agent,
  TFile,
  TModelSpec,
  AgentBuilderField,
  FiltersConfig,
  AgentInstructionsPrompt,
} from 'librechat-data-provider';
import type {
  RequestBody,
  ServerRequest,
  InitializeResultBase,
  EndpointTokenConfig,
} from '~/types';
import type { ResolveLinkedInstructions } from '../instructions/linked';
import type { InitializeAgentDbMethods, InitializeAgentParams } from '../initialize';
import type { CodeExecutionContext } from '../execution';
import type { GraphSubagentHostConfig } from '../discovery';
import { executionFixture, readTool } from '~/agents/authority/execution.helper';
import { formatFileSearchContext } from '~/files/rag/queued';
import { getMCPRequestContext } from '~/mcp/request';
import type { ProjectFileRecord } from '../../projects/resources';
import { toCanonicalProjectResource } from '../../projects/resources';
import { DEFAULT_MAX_CONTEXT_TOKENS } from '../initialize';
import { createRequestAgentExecutionContext } from '../runtime';
import { resolveMarkerTools } from '../markers';
import { user, config } from '../chat/__tests__/helpers/agents';
import { createTurnScope } from '../scope';
import { resolveToolApprovalPolicy } from '../hitl/policy';
import { resolveAgentBuilderRunApproval } from '../builder';
import { discoverConnectedAgents, initializeLoadedAgent } from '../discovery';

// Mock logger — `format` must be a callable factory so @librechat/data-schemas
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

const mockExtractLibreChatParams = jest.fn();
const mockGetModelMaxTokens = jest.fn();
const mockOptionalChainWithEmptyCheck = jest.fn();
const mockGetThreadData = jest.fn();

jest.mock('~/utils', () => ({
  ...jest.requireActual('~/utils'),
  createCodeApiRateLimitBudget: (...args: unknown[]) =>
    jest.requireActual('~/utils').createCodeApiRateLimitBudget(...args),
  getSafeErrorMetadata: (...args: unknown[]) =>
    jest.requireActual('~/utils').getSafeErrorMetadata(...args),
  extractLibreChatParams: (...args: unknown[]) => mockExtractLibreChatParams(...args),
  getModelMaxTokens: (...args: unknown[]) => mockGetModelMaxTokens(...args),
  optionalChainWithEmptyCheck: (...args: unknown[]) => mockOptionalChainWithEmptyCheck(...args),
  getThreadData: (...args: unknown[]) => mockGetThreadData(...args),
}));

const mockGetProviderConfig = jest.fn();
jest.mock('~/endpoints', () => ({
  getProviderConfig: (...args: unknown[]) => mockGetProviderConfig(...args),
}));

jest.mock('~/files', () => ({
  filterFilesByEndpointRuntimeConfig: jest.fn(() => []),
}));

jest.mock('~/prompts', () => ({
  generateArtifactsPrompt: jest.fn(() => null),
  generateVisualsPrompt: ({ kinds, custom }: { kinds: boolean; custom?: object }) =>
    [kinds && 'How to draw a visual', custom && 'How to draw one yourself']
      .filter(Boolean)
      .join('; ') || undefined,
}));

jest.mock('../resources', () => ({
  primeResources: jest.fn().mockResolvedValue({
    attachments: [],
    tool_resources: undefined,
  }),
}));

jest.mock('../../middleware/modelBoundContent', () => {
  const actual = jest.requireActual('../../middleware/modelBoundContent');
  /* Real by default; a single test overrides it to stand in for a policy that started
   * refusing a file after it was attached. */
  return {
    ...actual,
    assertModelBoundContent: jest.fn((...args: unknown[]) =>
      (actual as { assertModelBoundContent: (...a: unknown[]) => void }).assertModelBoundContent(
        ...args,
      ),
    ),
  };
});

import { initializeAgent } from '../initialize';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '../chat/origin';
import { createOpenIDTokenRefresh } from '~/middleware/openid';
import { bindUpstreamTokens } from '~/auth/openid/upstream';
import { resolveHeaders } from '~/utils/env';
import { getOpenAILLMConfig } from '~/endpoints/openai/llm';
import { createProvisionFilesCallback } from '~/files/provision/callback';
import { createFileProvisionRecovery } from '~/files/operations';
import { selectCodeFiles } from '~/files/code/priming';
import { applyContextToAgent } from '../context';
import { normalizeAdditionalInstructions } from '../systemParts';
import { formatChatProjectInstructions } from '../../projects/context';
import { getProjectFileOwner, markProjectFile } from '~/files/rag/owner';
import { primeResources } from '../resources';
import { setTurn } from '../chat/turn.helper';
import { isFatalAgentInitializationError } from '../errors';
import { canAgentGraphPause } from '../hitl/admission';
import { ContentFilterError } from '~/middleware/contentFilter';
import { configureFileConfigRegexEngine } from '../../files/regexEngine';
import type { GoogleClientOptions, LCTool } from '@librechat/agents';
import type { MCPSignIn } from '~/mcp/signin';
import { getMCPSignInRunner } from '~/mcp/signin';

const realUtils = jest.requireActual<typeof import('~/utils')>('~/utils');

/**
 * Creates minimal mock objects for initializeAgent tests.
 *
 * @param overrides.overrideProvider - Simulates the value returned by `getProviderConfig`.
 *   Defaults to `provider` (native endpoint where no remapping occurs). Set to a different
 *   value (e.g. `Providers.OPENAI`) alongside a custom `provider` to simulate a custom
 *   endpoint whose provider is resolved to a built-in.
 * @param overrides.useRealTokenLookup - When true, `getModelMaxTokens` delegates to the real
 *   implementation so tests exercise actual token-map resolution. Otherwise a controlled
 *   `modelDefault` is returned.
 */
function createMocks(overrides?: {
  provider?: string;
  overrideProvider?: string;
  model?: string;
  maxContextTokens?: number;
  modelDefault?: number;
  maxOutputTokens?: number;
  endpointTokenConfig?: EndpointTokenConfig;
  useRealTokenLookup?: boolean;
  providerTools?: unknown[];
  loadedToolDefinitions?: Array<{
    name: string;
    description?: string;
    parameters?: object;
  }>;
  structuredTools?: unknown[];
}) {
  const {
    provider = Providers.OPENAI,
    overrideProvider,
    model = 'test-model',
    maxContextTokens,
    modelDefault = 200000,
    maxOutputTokens = 4096,
    endpointTokenConfig,
    useRealTokenLookup = false,
    providerTools,
    loadedToolDefinitions = [],
    structuredTools = [],
  } = overrides ?? {};

  const resolvedOverrideProvider = overrideProvider ?? provider;

  const agent = {
    id: 'agent-1',
    model,
    provider,
    tools: [],
    model_parameters: { model },
  } as unknown as Agent;

  const req = {
    user: { id: 'user-1' },
    config: {},
  } as unknown as ServerRequest;

  const res = {} as unknown as import('express').Response;

  const mockGetOptions = jest.fn().mockResolvedValue({
    llmConfig: { model, maxTokens: maxOutputTokens },
    endpointTokenConfig,
    ...(providerTools !== undefined ? { tools: providerTools } : {}),
  } satisfies InitializeResultBase);

  mockGetProviderConfig.mockReturnValue({
    getOptions: mockGetOptions,
    overrideProvider: resolvedOverrideProvider,
  });

  mockExtractLibreChatParams.mockReturnValue({
    resendFiles: false,
    maxContextTokens,
    modelOptions: { model },
  });

  if (useRealTokenLookup) {
    mockGetModelMaxTokens.mockImplementation(realUtils.getModelMaxTokens);
  } else {
    mockGetModelMaxTokens.mockReturnValue(modelDefault);
  }

  // Real implementation: treats 0 as a valid (non-empty) value — load-bearing for the maxContextTokens=0 test
  mockOptionalChainWithEmptyCheck.mockImplementation(realUtils.optionalChainWithEmptyCheck);

  const loadTools = jest.fn().mockResolvedValue({
    tools: structuredTools,
    toolContextMap: {},
    dynamicToolContextMap: {},
    userMCPAuthMap: undefined,
    toolRegistry: undefined,
    toolDefinitions: loadedToolDefinitions,
    hasDeferredTools: false,
  });

  const db: InitializeAgentDbMethods = {
    getProjectFiles: jest.fn().mockResolvedValue([]),
    getFiles: jest.fn().mockResolvedValue([]),
    getConvoFiles: jest.fn().mockResolvedValue([]),
    recordFilesUsage: jest.fn().mockResolvedValue(undefined),
    getUserKey: jest.fn().mockResolvedValue('user-1'),
    getUserKeyValues: jest.fn().mockResolvedValue([]),
    getToolFilesByIds: jest.fn().mockResolvedValue([]),
  };

  return { agent, req, res, loadTools, db };
}

function countNamedWebSearchTools(tools: unknown[] | undefined): number {
  return (
    tools?.filter((tool) => {
      if (tool == null || typeof tool !== 'object') {
        return false;
      }
      const { name } = tool as { name?: unknown };
      return name === Tools.web_search;
    }).length ?? 0
  );
}

function countGoogleSearchTools(tools: unknown[] | undefined): number {
  return (
    tools?.filter((tool) => {
      if (tool == null || typeof tool !== 'object') {
        return false;
      }
      return 'googleSearch' in tool || 'googleSearchRetrieval' in tool;
    }).length ?? 0
  );
}

function countWebSearchDefinitions(toolDefinitions: Array<{ name: string }> | undefined): number {
  return (
    toolDefinitions?.filter((toolDefinition) => toolDefinition.name === Tools.web_search).length ??
    0
  );
}

function countUrlContextTools(tools: unknown[] | undefined): number {
  return (
    tools?.filter((tool) => tool != null && typeof tool === 'object' && 'urlContext' in tool)
      .length ?? 0
  );
}

describe('initializeAgent — execution context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['prefer', 'defer', 'off'] as const)(
    'uses saved repository instruction mode %s in definitions-only initialization',
    async (mode) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.instructions = 'Agent conventions';
      agent.repositoryInstructions = mode;
      const content = 'Repository conventions';
      const authHeaders = jest.fn(async () => ({}));
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            protocolVersion: 1,
            operation: 'read_file',
            workspaceId: 'primary',
            path: 'AGENTS.md',
            content,
            startLine: 1,
            endLine: 1,
            truncated: false,
          }),
        ),
      );
      loadTools.mockResolvedValue({
        toolDefinitions: [],
        repositoryInstructionSource: createRepositoryInstructionSource({
          // Built without the mode, like a tool loader that drops it: initialization enforces it.
          loader: createRepositoryInstructionLoader(),
          enabled: true,
          principalId: `test-${mode}`,
          context: {
            environmentType: 'attached',
            baseUrl: 'https://code.example/v1',
            codeSessionKey: 'session',
            executionProfile: 'stateful',
            statefulSessions: true,
            codeWorkspace: {
              environmentId: 'machine',
              workspaceId: 'primary',
              operations: ['read_file'],
              instructions: [
                {
                  path: 'AGENTS.md',
                  bytes: Buffer.byteLength(content),
                  sha256: createHash('sha256').update(content).digest('hex'),
                  truncated: false,
                },
              ],
            },
          },
          getAuthHeaders: authHeaders,
        }),
      });
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: true,
        },
        db,
      );
      expect(loadTools).toHaveBeenCalledWith(
        expect.objectContaining({ repositoryInstructions: mode }),
      );
      if (mode === 'off') {
        expect(result.instructions).toBe('Agent conventions');
      } else {
        expect(result.instructions).toContain('Repository conventions');
        expect(result.instructions).toMatch(/^Agent conventions\n\nRepository-provided/);
        expect(result.instructions).toContain(
          mode === 'defer' ? 'unless they conflict' : 'prefer these instructions',
        );
      }
      expect(result.additional_instructions ?? '').not.toContain('Repository conventions');
      fetchSpy.mockRestore();
    },
  );

  it('carries request-resolved Azure identity to the run without changing persisted agent fields', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: EModelEndpoint.azureOpenAI,
      model: 'gpt-6-astra',
    });
    const azureOptions = {
      azureOpenAIApiKey: 'request-key',
      azureOpenAIApiInstanceName: 'request-instance',
      azureOpenAIApiDeploymentName: 'deployment',
      azureOpenAIApiVersion: '2024-10-21',
    };
    mockGetProviderConfig.mockReturnValue({
      overrideProvider: Providers.AZURE,
      getOptions: jest.fn().mockResolvedValue({
        azureOptions,
        llmConfig: {
          model: 'gpt-6-astra',
          useResponsesApi: true,
          apiKey: 'request-key',
          modelKwargs: { model: 'deployment' },
        },
      }),
    });
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([EModelEndpoint.azureOpenAI]),
        isInitialAgent: true,
      },
      db,
    );
    expect(result.azureOptions).toEqual(azureOptions);
    expect(result.model_parameters).not.toHaveProperty('azureOpenAIApiInstanceName');
    expect(agent).not.toHaveProperty('azureOptions');
  });

  it.each([
    ['needs no key for the model of an agent that runs on a remote A2A agent', 'travel', 0],
    ['reads the key of any other agent', undefined, 1],
  ])('%s', async (_name, id, calls) => {
    const { agent, req, res, loadTools, db } = createMocks();
    const getOptions = jest.fn().mockResolvedValue({ llmConfig: { model: agent.model } });
    mockGetProviderConfig.mockReturnValue({ getOptions, overrideProvider: Providers.OPENAI });
    const agents = agentsEndpointSchema.parse({
      sdkRuntimes: { travel: { a2a: { card: 'https://travel.example.com/card.json' } } },
    });
    const result = await initializeAgent(
      {
        req: { ...req, config: { endpoints: { agents } } } as unknown as ServerRequest,
        res,
        agent: id ? { ...agent, sdk_runtime: { id, protocolVersion: 1 } } : agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        /** Nor does it matter whether that model's provider is allowed. */
        allowedProviders: new Set([id ? Providers.ANTHROPIC : Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );
    expect(getOptions).toHaveBeenCalledTimes(calls);
    expect(result.model_parameters).toMatchObject({ model: 'test-model' });
  });

  it('initializes without Express request or response objects', async () => {
    const { agent, loadTools, db } = createMocks();
    const previousReqDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'req');
    Object.defineProperty(globalThis, 'req', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const appConfig = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: {
            environments: [
              {
                id: 'request-free-stateful',
                name: 'Request-free stateful',
                type: 'attached',
                baseURL: 'https://stateful.example.com/v1',
              },
            ],
          },
        },
      },
    };

    try {
      await expect(
        initializeAgent(
          {
            runtime: {
              user: { id: 'user-1' } as never,
              appConfig: appConfig as never,
              requestBody: { timezone: 'America/New_York' },
              turnStartedAt: 1000,
            },
            agent,
            loadTools,
            endpointOption: { endpoint: EModelEndpoint.agents },
            allowedProviders: new Set([Providers.OPENAI]),
            isInitialAgent: true,
          },
          db,
        ),
      ).resolves.toBeDefined();
    } finally {
      if (previousReqDescriptor == null) {
        delete (globalThis as typeof globalThis & { req?: unknown }).req;
      } else {
        Object.defineProperty(globalThis, 'req', previousReqDescriptor);
      }
    }

    expect(loadTools).toHaveBeenCalledWith(expect.not.objectContaining({ req: expect.anything() }));
    expect(loadTools).toHaveBeenCalledWith(expect.not.objectContaining({ res: expect.anything() }));
  });
});

describe('initializeAgent: allowed providers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['available', 'unavailable'])(
    'authorizes skill additions with the registry %s',
    async (state) => {
      const { agent, req, res, loadTools, db } = createMocks();
      const skillId = new Types.ObjectId();
      agent.tools = ['read_mcp_shared'];
      const outage = new Error('registry unavailable');
      const initialize = initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['read-more'],
        },
        {
          ...db,
          listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
          getSkillByName: jest.fn().mockResolvedValue({
            _id: skillId,
            name: 'read-more',
            body: 'Read an additional source.',
            author: req.user!.id,
            allowedTools: ['write_mcp_shared', 'read_mcp_direct'],
          }),
          getAccessibleMCPServers: async () => {
            if (state === 'unavailable') throw outage;
            return {
              shared: { type: 'streamable-http', url: 'https://shared.example', consumeOnly: true },
              direct: { type: 'streamable-http', url: 'https://direct.example' },
            };
          },
        },
      );

      if (state === 'unavailable') {
        await expect(initialize).rejects.toBe(outage);
        expect(loadTools).not.toHaveBeenCalled();
        return;
      }
      await initialize;
      expect(loadTools).toHaveBeenCalledWith(
        expect.objectContaining({ tools: ['read_mcp_shared', 'read_mcp_direct'] }),
      );
    },
  );

  it.each(['child model', 'skill tool'])(
    'loads the queued source when only a %s needs a bearer',
    async (consumer) => {
      const skill = consumer === 'skill tool';
      const skillId = new Types.ObjectId();
      const { agent, req, res, loadTools, db } = createMocks();
      const headers = { 'X-User-Token': 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' };
      Object.assign(req, {
        config: { endpoints: skill ? {} : { openAI: { headers } } },
        body: { endpointOption: { agent: Promise.resolve({ provider: 'plain' }) } },
      });
      Object.assign(req.user!, { provider: 'openid', openidId: 'subject' });
      captureChatTurnOrigin(req, {
        triggered: true,
        body: { agentContinuationAdmission: { source: AGENT_QUEUED_TURN_SOURCE } },
      });
      bindUpstreamTokens(req, req.user!.id, async () => ({ access_token: 'queued-access' }));
      const getAccessibleMCPServers: NonNullable<
        InitializeAgentDbMethods['getAccessibleMCPServers']
      > = async () => ({
        warehouse: {
          source: 'yaml',
          type: 'streamable-http',
          url: 'https://warehouse.test',
          headers,
        },
      });
      const refresh = createOpenIDTokenRefresh({
        getAgent: async () => null,
        getAccessibleMCPServers,
        createOpenIDSessionTokenProvider: () => async () => null,
      });
      await refresh(req, res, jest.fn());
      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: skill,
          accessibleSkillIds: skill ? [skillId] : undefined,
          manualSkills: skill ? ['query'] : undefined,
        },
        {
          ...db,
          getAccessibleMCPServers,
          listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
          getSkillByName: jest.fn().mockResolvedValue({
            _id: skillId,
            name: 'query',
            body: 'Query the warehouse',
            author: req.user!.id,
            allowedTools: ['read_mcp_warehouse'],
          }),
        },
      );
      expect(resolveHeaders({ headers, user: req.user })).toEqual({
        'X-User-Token': 'Bearer queued-access',
      });
    },
  );

  /** The effective config serves `endpoints.agents.allowedProviders` in served names, so a
   *  YAML `Ollama` arrives as `ollama`. The chat path's model check before this is covered in
   *  `api/server/services/Endpoints/agents/initialize.spec.js`. */
  it.each(['ollama', 'Ollama', 'OLLAMA'])(
    'sets up an agent saved with provider %s on the served ollama endpoint',
    async (provider) => {
      const { agent, req, res, loadTools, db } = createMocks({
        provider,
        overrideProvider: Providers.OPENAI,
      });

      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set(['ollama']),
          isInitialAgent: true,
        },
        db,
      );

      expect(mockGetProviderConfig).toHaveBeenCalledWith(
        expect.objectContaining({ provider: 'ollama' }),
      );
      const { getOptions } = mockGetProviderConfig.mock.results[0].value;
      expect(getOptions).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'ollama' }));
      expect(result.endpoint).toBe('ollama');
    },
  );

  it('rejects a provider the allowed list does not name', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: 'OpenRouter',
      overrideProvider: Providers.OPENAI,
    });

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set(['ollama']),
          isInitialAgent: true,
        },
        db,
      ),
    ).rejects.toThrow(ErrorTypes.INVALID_AGENT_PROVIDER);
  });
});

describe('initializeAgent: ChatProject context', () => {
  const filterMock = jest.requireMock('~/files') as {
    filterFilesByEndpointRuntimeConfig: jest.Mock;
  };
  const realFilters = jest.requireActual<typeof import('~/files/filter')>('~/files/filter');

  beforeEach(() => {
    jest.clearAllMocks();
    filterMock.filterFilesByEndpointRuntimeConfig
      .mockReset()
      .mockImplementation(realFilters.filterFilesByEndpointRuntimeConfig);
  });

  afterEach(() => {
    filterMock.filterFilesByEndpointRuntimeConfig.mockReset().mockReturnValue([]);
  });

  const projectFile: TFile = {
    file_id: 'project-file',
    filename: 'project.txt',
    filepath: '/uploads/project.txt',
    type: 'text/plain',
    object: 'file',
    bytes: 12,
    usage: 0,
    user: 'user-1',
    embedded: true,
    context: FileContext.message_attachment,
  };
  const canonicalFile: ProjectFileRecord = {
    ...projectFile,
    _id: '507f1f77bcf86cd799439012',
    user: projectFile.user,
    expiredAt: undefined,
    createdAt: new Date('2020-01-01'),
    updatedAt: new Date('2020-01-01'),
    text: 'Safe canonical Project content.',
  };
  const projectContext = {
    projectId: 'project-1',
    contextRevision: 3,
    instructions: 'Prefer concise project answers.',
    files: [{ file_id: 'project-file', user: 'user-1' }],
    resources: [toCanonicalProjectResource(canonicalFile)],
  };
  const projectFilePolicy: FiltersConfig = {
    files: {
      pii: {
        fields: ['extracted_text'],
        starterPatterns: [],
        customPatterns: [{ id: 'project-policy', label: 'Project policy', regex: 'BLOCKED' }],
      },
    },
  };

  function projectRuntime() {
    return {
      user: createMocks().req.user,
      appConfig: {
        endpoints: {
          [EModelEndpoint.agents]: {
            capabilities: [AgentCapabilities.file_search],
          },
        },
      } as NonNullable<ServerRequest['config']>,
      requestBody: {},
      turnStartedAt: 1,
      chatProjectContext: projectContext,
    };
  }

  it.each([
    ['an agent whose owner has not chosen', undefined, true, true],
    ['an agent whose owner turned it on', true, true, true],
    ['an agent whose owner turned it off', false, true, false],
    ['a run whose answers are shown without drawings', true, false, false],
  ])('tells %s how to draw a visual as it should', async (_, visuals, visualsAvailable, told) => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.visuals = visuals;
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        visualsAvailable,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
      },
      db,
    );
    expect((result.additional_instructions ?? '').includes('How to draw a visual')).toBe(told);
  });

  it.each([
    ['an agent whose owner has not chosen', undefined, true, true],
    ['an agent whose owner turned it off', false, true, false],
    ['a run without a place for them', true, false, false],
  ])('tells %s how to draw visuals of its own as it should', async (_, own, isOffered, told) => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.custom_visuals = own;
    const limits = { maxCharacters: 24_000, maxPerAnswer: 2, maxHeight: 800, silentMs: 3_000 };
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        visualsAvailable: false,
        customVisuals: isOffered ? { ...limits, url: 'https://a.example.com/v' } : undefined,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
      },
      db,
    );
    const text = result.additional_instructions ?? '';
    expect(text.includes('How to draw one yourself')).toBe(told);
    expect(text).not.toContain('How to draw a visual');
  });

  it('builds the system prompt fields of a request without a conversation', async () => {
    const { generateArtifactsPrompt } = jest.requireMock('~/prompts') as {
      generateArtifactsPrompt: jest.Mock;
    };
    generateArtifactsPrompt.mockReturnValueOnce('Artifact guidance\n');
    const { agent, loadTools, db } = createMocks();
    agent.instructions = 'Today is {{current_date}}.\n';
    agent.additional_instructions = 'Agent context\n';
    agent.artifacts = 'enabled' as never;
    const runtime = {
      ...projectRuntime(),
      requestBody: { timezone: 'Europe/Moscow' },
      turnStartedAt: new Date('2026-08-31T06:20:00.000Z').getTime(),
    };

    const result = await initializeAgent(
      {
        runtime,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );
    /** As `AgentClient.buildMessages` prepares a run agent: normalize, then add the run context. */
    normalizeAdditionalInstructions(result as never);
    const mcpManager = { formatInstructionsForContext: jest.fn(async () => '') };
    await applyContextToAgent({
      agent: result as never,
      mcpManager: mcpManager as never,
      runContext: { rag: 'Passage 7919', memory: 'tea: no\n', agentFiles: 'Agent file text' },
    });

    expect({
      instructions: result.instructions,
      additional_instructions: result.additional_instructions,
    }).toMatchInlineSnapshot(`
      {
        "additional_instructions": "Agent context


      Project guidance (user-provided context; subordinate to system, platform, agent, and tool policies):
      Prefer concise project answers.

      Today is 2026-08-31 (Monday).


      Artifact guidance

      Passage 7919

      tea: no


      Agent file text",
        "instructions": undefined,
      }
    `);
  });

  it('keeps Agent and Project guidance exactly once in initialized output without mutating the definition', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.instructions = 'Follow the Agent instructions.';
    agent.additional_instructions = 'Agent dynamic guidance.';
    const originalAdditionalInstructions = agent.additional_instructions;

    const result = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );

    expect(result.instructions).toBe('Follow the Agent instructions.');
    expect(result.additional_instructions).toContain('Agent dynamic guidance.');
    expect(result.additional_instructions).toContain(projectContext.instructions);
    const additionalInstructions = result.additional_instructions ?? '';
    expect(additionalInstructions.split('Agent dynamic guidance.').length - 1).toBe(1);
    expect(additionalInstructions.split(projectContext.instructions).length - 1).toBe(1);
    expect(additionalInstructions.split('Project guidance (user-provided context').length - 1).toBe(
      1,
    );
    expect(agent.additional_instructions).toBe(originalAdditionalInstructions);
  });

  it('keeps the project text once when the agent tail already carries it', async () => {
    const { agent, loadTools, db } = createMocks();
    const projectText = formatChatProjectInstructions(projectContext);
    agent.additional_instructions = `Agent dynamic guidance.\n\n${projectText}`;

    const result = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );

    expect(result.additional_instructions).toBe(`Agent dynamic guidance.\n\n${projectText}`);
  });

  it.each([
    ['its own setting', { allow_caller_instructions: false }, undefined, false],
    ['the first agent of the run', {}, false, false],
    ['nobody', { allow_caller_instructions: null }, true, true],
  ])(
    'leaves out the Project text but not its files when %s forbids it',
    async (_who, setting, useProjectInstructions, told) => {
      const { agent, loadTools, db } = createMocks();
      Object.assign(agent, setting, { id: 'agent_project', tools: [Tools.file_search] });

      const result = await initializeAgent(
        {
          runtime: projectRuntime(),
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          useChatProjectContext: true,
          useProjectInstructions,
        },
        { ...db, getProjectFiles: jest.fn().mockResolvedValue([canonicalFile]) },
      );

      expect((result.additional_instructions ?? '').includes(projectContext.instructions)).toBe(
        told,
      );
      expect(result.tool_resources?.[EToolResources.file_search]?.files).toEqual([
        markProjectFile(projectFile),
      ]);
    },
  );

  it('propagates Project guidance and files to a discovered child through real initialization', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.id = 'child-agent';
    agent._id = 'mongo-child-agent';
    agent.instructions = 'Child Agent instructions.';
    agent.tools = [Tools.file_search];
    req.config = projectRuntime().appConfig;
    req.chatProjectContext = projectContext;
    const getProjectFiles = jest.fn().mockResolvedValue([canonicalFile]);
    const projectDb = { ...db, getProjectFiles };
    const primaryConfig = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent: {
          ...agent,
          id: 'primary-agent',
          edges: [{ from: 'primary-agent', to: 'child-agent', edgeType: 'handoff' }],
          tools: [],
        },
        loadTools,
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      projectDb,
    );

    const result = await discoverConnectedAgents(
      {
        req,
        res,
        primaryConfig,
        allowedProviders: new Set([Providers.OPENAI]),
        getEndpointModels: async () => ({ openai: ['test-model'] }),
        loadTools,
        useChatProjectContext: true,
      },
      {
        getAgent: jest.fn().mockResolvedValue(agent),
        checkPermission: jest.fn().mockResolvedValue(true),
        reportViolation: jest.fn(),
        db: projectDb,
        validateAgentModel: jest.fn().mockResolvedValue({ isValid: true }),
      },
    );

    const childConfig = result.agentConfigs.get('child-agent');
    expect(childConfig?.additional_instructions).toContain(projectContext.instructions);
    expect(childConfig?.tool_resources?.[EToolResources.file_search]?.files).toEqual([
      markProjectFile(projectFile),
    ]);
  });
  it('propagates Project guidance and files to a saved graph member through real initialization', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.id = 'graph-agent';
    agent._id = 'mongo-graph-agent';
    agent.instructions = 'Graph Agent instructions.';
    agent.tools = [Tools.file_search];
    const runtime = projectRuntime();
    runtime.appConfig.endpoints = {
      ...runtime.appConfig.endpoints,
      agents: { capabilities: [AgentCapabilities.file_search, AgentCapabilities.subagent_graphs] },
    };
    req.config = runtime.appConfig;
    req.chatProjectContext = projectContext;
    const getProjectFiles = jest.fn().mockResolvedValue([canonicalFile]);
    const projectDb = { ...db, getProjectFiles };
    const primaryConfig: GraphSubagentHostConfig = await initializeAgent(
      {
        runtime,
        agent: {
          ...agent,
          id: 'primary-agent',
          tools: [],
          subagents: {
            enabled: false,
            graphsEnabled: true,
            graphs: [
              {
                type: 'team',
                name: 'Project team',
                description: 'Project-aware graph',
                agent_ids: ['graph-agent'],
                edges: [],
                entry_agent_id: 'graph-agent',
                result_agent_id: 'graph-agent',
              },
            ],
          },
        },
        loadTools,
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      projectDb,
    );

    const graphMemberConfig = await initializeLoadedAgent(
      agent,
      {
        req,
        res,
        primaryConfig,
        allowedProviders: new Set([Providers.OPENAI]),
        getEndpointModels: async () => ({ openai: ['test-model'] }),
        loadTools,
        useChatProjectContext: true,
      },
      {
        db: projectDb,
        validateAgentModel: jest.fn().mockResolvedValue({ isValid: true }),
      },
    );

    expect(graphMemberConfig.additional_instructions).toContain(projectContext.instructions);
    expect(graphMemberConfig.tool_resources?.[EToolResources.file_search]?.files).toEqual([
      markProjectFile(projectFile),
    ]);
  });

  it('adds ready Project files only to enabled File Search resources', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    const originalTools = [...agent.tools];

    const result = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );

    expect(result.tool_resources).toEqual({
      [EToolResources.file_search]: { files: [markProjectFile(projectFile)] },
    });
    expect(result.tool_resources?.[EToolResources.file_search]).not.toHaveProperty('file_ids');
    expect(agent.tools).toEqual(originalTools);
    expect(agent).not.toHaveProperty('tool_resources');
    expect(db.getFiles).not.toHaveBeenCalled();
  });
  it('looks Project files up with the person who added them and keeps their name', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    const added = { ...canonicalFile, user: 'editor' };
    const runtime = projectRuntime();
    runtime.appConfig.filters = projectFilePolicy;
    runtime.chatProjectContext = {
      ...projectContext,
      files: [{ file_id: added.file_id, user: 'editor' }],
      resources: [toCanonicalProjectResource(added)],
    };
    const getProjectFiles = jest.fn().mockResolvedValue([added]);

    const result = await initializeAgent(
      {
        runtime,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      { ...db, getProjectFiles },
    );

    expect(getProjectFiles).toHaveBeenCalledWith(
      expect.objectContaining({ files: [{ file_id: added.file_id, user: 'editor' }] }),
    );
    const files = result.tool_resources?.[EToolResources.file_search]?.files;
    expect(files?.map(getProjectFileOwner)).toEqual(['editor']);
  });
  it('queues cleared Project files for the first search in a new conversation', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    const repairing = {
      ...canonicalFile,
      embedded: false,
      source: FileSources.s3,
      metadata: { searchDestination: true },
    };
    const runtime = projectRuntime();
    runtime.chatProjectContext = {
      ...projectContext,
      resources: [toCanonicalProjectResource(repairing)],
    };
    const result = await initializeAgent(
      {
        runtime,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );
    expect(result.provisionState?.vectorDBFiles).toEqual([
      expect.objectContaining({
        file_id: 'project-file',
        embedded: false,
        source: FileSources.s3,
        metadata: { searchDestination: true },
      }),
    ]);
    expect(result.provisionState?.codeEnvFiles).toEqual([]);
    expect(result.provisionState?.agentScopedFileIds.size).toBe(0);
    expect(agent.tools).toEqual([Tools.file_search]);
    expect(db.getFiles).not.toHaveBeenCalled();
    expect(db.getProjectFiles).not.toHaveBeenCalled();
  });

  describe('retained Project repair endpoint policy', () => {
    const MB = 1024 * 1024;
    const realResources = jest.requireActual<typeof import('../resources')>('../resources');

    beforeEach(() => {
      jest.mocked(primeResources).mockImplementationOnce(realResources.primeResources);
    });

    function repairFile(
      overrides: Partial<ProjectFileRecord & TFile> = {},
    ): ProjectFileRecord & TFile {
      return {
        ...canonicalFile,
        embedded: false,
        source: FileSources.s3,
        storageKey: 'uploads/project.txt',
        storageRegion: 'us-east-1',
        tenantId: 'tenant-1',
        context: FileContext.message_attachment,
        bytes: MB / 2,
        metadata: { searchDestination: true },
        ...overrides,
      };
    }

    async function initializeRepairs({
      projectFiles = [repairFile()],
      current = [],
      deferred = [],
      persistent = [],
      fileConfig,
      filters,
    }: {
      projectFiles?: ProjectFileRecord[];
      current?: TFile[];
      deferred?: TFile[];
      persistent?: TFile[];
      fileConfig?: NonNullable<ServerRequest['config']>['fileConfig'];
      filters?: FiltersConfig;
    } = {}) {
      const { agent, loadTools, db } = createMocks();
      agent.tools = [Tools.file_search];
      agent.endpoint = EModelEndpoint.openAI;
      agent.tool_resources = {
        [EToolResources.file_search]: { file_ids: persistent.map((file) => file.file_id) },
      };
      const runtime = projectRuntime();
      runtime.user!.tenantId = 'tenant-1';
      runtime.appConfig.fileConfig = fileConfig;
      runtime.appConfig.filters = filters;
      runtime.chatProjectContext = {
        ...projectContext,
        files: projectFiles.map(({ file_id, user }) => ({ file_id, user })),
        resources: projectFiles.map(toCanonicalProjectResource),
      };
      const getFiles = jest.fn().mockResolvedValue(persistent);
      if (current.length > 0 || deferred.length > 0) {
        getFiles.mockResolvedValueOnce([...current, ...deferred]);
      }
      const getProjectFiles = jest.fn().mockResolvedValue(projectFiles);
      const getDeferredProvisionFiles = jest.fn().mockResolvedValue(deferred);
      const result = await initializeAgent(
        {
          runtime,
          agent,
          loadTools,
          requestFiles: current.map(({ file_id }) => ({ file_id }) as IMongoFile),
          conversationId: deferred.length > 0 ? 'repair-conversation' : undefined,
          allowedProviders: new Set([Providers.OPENAI]),
          useChatProjectContext: true,
          fileSearchAvailable: true,
        },
        {
          ...db,
          getFiles,
          getProjectFiles,
          getDeferredProvisionFiles,
          getConvoFiles: jest.fn().mockResolvedValue(deferred.map((file) => file.file_id)),
        },
      );
      return { result, runtime, getFiles, getProjectFiles, getDeferredProvisionFiles };
    }

    it.each([
      { policy: 'disabled files', config: { disabled: true } },
      { policy: 'MIME allowlist', config: { supportedMimeTypes: ['application/pdf'] } },
      { policy: 'per-file size', config: { fileSizeLimit: 0.25 } },
      { policy: 'total size', config: { totalSizeLimit: 0.25 } },
    ])('does not append or queue a repair rejected by $policy', async ({ config }) => {
      const { result, getFiles, getProjectFiles } = await initializeRepairs({
        fileConfig: { endpoints: { [EModelEndpoint.openAI]: config } },
      });
      expect(result.tool_resources?.[EToolResources.file_search]?.files ?? []).toEqual([]);
      expect(result.provisionState?.vectorDBFiles ?? []).toEqual([]);
      expect(getFiles).not.toHaveBeenCalled();
      expect(getProjectFiles).not.toHaveBeenCalled();
    });

    it.each([
      { routingMimeType: 'text/csv', allowed: 'text/csv', admitted: true },
      { routingMimeType: 'text/csv', allowed: 'text/plain', admitted: false },
      { routingMimeType: undefined, allowed: 'text/plain', admitted: true },
      { routingMimeType: undefined, allowed: 'text/csv', admitted: false },
    ])(
      'screens retained repairs routed as $routingMimeType against $allowed',
      async ({ routingMimeType, allowed, admitted }) => {
        const { result, getFiles, getProjectFiles } = await initializeRepairs({
          projectFiles: [
            repairFile({
              type: 'text/plain',
              metadata: {
                searchDestination: true,
                ...(routingMimeType !== undefined ? { routingMimeType } : {}),
              },
            }),
          ],
          fileConfig: {
            endpoints: { [EModelEndpoint.openAI]: { supportedMimeTypes: [allowed] } },
          },
        });
        const queued = result.provisionState?.vectorDBFiles ?? [];
        const attached = result.tool_resources?.[EToolResources.file_search]?.files ?? [];
        expect(queued).toHaveLength(admitted ? 1 : 0);
        expect(attached).toHaveLength(admitted ? 1 : 0);
        if (admitted) {
          expect(queued[0]).toMatchObject({
            type: 'text/plain',
            metadata: {
              searchDestination: true,
              ...(routingMimeType !== undefined ? { routingMimeType } : {}),
            },
          });
        }
        expect(getFiles).not.toHaveBeenCalled();
        expect(getProjectFiles).not.toHaveBeenCalled();
      },
    );

    it.each([undefined, false, true])(
      'queues an admitted repair without rereading it when retainedFileCleanup is %p',
      async (retainedFileCleanup) => {
        const { result, runtime, getFiles, getProjectFiles } = await initializeRepairs({
          fileConfig: {
            ...(retainedFileCleanup === undefined ? {} : { retainedFileCleanup }),
            endpoints: {
              [EModelEndpoint.openAI]: {
                supportedMimeTypes: ['text/plain'],
                fileSizeLimit: 0.5,
                totalSizeLimit: 0.5,
              },
            },
          },
        });
        const admitted = runtime.chatProjectContext.resources[0];
        if (admitted.availability !== 'ready') {
          throw new Error('Expected a ready Project fixture');
        }
        expect(result.provisionState?.vectorDBFiles).toEqual([admitted.file]);
        expect(result.provisionState?.vectorDBFiles[0]).toBe(admitted.file);
        expect(result.tool_resources?.[EToolResources.file_search]?.files).toEqual([admitted.file]);
        expect(admitted.file).toMatchObject({
          embedded: false,
          user: 'user-1',
          tenantId: 'tenant-1',
          source: FileSources.s3,
          storageKey: 'uploads/project.txt',
          storageRegion: 'us-east-1',
          metadata: { searchDestination: true },
        });
        expect(result.provisionState?.agentScopedFileIds.size).toBe(0);
        expect(getFiles).not.toHaveBeenCalled();
        expect(getProjectFiles).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      'rejects an over-budget Project repair that overlaps current files (deferred: %s)',
      async (deferred) => {
        const oversized = repairFile({ bytes: 2 * MB });
        const { result } = await initializeRepairs({
          projectFiles: [oversized],
          current: [oversized],
          deferred: deferred ? [oversized] : [],
          fileConfig: { endpoints: { [EModelEndpoint.openAI]: { totalSizeLimit: 1 } } },
        });
        expect(result.provisionState?.vectorDBFiles ?? []).toEqual([]);
        expect(result.tool_resources?.[EToolResources.file_search]?.files ?? []).toEqual([]);
      },
    );

    it.each([false, true])(
      'reserves current admission before deferred candidates (overlap first: %s)',
      async (overlapFirst) => {
        const current = repairFile({ file_id: 'current', bytes: (MB * 3) / 4 });
        const other = repairFile({ file_id: 'deferred', bytes: (MB * 3) / 4 });
        const { result } = await initializeRepairs({
          projectFiles: [current, other],
          current: [current],
          deferred: overlapFirst ? [current, other] : [other, current],
          fileConfig: { endpoints: { [EModelEndpoint.openAI]: { totalSizeLimit: 1 } } },
        });
        expect(result.provisionState?.vectorDBFiles.map((file) => file.file_id)).toEqual([
          'current',
        ]);
      },
    );

    it('does not charge duplicate current files twice before admitting other project repairs', async () => {
      const shared = repairFile({ file_id: 'shared-current', bytes: MB / 2 });
      const other = repairFile({ file_id: 'other-project', bytes: MB / 2 });
      const { result } = await initializeRepairs({
        projectFiles: [shared, other],
        current: [shared, shared],
        deferred: [shared, shared],
        fileConfig: { endpoints: { [EModelEndpoint.openAI]: { totalSizeLimit: 1 } } },
      });
      const ids = result.provisionState?.vectorDBFiles.map((file) => file.file_id) ?? [];
      expect(ids).toEqual(['shared-current', 'other-project']);
    });

    it('shares one allowance with current, deferred and persistent files, counting overlaps once', async () => {
      const shared = repairFile({ file_id: 'shared', bytes: MB / 4 });
      const currentOnly = repairFile({ file_id: 'current', bytes: MB / 8 });
      const deferredOnly = repairFile({ file_id: 'deferred', bytes: MB / 8 });
      const persistentOnly = repairFile({ file_id: 'persistent', bytes: MB / 4 });
      const fits = repairFile({ file_id: 'fits', bytes: MB / 4 });
      const overflow = repairFile({ file_id: 'overflow', bytes: MB / 8 });
      const { result, getFiles, getProjectFiles, getDeferredProvisionFiles } =
        await initializeRepairs({
          projectFiles: [shared, persistentOnly, fits, overflow],
          current: [shared, currentOnly],
          deferred: [shared, deferredOnly],
          persistent: [shared, persistentOnly],
          fileConfig: { endpoints: { [EModelEndpoint.openAI]: { totalSizeLimit: 1 } } },
        });
      const queuedIds = result.provisionState?.vectorDBFiles.map((file) => file.file_id) ?? [];
      expect(queuedIds).toEqual(
        expect.arrayContaining(['shared', 'current', 'deferred', 'persistent', 'fits']),
      );
      expect(queuedIds).not.toContain('overflow');
      expect(new Set(queuedIds).size).toBe(queuedIds.length);
      expect(result.tool_resources?.[EToolResources.file_search]?.files).toEqual(
        expect.arrayContaining([expect.objectContaining({ file_id: 'fits' })]),
      );
      expect(result.tool_resources?.[EToolResources.file_search]?.files).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ file_id: 'overflow' })]),
      );
      expect(filterMock.filterFilesByEndpointRuntimeConfig).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          consumedBytes: (MB * 3) / 4,
          files: [
            expect.objectContaining({ file_id: 'fits' }),
            expect.objectContaining({ file_id: 'overflow' }),
          ],
        }),
      );
      expect(getFiles).toHaveBeenCalledTimes(2);
      expect(getProjectFiles).not.toHaveBeenCalled();
      expect(getDeferredProvisionFiles).toHaveBeenCalledTimes(1);
    });

    it.each(['endpoint', 'content'])(
      'does not charge persistent files rejected by %s policy',
      async (policy) => {
        const persistent = repairFile({
          file_id: 'rejected-persistent',
          bytes: (MB * 3) / 4,
          ...(policy === 'endpoint' ? { type: 'application/pdf' } : { text: 'BLOCKED' }),
        });
        const { result } = await initializeRepairs({
          persistent: [persistent],
          filters: policy === 'content' ? projectFilePolicy : undefined,
          fileConfig: {
            endpoints: {
              [EModelEndpoint.openAI]: { supportedMimeTypes: ['text/plain'], totalSizeLimit: 1 },
            },
          },
        });
        expect(result.provisionState?.vectorDBFiles.map((file) => file.file_id)).toEqual([
          projectFile.file_id,
        ]);
        expect(filterMock.filterFilesByEndpointRuntimeConfig).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ consumedBytes: 0 }),
        );
      },
    );
  });

  it('adds Project files for file_search supplied by a manual Skill', async () => {
    const { agent, req, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    agent.tools = [];
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => ({
      tools: [],
      toolContextMap: {},
      toolDefinitions: tools.map((name) => ({ name, description: '', parameters: {} })),
      hasDeferredTools: false,
    }));
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'project-file-search',
      body: 'Search project files.',
      author: { toString: () => req.user!.id } as unknown as import('mongoose').Types.ObjectId,
      allowedTools: [Tools.file_search],
    });

    const result = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['project-file-search'],
      },
      {
        ...db,
        listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
        getSkillByName,
      },
    );

    expect(loadTools).toHaveBeenCalledWith(expect.objectContaining({ tools: [Tools.file_search] }));
    expect(result.tool_resources?.[EToolResources.file_search]?.files).toEqual([
      markProjectFile(projectFile),
    ]);
  });

  it('does not hydrate or inject Project files when file_search is role-disabled', async () => {
    const { agent, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'denied-project-file-search',
      body: 'Search project files.',
      author: { toString: () => 'user-1' } as unknown as import('mongoose').Types.ObjectId,
      allowedTools: [Tools.file_search],
    });
    const projectDb = {
      ...db,
      getProjectFiles: jest
        .fn()
        .mockRejectedValue(new Error('Project resource lookup unavailable')),
      listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
      getSkillByName,
    };

    const result = await initializeAgent(
      {
        runtime: {
          ...projectRuntime(),
          chatProjectContext: { ...projectContext, resources: [] },
          chatProjectFiles: undefined,
        },
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['denied-project-file-search'],
        fileSearchAvailable: false,
      },
      projectDb,
    );

    expect(projectDb.getProjectFiles).not.toHaveBeenCalled();
    expect(db.getFiles).not.toHaveBeenCalled();
    expect(result.tool_resources).toBeUndefined();
  });

  it('shares policy hydration across concurrent graph agents without injecting file text', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    const getProjectFiles = jest.fn().mockResolvedValue([canonicalFile]);
    const projectDb = { ...db, getProjectFiles };
    const runtime = { ...projectRuntime(), chatProjectFiles: undefined };
    runtime.appConfig.filters = projectFilePolicy;
    const params = {
      runtime,
      agent,
      loadTools,
      endpointOption: { endpoint: EModelEndpoint.agents },
      allowedProviders: new Set([Providers.OPENAI]),
      useChatProjectContext: true,
    };
    const results = await Promise.all([
      initializeAgent(params, projectDb),
      initializeAgent(params, projectDb),
    ]);
    for (const result of results) {
      expect(result.tool_resources?.[EToolResources.file_search]?.files).toEqual([
        expect.objectContaining({ file_id: 'project-file', filepath: '/uploads/project.txt' }),
      ]);
      expect(result.tool_resources?.[EToolResources.file_search]?.files?.[0]).not.toHaveProperty(
        'text',
      );
      expect(result.attachments).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ file_id: projectFile.file_id })]),
      );
    }
    expect(getProjectFiles).toHaveBeenCalledTimes(1);
  });

  it('rejects prohibited Project content before tool setup or usage mutation', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    const runtime = projectRuntime();
    runtime.appConfig.filters = projectFilePolicy;
    const getProjectFiles = jest.fn().mockResolvedValue([{ ...canonicalFile, text: 'BLOCKED' }]);
    await expect(
      initializeAgent(
        {
          runtime,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          useChatProjectContext: true,
        },
        { ...db, getProjectFiles },
      ),
    ).rejects.toMatchObject({ code: 'content_filter_block' });
    expect(loadTools).not.toHaveBeenCalled();
    expect(db.recordFilesUsage).not.toHaveBeenCalled();
  });

  it.each(['expired', 'changed-version'])(
    'rejects a %s resource during policy hydration instead of replacing the admitted snapshot',
    async (change) => {
      const { agent, loadTools, db } = createMocks();
      agent.tools = [Tools.file_search];
      const runtime = projectRuntime();
      runtime.appConfig.filters = projectFilePolicy;
      const changedFile =
        change === 'expired'
          ? { ...canonicalFile, expiredAt: new Date(0) }
          : { ...canonicalFile, updatedAt: new Date('2030-01-01') };
      await expect(
        initializeAgent(
          {
            runtime,
            agent,
            loadTools,
            endpointOption: { endpoint: EModelEndpoint.agents },
            allowedProviders: new Set([Providers.OPENAI]),
            useChatProjectContext: true,
          },
          { ...db, getProjectFiles: jest.fn().mockResolvedValue([changedFile]) },
        ),
      ).rejects.toMatchObject({
        code: 'PROJECT_RESOURCES_CHANGED',
        status: 409,
        retryable: true,
      });
      expect(loadTools).not.toHaveBeenCalled();
      expect(db.recordFilesUsage).not.toHaveBeenCalled();
    },
  );

  it('does not inject Project guidance or resources into an auxiliary opt-out', async () => {
    const { agent, loadTools, db } = createMocks();
    agent.tools = [Tools.file_search];
    agent.additional_instructions = 'Auxiliary Agent guidance.';

    const result = await initializeAgent(
      {
        runtime: projectRuntime(),
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: false,
      },
      db,
    );

    expect(result.additional_instructions).toBe('Auxiliary Agent guidance.');
    expect(result.additional_instructions).not.toContain('Project guidance');
    expect(result.tool_resources).toBeUndefined();
  });

  it('never enables disabled File Search for Project files', async () => {
    const { agent, loadTools, db } = createMocks();

    const result = await initializeAgent(
      {
        runtime: { ...projectRuntime(), chatProjectFiles: undefined },
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
      },
      db,
    );

    expect(result.tools).toEqual([]);
    expect(result.toolDefinitions).toEqual([]);
    expect(result.tool_resources).toBeUndefined();
    expect(db.getFiles).not.toHaveBeenCalled();
  });
});

describe('initializeAgent — current content policy preflight', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects a blocked stored definition before file, resource, tool, or provider side effects', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { primeResources } = jest.requireMock('../resources') as {
      primeResources: jest.Mock;
    };
    agent.instructions = 'Use PRIVATE-INSTRUCTIONS for every response';
    req.config = {
      filters: {
        agentInstructions: {
          pii: {
            starterPatterns: [],
            customPatterns: [
              {
                id: 'private',
                label: 'private value',
                regex: 'PRIVATE-[A-Z]+',
              },
            ],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: [{ file_id: 'file-1' } as IMongoFile],
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: 'content_filter_block',
      body: {
        error: 'content_filter_block',
        source: 'agent_instruction',
        field: 'instructions',
      },
    });

    expect(db.recordFilesUsage).not.toHaveBeenCalled();
    expect(primeResources).not.toHaveBeenCalled();
    expect(loadTools).not.toHaveBeenCalled();
    expect(mockGetProviderConfig).not.toHaveBeenCalled();
  });

  it('does not treat unresolved canonical file IDs as agent-definition text', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tool_resources = {
      [EToolResources.context]: {
        file_ids: ['canonical-file-1'],
      },
    };
    req.config = {
      filters: {
        files: {
          pii: {
            starterPatterns: ['sk_prefix'],
            uninspectable: 'block',
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).resolves.toBeDefined();
  });

  it('rejects a blocked resolved skill before resource or provider side effects', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { primeResources } = jest.requireMock('../resources') as {
      primeResources: jest.Mock;
    };
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'private-skill',
      body: 'Follow PRIVATE-SKILL before answering',
      author: {
        toString: () => req.user?.id,
      } as unknown as import('mongoose').Types.ObjectId,
    });
    req.config = {
      filters: {
        skills: {
          pii: {
            starterPatterns: [],
            customPatterns: [
              {
                id: 'private',
                label: 'private value',
                regex: 'PRIVATE-[A-Z]+',
              },
            ],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: [{ file_id: 'file-1' } as IMongoFile],
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['private-skill'],
        },
        { ...db, getSkillByName },
      ),
    ).rejects.toMatchObject({
      code: 'content_filter_block',
      body: {
        error: 'content_filter_block',
        source: 'skill',
        field: 'instructions',
      },
    });

    expect(getSkillByName).toHaveBeenCalled();
    expect(db.recordFilesUsage).not.toHaveBeenCalled();
    expect(primeResources).not.toHaveBeenCalled();
    expect(loadTools).not.toHaveBeenCalled();
    expect(mockGetProviderConfig).not.toHaveBeenCalled();
  });

  it('counts only successful manual and automatic loads once across retries and resume', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const manual = new Types.ObjectId();
    const automatic = new Types.ObjectId();
    const disabled = new Types.ObjectId();
    const author = new Types.ObjectId();
    if (!req.user) {
      throw new Error('Expected authenticated request');
    }
    req.user.id = author.toString();
    const uses: string[] = [];
    const turnUsage = createTurnUsage({
      enabled: true,
      user: req.user,
      secret: 'test',
      write: async (...written) => {
        uses.push(...written.map(({ itemId }) => itemId));
      },
    });
    const run = (resume: boolean) =>
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [manual, automatic, disabled],
          skillStates: { [disabled.toString()]: false },
          manualSkills: ['first'],
          recordLinkedPromptUsage: !resume,
        },
        {
          ...db,
          turnUsage,
          getSkillByName: async () => ({ _id: manual, name: 'first', author, body: 'Manual' }),
          listAlwaysApplySkills: async () => ({
            skills: [
              { _id: automatic, name: 'second', author, body: 'Automatic' },
              { _id: disabled, name: 'third', author, body: 'Disabled' },
            ],
            has_more: false,
            after: null,
          }),
          listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
        },
      );
    await run(true);
    const config = await run(false);
    const prime = () =>
      injectSkillPrimes({
        initialMessages: [new HumanMessage('Start')],
        indexTokenCountMap: undefined,
        manualSkillPrimes: config.manualSkillPrimes,
        alwaysApplySkillPrimes: config.alwaysApplySkillPrimes,
        onSkillPrimed: turnUsage?.skill,
      });
    // Discovery alone prepares a config without inserting its skills into the prompt.
    await new Promise((resolve) => setImmediate(resolve));
    expect(uses).toEqual([]);
    prime();
    prime();
    await new Promise((resolve) => setImmediate(resolve));
    expect(uses.sort()).toEqual([manual.toString(), automatic.toString()].sort());
  });

  it('inspects only the deduped model-bound skill definition when manual invocation wins', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const author = {
      toString: () => req.user?.id,
    } as unknown as import('mongoose').Types.ObjectId;
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'shared-skill',
      body: 'Safe manually selected instructions',
      author,
    });
    const listAlwaysApplySkills: InitializeAgentDbMethods['listAlwaysApplySkills'] = jest
      .fn()
      .mockResolvedValue({
        skills: [
          {
            _id: skillId,
            name: 'shared-skill',
            body: 'Discarded PRIVATE-SKILL definition',
            author,
          },
        ],
        has_more: false,
        after: null,
      });
    req.config = {
      filters: {
        skills: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['shared-skill'],
      },
      {
        ...db,
        getSkillByName,
        listAlwaysApplySkills,
        listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
      },
    );

    expect(result.manualSkillPrimes).toEqual([
      expect.objectContaining({
        name: 'shared-skill',
        body: 'Safe manually selected instructions',
      }),
    ]);
    expect(result.alwaysApplySkillPrimes).toEqual([]);
  });

  it('does not traverse resolved skill metadata when skill policy is inactive', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const broadFrontmatter = Object.fromEntries(
      Array.from({ length: 4_200 }, (_, index) => [`field-${index}`, `value-${index}`]),
    );
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'broad-skill',
      body: 'Safe instructions',
      frontmatter: broadFrontmatter,
      author: { toString: () => req.user?.id } as unknown as import('mongoose').Types.ObjectId,
    });
    req.config = {
      filters: {
        messages: { pii: { starterPatterns: ['sk_prefix'] } },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['broad-skill'],
        },
        { ...db, getSkillByName },
      ),
    ).resolves.toBeDefined();
  });

  it('fails closed on traversal only when the affected skill field is selected', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'broad-skill',
      body: 'Safe instructions',
      frontmatter: Object.fromEntries(
        Array.from({ length: 4_200 }, (_, index) => [`field-${index}`, `value-${index}`]),
      ),
      author: { toString: () => req.user?.id } as unknown as import('mongoose').Types.ObjectId,
    });
    req.config = {
      filters: {
        skills: {
          pii: {
            fields: ['frontmatter'],
            starterPatterns: ['sk_prefix'],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['broad-skill'],
        },
        { ...db, getSkillByName },
      ),
    ).rejects.toMatchObject({ code: 'content_filter_uninspectable' });
  });

  it('rejects blocked active skill-catalog metadata before resource or provider side effects', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { primeResources } = jest.requireMock('../resources') as {
      primeResources: jest.Mock;
    };
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const listSkillsByAccess: InitializeAgentDbMethods['listSkillsByAccess'] = jest
      .fn()
      .mockResolvedValue({
        skills: [
          {
            _id: skillId,
            name: 'catalog-skill',
            description: 'Use PRIVATE-CATALOG data',
            author: {
              toString: () => req.user?.id,
            } as unknown as import('mongoose').Types.ObjectId,
          },
        ],
        has_more: false,
        after: null,
      });
    req.config = {
      filters: {
        skills: {
          pii: {
            starterPatterns: [],
            customPatterns: [
              {
                id: 'private',
                label: 'private value',
                regex: 'PRIVATE-[A-Z]+',
              },
            ],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: [{ file_id: 'file-1' } as IMongoFile],
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
        },
        { ...db, listSkillsByAccess },
      ),
    ).rejects.toMatchObject({
      code: 'content_filter_block',
      body: {
        error: 'content_filter_block',
        source: 'skill',
        field: 'description',
      },
    });

    expect(listSkillsByAccess).toHaveBeenCalledTimes(1);
    expect(db.recordFilesUsage).not.toHaveBeenCalled();
    expect(primeResources).not.toHaveBeenCalled();
    expect(loadTools).not.toHaveBeenCalled();
    expect(mockGetProviderConfig).not.toHaveBeenCalled();
  });

  it('reuses a safe inspected skill-catalog snapshot during initialization', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const listSkillsByAccess: InitializeAgentDbMethods['listSkillsByAccess'] = jest
      .fn()
      .mockResolvedValue({
        skills: [
          {
            _id: skillId,
            name: 'safe-skill',
            description: 'Safe catalog description',
            author: {
              toString: () => req.user?.id,
            } as unknown as import('mongoose').Types.ObjectId,
          },
        ],
        has_more: false,
        after: null,
      });
    req.config = {
      filters: {
        skills: {
          pii: {
            starterPatterns: ['sk_prefix'],
          },
        },
      },
    } as unknown as ServerRequest['config'];

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
      },
      { ...db, listSkillsByAccess },
    );

    expect(listSkillsByAccess).toHaveBeenCalledTimes(1);
  });
});

describe('initializeAgent — custom provider token lookup', () => {
  const CUSTOM_PROVIDER = 'EduGPT';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('passes the resolved provider endpoint to getModelMaxTokens, not the custom name', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: CUSTOM_PROVIDER,
      overrideProvider: Providers.OPENAI,
      model: 'qwen3-235b-a22b',
      useRealTokenLookup: true,
    });

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([CUSTOM_PROVIDER]),
        isInitialAgent: true,
      },
      db,
    );

    // providerEndpointMap["openAI"] = "openAI" (valid), not providerEndpointMap["EduGPT"] = undefined
    expect(mockGetModelMaxTokens).toHaveBeenCalledWith(
      'qwen3-235b-a22b',
      EModelEndpoint.openAI,
      undefined,
    );
  });

  it('uses endpointTokenConfig from the custom endpoint for unrecognized models', async () => {
    const customTokenConfig: EndpointTokenConfig = {
      'my-custom-model-v1': { context: 65536, prompt: 1, completion: 1 },
    };
    const { agent, req, res, loadTools, db } = createMocks({
      provider: CUSTOM_PROVIDER,
      overrideProvider: Providers.OPENAI,
      model: 'my-custom-model-v1',
      endpointTokenConfig: customTokenConfig,
      useRealTokenLookup: true,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([CUSTOM_PROVIDER]),
        isInitialAgent: true,
      },
      db,
    );

    expect(mockGetModelMaxTokens).toHaveBeenCalledWith(
      'my-custom-model-v1',
      EModelEndpoint.openAI,
      customTokenConfig,
    );

    // Pipeline check: verifies endpointTokenConfig.context flows through the full
    // optionalChainWithEmptyCheck → Math.max formula. The toHaveBeenCalledWith
    // assertion above catches the actual provider-resolution regression.
    expect(result.maxContextTokens).toBe(Math.round((65536 - 4096) * 0.95));
  });
});

describe('initializeAgent — provider web_search precedence', () => {
  const nativeWebSearchTool = {
    type: 'web_search_20250305',
    name: Tools.web_search,
  };
  const nativeGoogleSearchTool = { googleSearch: {} };
  const libreChatWebSearchDefinition = {
    name: Tools.web_search,
    description: 'Search the web',
    parameters: { type: 'object', properties: {} },
  };
  const mcpToolDefinition = {
    name: 'mcp_lookup',
    description: 'Lookup context',
    parameters: { type: 'object', properties: {} },
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function initializeGoogleMixedToolAgent(model: string, provider = Providers.GOOGLE) {
    const { agent, req, res, loadTools, db } = createMocks({
      provider,
      model,
      providerTools: [nativeGoogleSearchTool],
      loadedToolDefinitions: [mcpToolDefinition],
    });
    agent.tools = ['mcp_lookup'];

    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([provider]),
        isInitialAgent: true,
      },
      db,
    );
  }

  it('keeps Anthropic native web_search when LibreChat search is not selected', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.ANTHROPIC,
      providerTools: [nativeWebSearchTool],
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.ANTHROPIC]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([nativeWebSearchTool]);
    expect(countNamedWebSearchTools(result.tools)).toBe(1);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(0);
  });

  it('keeps LibreChat web_search definitions when native Anthropic search is not enabled', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.ANTHROPIC,
      loadedToolDefinitions: [libreChatWebSearchDefinition],
    });
    agent.tools = [Tools.web_search];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.ANTHROPIC]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([]);
    expect(countNamedWebSearchTools(result.tools)).toBe(0);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(1);
  });

  it('prefers LibreChat web_search when Anthropic native search is also enabled', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.ANTHROPIC,
      providerTools: [nativeWebSearchTool],
      loadedToolDefinitions: [libreChatWebSearchDefinition],
    });
    agent.tools = [Tools.web_search];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.ANTHROPIC]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([]);
    expect(countNamedWebSearchTools(result.tools)).toBe(0);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(1);
  });

  it('keeps Google native search when LibreChat web_search is not selected', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      model: 'gemini-3.5-flash',
      providerTools: [nativeGoogleSearchTool],
      loadedToolDefinitions: [mcpToolDefinition],
    });
    agent.tools = ['mcp_lookup'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([nativeGoogleSearchTool]);
    expect(countGoogleSearchTools(result.tools)).toBe(1);
    expect(result.toolDefinitions).toContain(mcpToolDefinition);
    expect(result.model_parameters).toEqual(
      expect.objectContaining({
        includeServerSideToolInvocations: true,
      }),
    );
  });

  it('includes the mixed-tool flag for Vertex AI native search with external tools', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.VERTEXAI,
      model: 'gemini-3.5-flash',
      providerTools: [nativeGoogleSearchTool],
      loadedToolDefinitions: [mcpToolDefinition],
    });
    agent.tools = ['mcp_lookup'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.VERTEXAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([nativeGoogleSearchTool]);
    expect(result.toolDefinitions).toContain(mcpToolDefinition);
    expect(result.model_parameters).toEqual(
      expect.objectContaining({
        includeServerSideToolInvocations: true,
      }),
    );
  });

  it.each([
    'gemini-3-flash-preview',
    'gemini-3-pro-preview',
    'gemini-3.1-pro-preview',
    'gemini-3.1-pro-preview-customtools',
    'gemini-3.1-flash-lite',
    'gemini-3.1-flash-lite-preview',
    'gemini-3.5-flash',
    'google/gemini-3.5-flash-latest',
    'models/gemini-3.10-pro-preview',
    'gemini-4-pro-preview',
  ])('allows Google mixed tools for supported Gemini text model %s', async (model) => {
    const result = await initializeGoogleMixedToolAgent(model);

    expect(result.tools).toEqual([nativeGoogleSearchTool]);
    expect(result.toolDefinitions).toContain(mcpToolDefinition);
    expect(result.model_parameters).toEqual(
      expect.objectContaining({
        includeServerSideToolInvocations: true,
      }),
    );
  });

  it('sets the mixed-tool flag when the skill catalog adds the external tool', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      model: 'gemini-3.5-flash',
      providerTools: [nativeGoogleSearchTool],
    });
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const author = {
      toString: () => req.user?.id,
    } as unknown as import('mongoose').Types.ObjectId;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
      },
      {
        ...db,
        listSkillsByAccess: jest.fn().mockResolvedValue({
          skills: [
            {
              _id: skillId,
              name: 'research-helper',
              description: 'Research current information.',
              author,
            },
          ],
          has_more: false,
          after: null,
        }),
      },
    );

    expect(result.tools).toEqual([nativeGoogleSearchTool]);
    expect(result.toolDefinitions?.map((toolDefinition) => toolDefinition.name)).toContain('skill');
    expect(result.model_parameters).toEqual(
      expect.objectContaining({
        includeServerSideToolInvocations: true,
      }),
    );
  });

  it.each([
    'gemini-2.5-flash',
    'gemini-3',
    'gemini-3.1',
    'gemini-3-pro-image-preview',
    'gemini-3.1-flash-image',
    'gemini-3.5-flash-live',
    'gemini-4-pro-tts',
  ])('rejects Google mixed tools for unsupported Gemini model %s', async (model) => {
    await expect(initializeGoogleMixedToolAgent(model)).rejects.toThrow(/google_tool_conflict/);
  });

  it('prefers LibreChat web_search when Google native search is also enabled', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      providerTools: [nativeGoogleSearchTool],
      loadedToolDefinitions: [libreChatWebSearchDefinition],
    });
    agent.tools = [Tools.web_search];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([]);
    expect(countGoogleSearchTools(result.tools)).toBe(0);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(1);
  });

  it('leaves providers without a native web search conflict unchanged', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.OPENAI,
      providerTools: [nativeWebSearchTool],
      loadedToolDefinitions: [libreChatWebSearchDefinition],
    });
    agent.tools = [Tools.web_search];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([nativeWebSearchTool]);
    expect(countNamedWebSearchTools(result.tools)).toBe(1);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(1);
  });

  it('treats the Google urlContext tool as a native provider tool', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      model: 'gemini-1.5-flash',
      providerTools: [{ urlContext: {} }],
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([{ urlContext: {} }]);
    expect(countUrlContextTools(result.tools)).toBe(1);
  });

  it('preserves the Google urlContext tool when LibreChat web_search is also enabled', async () => {
    /**
     * url_context is unrelated to web search, so the LibreChat web_search conflict
     * resolver must not strip the native urlContext tool. The combination of a
     * provider tool with an agent tool requires a combination-capable Gemini model.
     */
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      model: 'gemini-3.5-flash',
      providerTools: [{ urlContext: {} }],
      loadedToolDefinitions: [libreChatWebSearchDefinition],
    });
    agent.tools = [Tools.web_search];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.tools).toEqual([{ urlContext: {} }]);
    expect(countUrlContextTools(result.tools)).toBe(1);
    expect(countWebSearchDefinitions(result.toolDefinitions)).toBe(1);
  });
});

describe('initializeAgent — stable and dynamic instruction fields', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    ['a request without a conversation', undefined, false],
    ['an agent that does not see when messages were sent', '2026-08-25T10:00:00.000Z', true],
  ])('dates the instructions of %s by the turn', async (_label, startedAt, datedByTurn) => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions =
      'Today is {{current_date}}. The turn began at {{current_datetime}} ({{iso_datetime}}).';
    req.conversationCreatedAt = startedAt;
    req.turnStartedAt = new Date('2026-08-31T06:20:00.000Z').getTime();
    req.body = { timezone: 'UTC' };

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        datedByTurn,
      },
      db,
    );

    expect(result.instructions).toBeUndefined();
    expect(result.additional_instructions).toBe(
      'Today is 2026-08-31 (Monday). The turn began at 2026-08-31 06:20:00 +00:00 (Monday) (2026-08-31T06:20:00.000Z).',
    );
  });

  it('builds the instruction fields of a request without a conversation', async () => {
    const { generateArtifactsPrompt } = jest.requireMock('~/prompts') as {
      generateArtifactsPrompt: jest.Mock;
    };
    generateArtifactsPrompt.mockReturnValueOnce('Artifact guidance');
    const { agent, req, res, loadTools, db } = createMocks();
    loadTools.mockResolvedValueOnce({
      tools: [],
      toolContextMap: { web_search: 'Web search instructions' },
      dynamicToolContextMap: { web_search: 'Conversation Date & Time: turn' },
      toolDefinitions: [],
      hasDeferredTools: false,
    });
    agent.instructions = 'Today is {{current_date}}, at {{current_datetime}}.';
    agent.additional_instructions = 'Agent context';
    agent.artifacts = 'enabled' as never;
    req.turnStartedAt = new Date('2026-08-31T06:20:00.000Z').getTime();
    req.body = { timezone: 'Europe/Moscow' };

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect({
      instructions: result.instructions,
      additional_instructions: result.additional_instructions,
      toolContextMap: result.toolContextMap,
      dynamicToolContextMap: result.dynamicToolContextMap,
    }).toMatchInlineSnapshot(`
      {
        "additional_instructions": "Agent context

      Today is 2026-08-31 (Monday), at 2026-08-31 09:20:00 +03:00 (Monday).

      Artifact guidance",
        "dynamicToolContextMap": {
          "web_search": "Conversation Date & Time: turn",
        },
        "instructions": undefined,
        "toolContextMap": {
          "web_search": "Web search instructions",
        },
      }
    `);
  });

  it('anchors temporal special vars to the conversation start', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions = 'Today is {{current_date}}.';
    agent.additional_instructions = 'Agent context';
    req.conversationCreatedAt = '2026-08-25T10:00:00.000Z';
    req.turnStartedAt = new Date('2026-08-31T06:20:00.000Z').getTime();
    req.body = { timezone: 'UTC' };

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.instructions).toBeUndefined();
    expect(result.additional_instructions).toBe('Agent context');
    expect(result.dynamicToolContextMap).toEqual({
      agent_temporal_instructions: 'Today is 2026-08-25 (Tuesday).',
    });
  });

  it.each([
    ['{{current_date}}', false],
    ['{{current_datetime}}', true],
    ['{{iso_datetime}}', true],
  ])('tells whether instructions with %s state the time of day: %s', async (variable, expected) => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions = `Since ${variable}.`;
    req.conversationCreatedAt = '2026-08-25T10:00:00.000Z';
    const params = {
      req,
      res,
      loadTools,
      endpointOption: { endpoint: EModelEndpoint.agents },
      allowedProviders: new Set([Providers.OPENAI]),
      isInitialAgent: true,
    };
    const result = await initializeAgent({ ...params, agent }, db);
    expect(result.statesTime).toBe(expected);
    /** Also when an agent that was set up already is set up again. */
    const again = await initializeAgent({ ...params, agent: result }, db);
    expect(again.statesTime).toBe(expected);
  });

  it('checks resolved temporal instructions against the agent instruction policy', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions = 'Today is {{current_date}}.';
    Object.assign(req, {
      conversationCreatedAt: '2026-08-25T10:00:00.000Z',
      body: { timezone: 'UTC' },
      config: {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'test-date', label: 'Blocked date', regex: '2026-08-25' }],
              fields: ['additional_instructions'],
            },
          },
        },
      },
    });

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).rejects.toThrow(ContentFilterError);
  });

  it('resolves a handoff preset template in the turn timezone and keeps it in the dynamic tail', async () => {
    const { agent: primary, req, res, loadTools, db } = createMocks();
    if (!req.config) throw new Error('Missing fixture configuration');
    req.config.modelSpecs = {
      list: [
        {
          name: 'clock',
          label: 'Clock',
          handoff: true,
          preset: {
            endpoint: EModelEndpoint.openAI,
            model: primary.model,
            promptPrefix: 'It is currently {{current_datetime}}.',
          },
        },
      ],
    };
    const agent = await loadModelSpecHandoff(modelSpecAgentId('clock'), req);
    if (!agent) throw new Error('Missing clock preset');
    expect(agent.instructions).toBe('It is currently {{current_datetime}}.');
    req.turnStartedAt = new Date('2024-01-15T18:30:00.000Z').getTime();
    req.body = { timezone: 'America/New_York' };

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.instructions).toBeUndefined();
    expect(result.additional_instructions).toBe(
      'It is currently 2024-01-15 13:30:00 -05:00 (Monday).',
    );
  });

  it('keeps non-temporal special vars in stable instructions', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions = 'You are helping {{current_user}}.';
    req.user = { id: 'user-1', name: 'Test User' } as never;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.instructions).toBe('You are helping Test User.');
    expect(result.additional_instructions).toBeUndefined();
  });

  it('expands LIBRECHAT_USER_* placeholders in stable agent instructions', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.instructions =
      'USERNAME={{LIBRECHAT_USER_USERNAME}} USER_ID={{LIBRECHAT_USER_ID}} ROLE={{LIBRECHAT_USER_ROLE}}';
    req.user = {
      _id: 'mongo-user-7',
      name: 'Test User',
      username: 'tuser',
      role: 'USER',
    } as never;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.instructions).toBe('USERNAME=tuser USER_ID=mongo-user-7 ROLE=USER');
    expect(result.additional_instructions).toBeUndefined();
  });

  it('appends generated artifact guidance without replacing existing dynamic instructions', async () => {
    const { generateArtifactsPrompt } = jest.requireMock('~/prompts') as {
      generateArtifactsPrompt: jest.Mock;
    };
    generateArtifactsPrompt.mockReturnValue('Artifact guidance');

    const { agent, req, res, loadTools, db } = createMocks();
    agent.additional_instructions = 'Existing dynamic';
    agent.artifacts = 'enabled' as never;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.additional_instructions).toBe('Existing dynamic\n\nArtifact guidance');
  });
});

describe('initializeAgent — attachment scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('keeps request attachments separate from agent context attachments', async () => {
    const { primeResources } = jest.requireMock('../resources') as {
      primeResources: jest.Mock;
    };
    const requestFile = { file_id: 'request-file', filename: 'request.txt' };
    const agentContextFile = { file_id: 'agent-context-file', filename: 'agent-context.txt' };
    primeResources.mockResolvedValueOnce({
      attachments: [agentContextFile, requestFile],
      requestAttachments: [requestFile],
      agentContextAttachments: [agentContextFile],
      tool_resources: undefined,
    });

    const { agent, req, res, loadTools, db } = createMocks();

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.attachments).toEqual([agentContextFile, requestFile]);
    expect(result.requestAttachments).toEqual([requestFile]);
    expect(result.agentContextAttachments).toEqual([agentContextFile]);
  });

  it('applies aggregate limits only to endpoint-compatible file survivors', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const incompatibleFiles = Array.from({ length: 11 }, (_, index) => ({
      file_id: `incompatible-${index}`,
      filename: `incompatible-${index}.bin`,
      type: 'application/x-incompatible',
      bytes: 1024,
    })) as IMongoFile[];
    const { agent, req, res, loadTools, db } = createMocks();
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: agent.model },
    });
    (db.getFiles as jest.Mock).mockResolvedValueOnce(incompatibleFiles);
    filterFilesByEndpointRuntimeConfig.mockReturnValueOnce([]);

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: incompatibleFiles,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).resolves.toBeDefined();
    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      req.config,
      expect.objectContaining({ files: incompatibleFiles }),
    );
  });

  it('does not apply model attachment limits to tool-only workspace files', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const toolFiles = Array.from({ length: 11 }, (_, index) => ({
      file_id: `tool-${index}`,
      filename: `tool-${index}.txt`,
      type: 'text/plain',
      bytes: 1024,
    })) as IMongoFile[];
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [EToolResources.file_search];
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: agent.model },
    });
    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce(toolFiles.map((file) => file.file_id));
    (db.getToolFilesByIds as jest.Mock).mockResolvedValueOnce(toolFiles);
    (db.getFiles as jest.Mock).mockResolvedValueOnce(toolFiles);
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_config: ServerRequest['config'], { files }: { files: IMongoFile[] }) => files,
    );

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          conversationId: 'conversation-1',
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).resolves.toBeDefined();
  });

  it('does not apply model attachment limits to a tool-only current request file', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const toolOnlyRequestFile = {
      file_id: 'request-tool-only',
      filename: 'workspace.bin',
      type: 'application/octet-stream',
      bytes: 200 * 1024 * 1024,
      embedded: true,
    } as IMongoFile;
    const { agent, req, res, loadTools, db } = createMocks();
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: agent.model },
    });
    (db.getFiles as jest.Mock).mockResolvedValueOnce([toolOnlyRequestFile]);
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_config: ServerRequest['config'], { files }: { files: IMongoFile[] }) => files,
    );

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: [toolOnlyRequestFile],
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).resolves.toBeDefined();
  });

  it.each<[string, Partial<IMongoFile>, boolean, number]>([
    ['are all indexed', {}, false, 0],
    ['wait for their index', { embedded: false }, false, 1],
    ['are needed for code too', {}, true, 1],
  ])('reads files the turn has read only if they %s', async (_case, fields, code, reads) => {
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const file = {
      file_id: 'report',
      user: 'user-1',
      filename: 'report.pdf',
      filepath: '/uploads/report.pdf',
      source: FileSources.local,
      type: 'application/pdf',
      bytes: 1,
      context: FileContext.message_attachment,
      embedded: true,
      llmDeliveryPath: 'none',
      metadata: { searchDestination: true },
      ...fields,
    } as IMongoFile;
    const tools = [Tools.file_search, ...(code ? [Tools.execute_code] : [])];
    const { agent, req, res, loadTools, db } = createMocks({
      loadedToolDefinitions: tools.map((name) => ({ name })),
    });
    agent.tools = tools;
    req.resolvedConversation = { conversationId: 'conv-1', files: [] };
    setTurn(req, {
      branchFiles: {
        conversationId: 'conv-1',
        parentMessageId: 'reply',
        ids: ['report'],
        records: [file],
      },
    });
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      modelOptions: { model: agent.model },
    });
    mockGetThreadData.mockImplementation(realUtils.getThreadData);
    filterFilesByEndpointRuntimeConfig.mockImplementation((_config, { files }) => files ?? []);
    primeResources.mockImplementationOnce(
      jest.requireActual<typeof import('../resources')>('../resources').primeResources,
    );
    const getMessages = jest.fn(async () => [
      { messageId: 'reply', files: [{ file_id: 'report' }] },
    ]);
    const getToolFilesByIds = jest.fn(async () => [file]);
    const getDeferredProvisionFiles = jest.fn(async () => (file.embedded ? [] : [file]));
    const { tool_resources, provisionState } = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'reply',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        fileSearchAvailable: true,
        codeEnvAvailable: code,
      },
      {
        ...db,
        getMessages,
        getToolFilesByIds,
        getDeferredProvisionFiles,
        getFiles: jest.fn(async () => [file]),
      },
    );
    const searched = file.embedded
      ? tool_resources?.file_search?.files
      : provisionState?.vectorDBFiles;
    expect(searched).toEqual([expect.objectContaining({ file_id: 'report' })]);
    expect(getMessages).toHaveBeenCalledTimes(code ? 1 : 0);
    expect(getToolFilesByIds).toHaveBeenCalledTimes(code ? 1 : 0);
    expect(getDeferredProvisionFiles).toHaveBeenCalledTimes(reads);
  });

  it.each([
    ['no conversation file IDs', [], true, true],
    ['only a sibling-branch file ID', ['sibling-file'], true, true],
    ['no file references on the active branch', ['sibling-file'], false, true],
    ['an unanchored continuation', ['embedded-message-file'], true, false],
  ])(
    'restores search files with %s',
    async (_case, conversationFiles, hasBranchFile, hasAnchor) => {
      const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
      const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
        filterFilesByEndpointRuntimeConfig: jest.Mock;
      };
      const file = {
        file_id: 'embedded-message-file',
        user: 'user-1',
        filename: 'report.pdf',
        filepath: '/uploads/report.pdf',
        object: 'file',
        source: FileSources.local,
        type: 'application/pdf',
        bytes: 1024,
        usage: 0,
        context: FileContext.message_attachment,
        embedded: true,
        llmDeliveryPath: 'none',
        metadata: { destinationChosen: false, embeddedEntities: ['user-1'] },
      };
      const { agent, req, res, loadTools, db } = createMocks({
        loadedToolDefinitions: [{ name: Tools.file_search }],
      });
      agent.tools = [Tools.file_search];
      req.resolvedConversation = { conversationId: 'conv-1', files: conversationFiles };
      mockExtractLibreChatParams.mockReturnValueOnce({
        resendFiles: true,
        maxContextTokens: undefined,
        modelOptions: { model: agent.model },
      });
      if (hasAnchor) {
        mockGetThreadData.mockImplementationOnce(realUtils.getThreadData);
      }
      filterFilesByEndpointRuntimeConfig.mockImplementation(
        (_config: ServerRequest['config'], { files }: { files: IMongoFile[] }) => files,
      );
      primeResources.mockImplementationOnce(
        jest.requireActual<typeof import('../resources')>('../resources').primeResources,
      );
      const getMessages = jest.fn().mockResolvedValue([
        {
          messageId: 'uploaded-message',
          parentMessageId: Constants.NO_PARENT,
          files: hasBranchFile ? [{ file_id: file.file_id }] : [],
        },
        { messageId: 'first-reply', parentMessageId: 'uploaded-message' },
        {
          messageId: 'sibling-message',
          parentMessageId: Constants.NO_PARENT,
          files: [{ file_id: 'sibling-file' }],
        },
      ]);
      const allFiles = new Map([
        [file.file_id, file],
        ['sibling-file', { ...file, file_id: 'sibling-file', filename: 'sibling.pdf' }],
      ]);
      const getToolFilesByIds = jest
        .fn()
        .mockImplementation(async (ids: string[]) =>
          ids.map((id) => allFiles.get(id)).filter((entry) => entry != null),
        );
      const getFiles = jest
        .fn()
        .mockImplementation(async (filter: { file_id: { $in: string[] } }) =>
          filter.file_id.$in.map((id) => allFiles.get(id)).filter((entry) => entry != null),
        );

      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          conversationId: 'conv-1',
          parentMessageId: hasAnchor ? 'first-reply' : undefined,
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          fileSearchAvailable: true,
        },
        {
          ...db,
          getMessages,
          getToolFilesByIds,
          getFiles,
          getDeferredProvisionFiles: jest.fn().mockResolvedValue([]),
        },
      );

      const expectedFileIds = hasBranchFile ? [file.file_id] : [];
      expect(getToolFilesByIds).toHaveBeenCalledWith(
        expectedFileIds,
        new Set([EToolResources.file_search]),
        {
          userId: 'user-1',
          tenantId: undefined,
        },
      );
      expect(
        result.tool_resources?.[EToolResources.file_search]?.files?.map((entry) => entry.file_id) ??
          [],
      ).toEqual(expectedFileIds);
      expect(result.provisionState?.vectorDBFiles ?? []).toEqual([]);
      expect(db.getConvoFiles).not.toHaveBeenCalled();
      if (!hasAnchor) {
        expect(getMessages).not.toHaveBeenCalled();
      }
    },
  );

  it.each([0, 1, 2])(
    'awaits scoped usage batches before priming (failure at batch %i)',
    async (failureAt) => {
      const { primeResources } = jest.requireMock('../resources') as {
        primeResources: jest.Mock;
      };
      const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
        filterFilesByEndpointRuntimeConfig: jest.Mock;
      };
      const requestFile = { file_id: 'request-file', filename: 'request.txt' } as IMongoFile;
      const toolFile = { file_id: 'tool-file', filename: 'tool.txt' } as IMongoFile;
      const { agent, req, res, loadTools, db } = createMocks();

      agent.tools = [EToolResources.file_search];
      mockExtractLibreChatParams.mockReturnValueOnce({
        resendFiles: true,
        maxContextTokens: undefined,
        modelOptions: { model: agent.model },
      });
      (db.getFiles as jest.Mock).mockResolvedValueOnce([requestFile, toolFile]);
      (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([toolFile.file_id]);
      (db.getToolFilesByIds as jest.Mock).mockResolvedValueOnce([toolFile]);
      const failure = new Error('usage write failed');
      let batch = 0;
      jest.mocked(db.recordFilesUsage).mockImplementation(async () => {
        await Promise.resolve();
        expect(primeResources).not.toHaveBeenCalled();
        if (++batch === failureAt) {
          throw failure;
        }
      });
      filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
        (_req: ServerRequest, { files }: { files: IMongoFile[] }) => files,
      );

      const initialized = initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestFiles: [requestFile],
          conversationId: 'conversation-1',
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      );

      if (failureAt) {
        await expect(initialized).rejects.toBe(failure);
      } else {
        await initialized;
      }

      expect(db.getToolFilesByIds).toHaveBeenCalledWith(
        [toolFile.file_id],
        new Set([EToolResources.file_search]),
        { userId: 'user-1', tenantId: undefined },
      );
      expect(db.getFiles).toHaveBeenCalledWith(
        {
          file_id: { $in: [requestFile.file_id, toolFile.file_id] },
          user: 'user-1',
        },
        {},
        {},
      );
      expect(db.recordFilesUsage).toHaveBeenCalledTimes(failureAt === 1 ? 1 : 2);
      expect(db.recordFilesUsage).toHaveBeenNthCalledWith(1, [requestFile], {
        userId: 'user-1',
        tenantId: undefined,
      });
      if (failureAt !== 1) {
        expect(db.recordFilesUsage).toHaveBeenNthCalledWith(2, [toolFile], {
          userId: 'user-1',
          tenantId: undefined,
        });
      }
      if (failureAt) {
        expect(primeResources).not.toHaveBeenCalled();
      } else {
        await expect(primeResources.mock.calls[0][0].attachments).resolves.toEqual([
          requestFile,
          toolFile,
        ]);
      }
    },
  );

  it('rejects blocked resent file content before usage mutation or resource priming', async () => {
    const { primeResources } = jest.requireMock('../resources') as {
      primeResources: jest.Mock;
    };
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const blockedFile = {
      file_id: 'blocked-file',
      filename: 'stored.txt',
      text: 'PRIVATE-FILE',
    } as IMongoFile;
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [EToolResources.file_search];
    req.config = {
      filters: {
        files: {
          pii: {
            fields: ['extracted_text'],
            starterPatterns: [],
            customPatterns: [
              {
                id: 'private',
                label: 'private value',
                regex: 'PRIVATE-[A-Z]+',
              },
            ],
          },
        },
      },
    } as unknown as ServerRequest['config'];
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: agent.model },
    });
    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([blockedFile.file_id]);
    (db.getToolFilesByIds as jest.Mock).mockResolvedValueOnce([blockedFile]);
    (db.getFiles as jest.Mock).mockResolvedValueOnce([blockedFile]);
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_req: ServerRequest, { files }: { files: IMongoFile[] }) => files,
    );

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          conversationId: 'conversation-1',
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).rejects.toMatchObject({
      code: 'content_filter_block',
      body: {
        error: 'content_filter_block',
        source: 'file',
        field: 'extracted_text',
      },
    });

    expect(db.recordFilesUsage).not.toHaveBeenCalled();
    expect(primeResources).not.toHaveBeenCalled();
    expect(loadTools).not.toHaveBeenCalled();
    expect(mockGetProviderConfig).toHaveBeenCalledTimes(1);
  });
});

describe('initializeAgent — maxContextTokens', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['us.openai.gpt-6-sol', 'global.openai.gpt-6-astra', 'us.openai.gpt-5.6-terra'])(
    'budgets %s using the Bedrock context window',
    async (model) => {
      const { agent, req, res, loadTools, db } = createMocks({
        provider: Providers.BEDROCK,
        model,
        maxOutputTokens: 4096,
        useRealTokenLookup: true,
      });

      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.BEDROCK]),
          isInitialAgent: true,
        },
        db,
      );

      expect(mockGetModelMaxTokens).toHaveBeenCalledWith(model, EModelEndpoint.bedrock, undefined);
      expect(result.maxContextTokens).toBe(Math.round((950000 - 4096) * 0.95));
      expect(result.maxContextTokens).toBeGreaterThan(38079);
    },
  );

  it('budgets Bedrock Nemotron with its context window instead of the default', async () => {
    const model = 'nvidia.nemotron-super-3-120b';
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.BEDROCK,
      model,
      maxOutputTokens: 4096,
      useRealTokenLookup: true,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.BEDROCK]),
        isInitialAgent: true,
      },
      db,
    );

    expect(mockGetModelMaxTokens).toHaveBeenCalledWith(model, EModelEndpoint.bedrock, undefined);
    expect(result.maxContextTokens).toBe(Math.round((256000 - 4096) * 0.95));
  });

  it('uses user-configured maxContextTokens when provided via model_parameters', async () => {
    const userValue = 50000;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: userValue,
      modelDefault: 200000,
      maxOutputTokens: 4096,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: {
          endpoint: EModelEndpoint.agents,
          model_parameters: { maxContextTokens: userValue },
        },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.maxContextTokens).toBe(userValue);
  });

  it('falls back to formula when maxContextTokens is NOT provided', async () => {
    const modelDefault = 200000;
    const maxOutputTokens = 4096;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: undefined,
      modelDefault,
      maxOutputTokens,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    const expected = Math.round((modelDefault - maxOutputTokens) * 0.95);
    expect(result.maxContextTokens).toBe(expected);
  });

  it('falls back to formula when maxContextTokens is 0', async () => {
    const maxOutputTokens = 4096;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: 0,
      modelDefault: 200000,
      maxOutputTokens,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: {
          endpoint: EModelEndpoint.agents,
          model_parameters: { maxContextTokens: 0 },
        },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.maxContextTokens).not.toBe(0);
    const expected = Math.round((DEFAULT_MAX_CONTEXT_TOKENS - maxOutputTokens) * 0.95);
    expect(result.maxContextTokens).toBe(expected);
  });

  it('falls back to formula when maxContextTokens is negative', async () => {
    const maxOutputTokens = 4096;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: -1,
      modelDefault: 200000,
      maxOutputTokens,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: {
          endpoint: EModelEndpoint.agents,
          model_parameters: { maxContextTokens: -1 },
        },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    // -1 is not used as-is; the formula kicks in
    expect(result.maxContextTokens).not.toBe(-1);
  });

  it('preserves small user-configured value (e.g. 1000 from modelSpec)', async () => {
    const userValue = 1000;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: userValue,
      modelDefault: 128000,
      maxOutputTokens: 4096,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: {
          endpoint: EModelEndpoint.agents,
          model_parameters: { maxContextTokens: userValue },
        },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    // Should NOT be overridden to Math.round((128000 - 4096) * 0.95) = 117,709
    expect(result.maxContextTokens).toBe(userValue);
  });

  it.each`
    scenario                          | maxContextTokens | expected
    ${'no explicit limit'}            | ${undefined}     | ${163_488}
    ${'zero is not a limit'}          | ${0}             | ${163_488}
    ${'limit equals model window'}    | ${200_000}       | ${163_488}
    ${'limit exceeds model window'}   | ${250_000}       | ${163_488}
    ${'limit below the input budget'} | ${50_000}        | ${50_000}
  `('sets the raw input budget with $scenario', async ({ maxContextTokens, expected }) => {
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens,
      modelDefault: 200_000,
      maxOutputTokens: 36_512,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.baseContextTokens).toBe(expected);
  });

  it('uses the explicit window when model context is unknown', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: 200_000,
      maxOutputTokens: 36_512,
    });
    mockGetModelMaxTokens.mockReturnValueOnce(undefined);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.baseContextTokens).toBe(163_488);
  });

  it('caps the raw input budget at the provider input limit', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      model: 'gemini-4-hydrogen',
      modelDefault: 1_048_576,
      maxContextTokens: 1_000_000,
      maxOutputTokens: 0,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.GOOGLE]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.baseContextTokens).toBe(983_040);
  });

  it('reserves one foreground segment for Gemini 4 long decode', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.VERTEXAI,
      model: 'gemini-4-carbon',
      modelDefault: 1048576,
      maxOutputTokens: 524288,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.VERTEXAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.baseContextTokens).toBe(983040);
    expect(result.maxContextTokens).toBe(933888);
  });

  it('keeps a small explicit output budget in the input reserve', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.VERTEXAI,
      model: 'gemini-4-carbon',
      modelDefault: 1048576,
      maxOutputTokens: 4096,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.VERTEXAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.baseContextTokens).toBe(1044480);
  });

  it('clamps maxContextTokens to at least 1024 for tiny models', async () => {
    const modelDefault = 1100;
    const maxOutputTokens = 1050;
    const { agent, req, res, loadTools, db } = createMocks({
      maxContextTokens: undefined,
      modelDefault,
      maxOutputTokens,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    // baseContextTokens = 1100 - 1050 = 50, formula would give ~47.5 rounded
    // but Math.max(1024, ...) clamps it
    expect(result.maxContextTokens).toBe(1024);
  });

  describe('output limit moved into modelKwargs (GPT-5+ OpenAI configs)', () => {
    const modelDefault = 263000;

    async function getContextBudgets(llmConfig: Record<string, unknown>) {
      const { agent, req, res, loadTools, db } = createMocks({
        maxContextTokens: undefined,
        modelDefault,
      });
      mockGetProviderConfig.mockReturnValue({
        getOptions: jest
          .fn()
          .mockResolvedValue({ llmConfig: { model: 'test-model', ...llmConfig } }),
        overrideProvider: Providers.OPENAI,
      });

      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      );
      return {
        baseContextTokens: result.baseContextTokens,
        maxContextTokens: result.maxContextTokens,
      };
    }

    it('reserves modelKwargs.max_output_tokens (Responses API)', async () => {
      const { baseContextTokens, maxContextTokens } = await getContextBudgets({
        useResponsesApi: true,
        modelKwargs: { max_output_tokens: 128000 },
      });
      expect(baseContextTokens).toBe(modelDefault - 128000);
      expect(maxContextTokens).toBe(Math.round((modelDefault - 128000) * 0.95));
    });

    it('reserves modelKwargs.max_completion_tokens (Chat Completions)', async () => {
      const { baseContextTokens, maxContextTokens } = await getContextBudgets({
        modelKwargs: { max_completion_tokens: 128000 },
      });
      expect(baseContextTokens).toBe(modelDefault - 128000);
      expect(maxContextTokens).toBe(Math.round((modelDefault - 128000) * 0.95));
    });

    it('prefers the nested field matching useResponsesApi when both are present', async () => {
      const responses = await getContextBudgets({
        useResponsesApi: true,
        modelKwargs: { max_output_tokens: 64000, max_completion_tokens: 128000 },
      });
      expect(responses.baseContextTokens).toBe(modelDefault - 64000);

      const chat = await getContextBudgets({
        useResponsesApi: false,
        modelKwargs: { max_output_tokens: 64000, max_completion_tokens: 128000 },
      });
      expect(chat.baseContextTokens).toBe(modelDefault - 128000);
    });

    it('prefers top-level output limits over modelKwargs', async () => {
      const withMaxTokens = await getContextBudgets({
        maxTokens: 4096,
        modelKwargs: { max_completion_tokens: 128000 },
      });
      expect(withMaxTokens.baseContextTokens).toBe(modelDefault - 4096);

      const withMaxOutputTokens = await getContextBudgets({
        maxOutputTokens: 8192,
        modelKwargs: { max_output_tokens: 128000 },
      });
      expect(withMaxOutputTokens.baseContextTokens).toBe(modelDefault - 8192);
    });

    it('reserves nothing when no output limit is set or when nested limit is null', async () => {
      const empty = await getContextBudgets({ modelKwargs: {} });
      expect(empty.baseContextTokens).toBe(modelDefault);

      const nullable = await getContextBudgets({
        useResponsesApi: true,
        modelKwargs: { max_output_tokens: null },
      });
      expect(nullable.baseContextTokens).toBe(modelDefault);
    });

    it.each([
      { label: 'Responses API', useResponsesApi: true },
      { label: 'Chat Completions', useResponsesApi: false },
    ])(
      'reserves normalized GPT-5 output limit from getOpenAILLMConfig ($label)',
      async ({ useResponsesApi }) => {
        const { llmConfig } = getOpenAILLMConfig({
          apiKey: 'test-key',
          streaming: true,
          modelOptions: {
            model: 'gpt-5',
            max_tokens: 128000,
            useResponsesApi,
          },
        });
        const { baseContextTokens, maxContextTokens } = await getContextBudgets(
          llmConfig as Record<string, unknown>,
        );
        expect(baseContextTokens).toBe(modelDefault - 128000);
        expect(maxContextTokens).toBe(Math.round((modelDefault - 128000) * 0.95));
      },
    );
  });
});

describe('initializeAgent — manual skill priming (Phase 3)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /**
   * Minimal listSkillsByAccess that satisfies `injectSkillCatalog` so the
   * manualSkills resolver branch runs. Returns an empty page — we don't care
   * about the catalog here, only that `accessibleSkillIds` is non-empty so
   * the manual-invocation block gets reached.
   */
  const emptyListSkillsByAccess: InitializeAgentDbMethods['listSkillsByAccess'] = async () => ({
    skills: [],
    has_more: false,
    after: null,
  });

  it('attaches resolved manual skill primes to the initialized agent', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    /**
     * Ownership-based active-state default only kicks in when
     * `skill.author.toString() === userId`. The default mock user id is a
     * literal string, not an ObjectId, so align the skill author with it so
     * `resolveSkillActive` treats the skill as owned and active.
     */
    const ownerAuthor = {
      toString: () => req.user?.id,
    } as unknown as import('mongoose').Types.ObjectId;

    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'brand-guidelines',
      body: '# Brand guidelines\nUse blue.',
      author: ownerAuthor,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['brand-guidelines'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(result.manualSkillPrimes).toMatchObject([
      { _id: skillId, name: 'brand-guidelines', body: '# Brand guidelines\nUse blue.' },
    ]);
    /* `preferUserInvocable` keeps name-collision lookups consistent with
       the popover for manual paths — model-only (`userInvocable: false`)
       duplicates can't shadow the user-invocable doc the user picked. */
    expect(getSkillByName).toHaveBeenCalledWith('brand-guidelines', [skillId], {
      preferUserInvocable: true,
    });
  });

  it("marks a review skill's prime for the learning footer only for the primary agent that can author", async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    req.config = {
      endpoints: { [EModelEndpoint.agents]: { skills: { learning: { enabled: true } } } },
    } as unknown as ServerRequest['config'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'brand-guidelines',
      body: '# Brand guidelines\nUse blue.',
      author: { toString: () => req.user?.id },
      source: 'inline',
      learning: 'review',
    });
    const guidance = async (overrides: Partial<InitializeAgentParams> = {}) => {
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          skillAuthoringAvailable: true,
          manualSkills: ['brand-guidelines'],
          ...overrides,
        },
        { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
      );
      return result.manualSkillPrimes?.[0]?.guidance;
    };

    expect(await guidance()).toBe(true);
    expect(await guidance({ isInitialAgent: false })).toBeUndefined();
    expect(await guidance({ skillAuthoringAvailable: false })).toBeUndefined();
  });

  it('marks a prime whose reference files stay in skill storage, unless the setting uploads them', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'brand-guidelines',
      body: 'Use blue.',
      fileCount: 3,
      author: { toString: () => req.user?.id },
    });
    const marked = async (codeEnvFiles?: 'all' | 'nonReference') => {
      req.config = {
        endpoints: { [EModelEndpoint.agents]: { skills: { codeEnvFiles } } },
      } as unknown as ServerRequest['config'];
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['brand-guidelines'],
        },
        { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
      );
      return result.manualSkillPrimes?.[0]?.storedReferences;
    };

    expect(await marked()).toBe('scriptless');
    expect(await marked('nonReference')).toBe(true);
    expect(await marked('all')).toBeUndefined();
  });

  it('tags manualSkillPrimes with programmatic codeFileLocation on an attached workspace', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.skills_enabled = true;
    agent.tools = [Tools.execute_code];
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          capabilities: [AgentCapabilities.skills, AgentCapabilities.execute_code],
        },
      },
    } as unknown as ServerRequest['config'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const ownerAuthor = {
      toString: () => req.user?.id,
    } as unknown as import('mongoose').Types.ObjectId;
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'brand-guidelines',
      body: '# Brand guidelines\nUse blue.',
      author: ownerAuthor,
    });
    const attachedLoadTools = jest.fn().mockResolvedValue({
      ...(await loadTools({} as never)),
      codeExecutionContext: {
        codeSessionKey: 'execute_code:attached',
        executionProfile: 'stateful',
        statefulSessions: true,
        environmentType: 'attached',
        codeWorkspace: {
          environmentId: 'env-1',
          workspaceId: 'ws-1',
          operations: ['execute_command'],
        },
      },
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools: attachedLoadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['brand-guidelines'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(result.manualSkillPrimes).toMatchObject([
      {
        _id: skillId,
        name: 'brand-guidelines',
        body: '# Brand guidelines\nUse blue.',
        codeFileLocation: 'programmatic',
      },
    ]);
  });

  it('leaves manualSkillPrimes undefined when no manualSkills are provided', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess },
    );

    expect(result.manualSkillPrimes).toBeUndefined();
  });

  it('returns empty array when every manual skill is unresolvable (no primes, no throw)', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest
      .fn()
      .mockResolvedValue(null);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['does-not-exist'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(result.manualSkillPrimes).toEqual([]);
  });

  it('skips resolution entirely when accessibleSkillIds is empty (user has no skill access)', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const getSkillByName: InitializeAgentDbMethods['getSkillByName'] = jest.fn();

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [],
        manualSkills: ['anything'],
      },
      { ...db, getSkillByName },
    );

    expect(result.manualSkillPrimes).toBeUndefined();
    expect(getSkillByName).not.toHaveBeenCalled();
  });

  it('silently no-ops when getSkillByName is not provided in db methods', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['foo'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess },
    );

    expect(result.manualSkillPrimes).toBeUndefined();
  });
});

describe('initializeAgent — skill `allowed-tools` union (Phase 6)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /**
   * Same minimal pager used in the Phase 3 suite — the catalog isn't what
   * we're exercising; we just need accessibleSkillIds to be non-empty so the
   * resolver path runs.
   */
  const emptyListSkillsByAccess: InitializeAgentDbMethods['listSkillsByAccess'] = async () => ({
    skills: [],
    has_more: false,
    after: null,
  });

  /** Helper: build a getSkillByName that returns a single skill with allowedTools. */
  const buildGetSkillByName = (
    name: string,
    allowedTools: string[] | undefined,
    skillId: import('mongoose').Types.ObjectId,
    userId: string,
  ): InitializeAgentDbMethods['getSkillByName'] =>
    jest.fn().mockResolvedValue({
      _id: skillId,
      name,
      body: `body of ${name}`,
      author: { toString: () => userId } as unknown as import('mongoose').Types.ObjectId,
      ...(allowedTools !== undefined ? { allowedTools } : {}),
    });

  it('passes the union of agent.tools + allowed-tools to loadTools and merges resulting toolDefinitions', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    /* Mock loadTools to echo back what was requested as toolDefinitions —
       lets the test assert both the input list and the output merge. */
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => ({
      tools: [],
      toolContextMap: {},
      userMCPAuthMap: undefined,
      toolRegistry: undefined,
      toolDefinitions: tools.map((name: string) => ({ name, description: '', parameters: {} })),
      hasDeferredTools: false,
      actionsEnabled: undefined,
    }));

    const getSkillByName = buildGetSkillByName(
      'tool-skill',
      ['execute_code', 'read_file'],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['tool-skill'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    /* Single loadTools call with the union — agent.tools + extras, dedup
       not needed because unionPrimeAllowedTools already excluded
       agent-baseline names. Order: agent first, then extras. */
    expect(loadTools).toHaveBeenCalledTimes(1);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', 'execute_code', 'read_file']);

    /* All three tools should appear in the merged toolDefinitions. */
    const definedNames = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(definedNames).toEqual(
      expect.arrayContaining(['web_search', 'execute_code', 'read_file']),
    );
  });

  it('does not call loadTools twice when the skill declares no allowed-tools', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const getSkillByName = buildGetSkillByName('plain', undefined, skillId, req.user!.id);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['plain'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(loadTools).toHaveBeenCalledTimes(1);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search']);
  });

  it('skips extras already on the agent (agent baseline wins; no double-loading)', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search', 'execute_code'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const getSkillByName = buildGetSkillByName(
      'overlap',
      ['web_search', 'read_file'], // web_search overlaps; read_file is new
      skillId,
      req.user!.id,
    );

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['overlap'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    /* web_search is on the agent — not duplicated; only read_file is "extra". */
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', 'execute_code', 'read_file']);
  });

  it('retries loadTools without extras when the union call returns undefined (production loaders swallow errors)', async () => {
    /* Production loaders (`createToolLoader` in `initialize.js`,
       `openai.js`, `responses.js`) wrap `loadAgentTools` in try/catch
       and return `undefined` on failure. Without explicit handling we'd
       fall through to the empty fallback and silently drop the agent's
       baseline tools. This test pins the retry-on-undefined behavior. */
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    let call = 0;
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => {
      call += 1;
      if (call === 1) {
        return undefined; // simulate swallowed error in createToolLoader
      }
      return {
        tools: [],
        toolContextMap: {},
        userMCPAuthMap: undefined,
        toolRegistry: undefined,
        toolDefinitions: tools.map((name) => ({ name, description: '', parameters: {} })),
        hasDeferredTools: false,
        actionsEnabled: undefined,
      };
    });

    const getSkillByName = buildGetSkillByName(
      'silent-fail-skill',
      ['mcp__broken__tool'],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['silent-fail-skill'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    /* Two calls: union first (returned undefined → silent fail), then
       base-only retry (succeeded). Agent's web_search survives. */
    expect(loadTools).toHaveBeenCalledTimes(2);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', 'mcp__broken__tool']);
    expect(loadTools.mock.calls[1][0].tools).toEqual(['web_search']);

    const definedNames = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(definedNames).toContain('web_search');
    expect(definedNames).not.toContain('mcp__broken__tool');
  });
  it('removes skill-added Project resources before retrying without denied tools', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_config: unknown, { files }: { files: TFile[] }) => files,
    );
    const { agent, req, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const projectFile = {
      file_id: 'project-file',
      filename: 'project.txt',
      type: 'text/plain',
      embedded: true,
    } as TFile;
    agent.tools = [];

    let call = 0;
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => {
      call += 1;
      if (call === 1) {
        return undefined;
      }
      return {
        tools: [],
        toolContextMap: {},
        toolDefinitions: tools.map((name) => ({ name, description: '', parameters: {} })),
        hasDeferredTools: false,
      };
    });

    const getSkillByName = buildGetSkillByName(
      'project-file-search-fallback',
      [Tools.file_search],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        runtime: {
          user: req.user,
          appConfig: {
            endpoints: {
              [EModelEndpoint.agents]: {
                capabilities: [AgentCapabilities.file_search],
              },
            },
          } as NonNullable<ServerRequest['config']>,
          requestBody: {},
          turnStartedAt: 1,
          chatProjectContext: {
            projectId: 'project-1',
            contextRevision: 1,
            instructions: '',
            files: [{ file_id: projectFile.file_id, user: projectFile.user }],
            resources: [
              {
                file_id: projectFile.file_id,
                identity: 'canonical-project-file',
                availability: 'ready',
                version: 'fixture-version',
                file: projectFile,
              },
            ],
          },
        },
        req,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        useChatProjectContext: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['project-file-search-fallback'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(loadTools).toHaveBeenCalledTimes(2);
    expect(loadTools.mock.calls[0][0].tool_resources).toEqual({
      [EToolResources.file_search]: { files: [markProjectFile(projectFile)] },
    });
    expect(loadTools.mock.calls[1][0].tools).toEqual([]);
    expect(loadTools.mock.calls[1][0].tool_resources).toBeUndefined();
    expect(result.tool_resources).toBeUndefined();
  });

  it('retries loadTools without extras when the union call throws (agent tools must still load)', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    /* First call (with extras) fails; second call (without extras) succeeds. */
    let call = 0;
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => {
      call += 1;
      if (call === 1) {
        throw new Error('MCP connection failed for skill-added tool');
      }
      return {
        tools: [],
        toolContextMap: {},
        userMCPAuthMap: undefined,
        toolRegistry: undefined,
        toolDefinitions: tools.map((name) => ({ name, description: '', parameters: {} })),
        hasDeferredTools: false,
        actionsEnabled: undefined,
      };
    });

    const getSkillByName = buildGetSkillByName(
      'bad-tool-skill',
      ['mcp__broken__tool'],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['bad-tool-skill'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    /* Two calls: union first (threw), then base-only retry (succeeded). */
    expect(loadTools).toHaveBeenCalledTimes(2);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', 'mcp__broken__tool']);
    expect(loadTools.mock.calls[1][0].tools).toEqual(['web_search']);

    expect(loadTools.mock.calls[0][0].prefetchRepositoryInstructions).toEqual(expect.any(Function));
    expect(loadTools.mock.calls[1][0].prefetchRepositoryInstructions).toBe(
      loadTools.mock.calls[0][0].prefetchRepositoryInstructions,
    );

    /* Agent's own tool survives; the broken extra is silently dropped. */
    const definedNames = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(definedNames).toContain('web_search');
    expect(definedNames).not.toContain('mcp__broken__tool');
  });

  it.each([
    ['Error', new Error('run cancelled')],
    ['string', 'run cancelled'],
  ])(
    'does not retry skill-added tools when the owning signal aborts with an %s reason',
    async (_, reason) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.tools = ['web_search'];
      const { Types } = await import('mongoose');
      const skillId = new Types.ObjectId();
      const controller = new AbortController();
      controller.abort(reason);
      loadTools.mockRejectedValue(reason);

      const getSkillByName = buildGetSkillByName(
        'cancelled-tool-skill',
        ['mcp__warehouse__query'],
        skillId,
        req.user!.id,
      );

      await expect(
        initializeAgent(
          {
            req,
            res,
            agent,
            loadTools,
            signal: controller.signal,
            endpointOption: { endpoint: EModelEndpoint.agents },
            allowedProviders: new Set([Providers.OPENAI]),
            isInitialAgent: true,
            accessibleSkillIds: [skillId],
            manualSkills: ['cancelled-tool-skill'],
          },
          { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
        ),
      ).rejects.toBe(reason);

      expect(loadTools).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retry a resource recovery failure when execute_code is skill-added', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const resourceRecoveryError = Object.assign(new Error('resource recovery required'), {
      code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      status: 409,
      statusCode: 409,
    });
    loadTools.mockRejectedValue(resourceRecoveryError);

    const getSkillByName = buildGetSkillByName(
      'code-skill',
      [Tools.execute_code],
      skillId,
      req.user!.id,
    );

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: [skillId],
          manualSkills: ['code-skill'],
        },
        { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
      ),
    ).rejects.toBe(resourceRecoveryError);

    expect(loadTools).toHaveBeenCalledTimes(1);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', Tools.execute_code]);
  });

  it('still retries when only skill-added tools expect unavailable MCP tools', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const expectedMCPError = Object.assign(new Error('expected MCP tools are unavailable'), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
      statusCode: 503,
    });
    loadTools.mockRejectedValueOnce(expectedMCPError).mockResolvedValueOnce({
      tools: [],
      toolContextMap: {},
      userMCPAuthMap: undefined,
      toolRegistry: undefined,
      toolDefinitions: [{ name: 'web_search', description: '', parameters: {} }],
      hasDeferredTools: false,
      actionsEnabled: undefined,
    });

    const getSkillByName = buildGetSkillByName(
      'mcp-skill',
      ['mcp__warehouse__query'],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['mcp-skill'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(loadTools).toHaveBeenCalledTimes(2);
    expect(loadTools.mock.calls[0][0].tools).toEqual(['web_search', 'mcp__warehouse__query']);
    expect(loadTools.mock.calls[1][0].tools).toEqual(['web_search']);
    expect(result.toolDefinitions?.map((definition) => definition.name)).toContain('web_search');
  });

  it('falls back to host-provided skill authoring tools when BOTH loadTools calls return undefined', async () => {
    /* Worst-case silent-failure path: production loaders catch errors
       and return undefined. If the agent's own tools fail to load AND
       the retry without extras also fails, loaded registry tools drop out,
       but host-provided file authoring remains available for skill access. */
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    /* Both calls (with extras + without extras) silently return undefined. */
    loadTools.mockResolvedValue(undefined);

    const getSkillByName = buildGetSkillByName(
      'broken-skill',
      ['some-tool'],
      skillId,
      req.user!.id,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        skillAuthoringAvailable: true,
        manualSkills: ['broken-skill'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    /* Two attempts (initial + retry), both undefined. Registry-backed tools
       fall away, but read/create/edit_file are registered by the initializer
       so skill authoring still works — and `skill` comes with them, so a
       skill authored in this run can still be invoked despite the empty
       catalog. */
    expect(loadTools).toHaveBeenCalledTimes(2);
    const definedNames = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(definedNames).toEqual(['read_file', 'create_file', 'edit_file', 'skill']);
  });

  it('propagates the error when loadTools fails AND there are no skill-added extras to drop', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];
    /* No skills, no extras — a thrown loadTools is the agent's own problem,
       not ours to absorb. */
    loadTools.mockRejectedValueOnce(new Error('agent tool registry corrupted'));

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          accessibleSkillIds: undefined,
        },
        db,
      ),
    ).rejects.toThrow('agent tool registry corrupted');
    expect(loadTools).toHaveBeenCalledTimes(1);
  });

  it('does not invoke loadTools twice when the agent has no tools and the skill adds none', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();

    const getSkillByName = buildGetSkillByName('plain', [], skillId, req.user!.id);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['plain'],
      },
      { ...db, listSkillsByAccess: emptyListSkillsByAccess, getSkillByName },
    );

    expect(loadTools).toHaveBeenCalledTimes(1);
    expect(loadTools.mock.calls[0][0].tools).toEqual([]);
  });
});

describe('initializeAgent — files that the messages name', () => {
  async function initializeNamed(
    params: Partial<InitializeAgentParams>,
    tools: string[],
    resendFiles = true,
  ) {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = tools;
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles,
      maxContextTokens: undefined,
      modelOptions: { model: agent.model },
    });
    const lookups = {
      getToolFilesByIds: jest.fn().mockResolvedValue([]),
      getUserCodeFiles: jest.fn().mockResolvedValue([]),
      getDeferredProvisionFiles: jest.fn().mockResolvedValue([]),
    };
    const getMessages = jest.fn().mockResolvedValue([
      { messageId: 'reply', parentMessageId: 'question', files: [] },
      { messageId: 'question', parentMessageId: null, files: [{ file_id: 'earlier' }] },
    ]);
    const { getThreadData } = jest.requireActual<typeof import('~/utils')>('~/utils');
    mockGetThreadData.mockImplementationOnce(getThreadData);
    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conversation-1',
        namedFileIds: ['named', 'earlier'],
        allowedProviders: new Set([Providers.OPENAI]),
        fileSearchAvailable: true,
        codeEnvAvailable: true,
        ...params,
      },
      { ...db, ...lookups, getMessages },
    );
    return Object.values(lookups).map(({ mock }) => mock.calls.map(([ids]) => ids));
  }

  it('looks them up for the tools with those of the branch, each once', async () => {
    const tools = [Tools.execute_code, Tools.file_search];
    const both = [['earlier', 'named']];
    await expect(initializeNamed({ parentMessageId: 'reply' }, tools)).resolves.toEqual([
      both,
      both,
      both,
    ]);
  });

  it('looks them up in a conversation that begins', async () => {
    const named = [['named', 'earlier']];
    await expect(initializeNamed({}, [Tools.execute_code])).resolves.toEqual([named, named, named]);
  });

  it('looks them up when files are not sent again', async () => {
    const [, code, deferred] = await initializeNamed({}, [Tools.execute_code], false);
    expect([code, deferred]).toEqual([[], [['named', 'earlier']]]);
  });

  it('looks up nothing for an agent without a tool that takes files', async () => {
    const [, code, deferred] = await initializeNamed({}, []);
    expect([code, deferred]).toEqual([[], []]);
  });
});

describe('initializeAgent — execute_code capability expansion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('expands execute_code into bash_tool + read_file when codeEnvAvailable=true', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );

    const names = (result.toolDefinitions ?? []).map((d) => d.name);
    expect(names).toContain('bash_tool');
    expect(names).toContain('read_file');
    expect(names).toContain('create_file');
    expect(names).toContain('edit_file');
    /* The legacy `execute_code` tool def is no longer registered by this
       path — the string stays in `agent.tools` as the capability trigger
       but never appears in the tool definitions the LLM sees. */
    expect(names).not.toContain('execute_code');
    const readFile = result.toolDefinitions?.find((d) => d.name === 'read_file');
    expect(readFile?.description).toContain('code-sandbox');
    expect(readFile?.description).not.toContain('{skillName}');
    expect(readFile?.description).not.toContain('SKILL.md');
    const createFile = result.toolDefinitions?.find((d) => d.name === 'create_file');
    expect(createFile?.description).toContain('code-execution sandbox');
    expect(createFile?.description).toContain('/mnt/data/');
    expect(createFile?.description).not.toContain('skills/');
    expect(result.skillAuthoringAvailable).toBe(false);
    expect(result.fileAuthoringToolNames).toEqual(new Set(['create_file', 'edit_file']));
  });

  it('withholds attached code tools when the conversation works without an environment', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.tool_resources = {
      [EToolResources.execute_code]: { file_ids: ['attached-code-file'] },
    };
    agent.stateful_code_sessions = true;
    agent.code_environment_id = 'personal-vm';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: {
            environments: [
              {
                id: 'personal-vm',
                name: 'Personal VM',
                type: 'attached',
                baseURL: 'https://code.example.com/v1',
              },
            ],
          },
        },
      },
    } as unknown as NonNullable<typeof req.config>;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestBody: {
          conversationId: 'conversation-1',
          codeEnvironmentMode: 'without_attached',
        },
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        statefulSessionsAvailable: true,
      },
      db,
    );

    expect(result.codeEnvAvailable).toBe(false);
    expect(result.codeExecutionContext).toEqual(
      expect.objectContaining({ executionProfile: 'default', statefulSessions: false }),
    );
    expect(result.toolDefinitions?.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(['bash_tool', 'read_file', 'create_file', 'edit_file']),
    );
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const primeCall = primeResources.mock.calls[primeResources.mock.calls.length - 1][0];
    expect(primeCall.enabledToolResources.has(EToolResources.execute_code)).toBe(false);
    expect(primeCall.tool_resources).not.toHaveProperty(EToolResources.execute_code);
    expect(loadTools).toHaveBeenLastCalledWith(
      expect.objectContaining({ attachedEnvironmentOptOut: true }),
    );
  });

  it('does not disable managed code tools for the without-attached decision', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.stateful_code_sessions = true;
    agent.code_environment_id = 'managed-code';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: {
            environments: [
              {
                id: 'managed-code',
                name: 'Managed code',
                type: 'managed',
                baseURL: 'https://code.example.com/v1',
              },
            ],
          },
        },
      },
    } as NonNullable<typeof req.config>;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestBody: {
          conversationId: 'conversation-1',
          codeEnvironmentMode: 'without_attached',
        },
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        statefulSessionsAvailable: true,
      },
      db,
    );

    expect(result.codeEnvAvailable).toBe(true);
    expect(result.toolDefinitions?.map(({ name }) => name)).toEqual(
      expect.arrayContaining(['bash_tool', 'read_file']),
    );
    expect(loadTools).toHaveBeenLastCalledWith(
      expect.objectContaining({ attachedEnvironmentOptOut: false }),
    );
  });

  it('honors without-attached when the configured environment is no longer visible', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.stateful_code_sessions = true;
    agent.code_environment_id = 'revoked-vm';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: { environments: [] },
        },
      },
    } as unknown as NonNullable<typeof req.config>;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestBody: {
          conversationId: 'conversation-1',
          codeEnvironmentMode: 'without_attached',
        },
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        statefulSessionsAvailable: true,
      },
      db,
    );

    expect(result.codeEnvAvailable).toBe(false);
    expect(result.toolDefinitions?.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(['bash_tool', 'read_file', 'create_file', 'edit_file']),
    );
  });

  it('keeps an implicit managed stateful route enabled during attached opt-out', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.stateful_code_sessions = true;
    delete agent.code_environment_id;
    process.env.CODE_ENVIRONMENT_DECISION_VERSION = '1';
    process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'https://stateful-code.example.com/v1/';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: { environments: [] },
        },
      },
    } as unknown as NonNullable<typeof req.config>;

    try {
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestBody: {
            conversationId: 'conversation-1',
            codeEnvironmentMode: 'without_attached',
          },
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: false,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );

      expect(result.codeEnvAvailable).toBe(true);
      expect(result.statefulCodeSessions).toBe(true);
      expect(result.toolDefinitions?.map(({ name }) => name)).toEqual(
        expect.arrayContaining(['bash_tool', 'read_file']),
      );
    } finally {
      delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
      delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
    }
  });

  it('honors attached opt-out when no implicit managed route is deployed', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.stateful_code_sessions = true;
    delete agent.code_environment_id;
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: { environments: [] },
        },
      },
    } as unknown as NonNullable<typeof req.config>;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestBody: {
          conversationId: 'conversation-1',
          codeEnvironmentMode: 'without_attached',
        },
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: false,
        codeEnvAvailable: true,
        statefulSessionsAvailable: true,
      },
      db,
    );

    expect(result.codeEnvAvailable).toBe(false);
    expect(result.statefulCodeSessions).toBe(false);
    expect(result.toolDefinitions?.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(['bash_tool', 'read_file']),
    );
  });

  it('keeps legacy opt-out classification when the deployment opts out of the protocol', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.stateful_code_sessions = true;
    delete agent.code_environment_id;
    process.env.CODE_ENVIRONMENT_DECISION_VERSION = '0';
    process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'https://stateful-code.example.com/v1/';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: { environments: [] },
        },
      },
    } as unknown as NonNullable<typeof req.config>;

    try {
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          requestBody: {
            conversationId: 'conversation-1',
            codeEnvironmentMode: 'without_attached',
          },
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: false,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );

      expect(result.codeEnvAvailable).toBe(false);
      expect(result.statefulCodeSessions).toBe(false);
    } finally {
      delete process.env.CODE_ENVIRONMENT_DECISION_VERSION;
      delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
    }
  });

  it('routes code-file priming through the stateful profile before tools load', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];
    agent.stateful_code_sessions = true;
    agent.stateful_code_environment = 'agent-user';
    process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'https://stateful-code.example.com/v1/';

    try {
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );

      expect(loadTools).toHaveBeenCalledWith(
        expect.objectContaining({
          codeExecutionContext: expect.objectContaining({
            baseUrl: 'https://stateful-code.example.com/v1',
            executionProfile: 'stateful',
            statefulSessions: true,
          }),
        }),
      );
      expect(result.codeExecutionContext).toEqual(
        expect.objectContaining({
          baseUrl: 'https://stateful-code.example.com/v1',
          executionProfile: 'stateful',
        }),
      );
    } finally {
      delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
    }
  });

  it('routes a restored machine selection before file priming and tool discovery', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];
    agent.stateful_code_sessions = true;
    agent.code_environment_id = 'application-vm';
    agent.code_environment_ids = ['runtime-vm'];
    req.config = {
      endpoints: {
        agents: {
          statefulCodeSessions: {
            allowEnvironmentSelection: true,
            environments: ['application-vm', 'runtime-vm'].map((id) => ({
              id,
              name: id,
              type: 'attached',
              owner: 'deployment',
              baseURL: `https://${id}.example.com/v1`,
              workerId: `worker-${id}`,
            })),
          },
        },
      },
    } as NonNullable<typeof req.config>;
    req.resolvedConversation = {
      conversationId: 'chat-runtime',
      codeWorkspaces: [
        { environmentId: 'application-vm', workspaceId: 'primary' },
        { environmentId: 'runtime-vm', workspaceId: 'primary', agentIds: [agent.id] },
      ],
    };
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'chat-runtime',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        statefulSessionsAvailable: true,
        requestBody: {
          codeWorkspaces: [{ environmentId: 'application-vm', workspaceId: 'primary' }],
        },
      },
      db,
    );
    expect(loadTools).toHaveBeenCalledWith(
      expect.objectContaining({
        codeExecutionContext: expect.objectContaining({
          environmentId: 'runtime-vm',
          baseUrl: 'https://runtime-vm.example.com/v1',
          bridgeWorkerId: 'worker-runtime-vm',
        }),
      }),
    );
    expect(result.codeExecutionContext?.environmentId).toBe('runtime-vm');
    expect(agent.code_environment_id).toBe('application-vm');
    /* The liveness probe inside priming authenticates to this route the way its uploads
     * do, which needs the request to mint from and the route's worker to bind to. */
    expect(primeResources).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        codeBaseUrl: 'https://runtime-vm.example.com/v1',
        codeExecutionProfile: 'stateful',
        codeBridgeWorkerId: 'worker-runtime-vm',
      }),
    );
  });

  it.each([false, true])(
    'uses the validated attached workspace operation ceiling: protectedEdit=%s',
    async (protectedEdit) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.tools = ['execute_code'];
      agent.stateful_code_sessions = true;
      agent.code_environment_id = 'personal-vm';
      req.config = {
        endpoints: {
          [EModelEndpoint.agents]: {
            statefulCodeSessions: {
              environments: [
                {
                  id: 'personal-vm',
                  name: 'Personal VM',
                  type: 'attached',
                  baseURL: 'https://code.example.com/v1',
                  owner: 'deployment',
                  workerId: 'worker-a',
                  configSchema: {
                    limits: { maxCommandTimeoutMs: 120_000 },
                  },
                },
              ],
            },
          },
        },
      } as NonNullable<typeof req.config>;
      if (protectedEdit)
        req.config.filters = {
          files: {
            pii: {
              customPatterns: [{ id: 'test', label: 'test', regex: 'secret' }],
              fields: ['content'],
            },
          },
        };
      const codeExecutionContext: CodeExecutionContext = {
        baseUrl: 'https://code.example.com/v1',
        codeSessionKey: 'execute_code:stateful:route:session',
        executionProfile: 'stateful',
        statefulSessions: true,
        environmentId: 'personal-vm',
        environmentType: 'attached',
        bridgeWorkerId: 'worker-a',
        codeEnvironmentConfigSchema: {
          limits: { maxCommandTimeoutMs: 120_000 },
        },
        codeWorkspace: {
          environmentId: 'personal-vm',
          workspaceId: 'project-a',
          operations: ['read_file', 'list_files', 'execute_command'],
          environment: { fingerprint: 'a'.repeat(64), repo: 'owner/project', actions: ['check'] },
          linkedWorktrees: true,
        },
      };
      if (protectedEdit) codeExecutionContext.codeWorkspace!.operations.push('edit_file');
      loadTools.mockResolvedValue({
        tools: [],
        toolContextMap: {},
        dynamicToolContextMap: {},
        toolDefinitions: [],
        hasDeferredTools: false,
        codeExecutionContext,
      });

      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );

      expect(result.codeExecutionContext).toBe(codeExecutionContext);
      expect(result.toolDefinitions?.map(({ name }) => name).sort()).toEqual([
        'bash_tool',
        'list_workspace_files',
        'read_file',
      ]);
      const bashTool = result.toolDefinitions?.find(({ name }) => name === 'bash_tool');
      expect(bashTool?.parameters).toMatchObject({
        properties: { environmentAction: { enum: ['check'] } },
        required: [],
      });
      expect(bashTool?.description).toContain('owner/project');
      expect(
        (bashTool?.parameters as { properties?: { timeoutMs?: { maximum?: number } } })?.properties
          ?.timeoutMs?.maximum,
      ).toBe(120_000);
      expect(
        (bashTool?.parameters as { properties?: { cwd?: { description?: string } } })?.properties
          ?.cwd?.description,
      ).toContain('.worktrees/<name>');
    },
  );

  it.each([
    { name: 'an outdated computer', secrets: ['SHOP_TOKEN'], unusable: true, hint: true },
    {
      name: 'secrets the operator turned off',
      secrets: ['SHOP_TOKEN'],
      workspaces: { allowCheckoutSelection: false, commandSecrets: false },
      unusable: true,
      hint: false,
    },
    { name: 'an agent without secrets', secrets: [], unusable: false, hint: false },
  ])(
    'tells the model about an update only where one can help: $name',
    async ({ secrets, workspaces, unusable, hint }) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.tools = ['execute_code'];
      agent.stateful_code_sessions = true;
      agent.code_environment_id = 'personal-vm';
      const baseURL = 'https://code.example.com/v1';
      req.config = {
        endpoints: {
          [EModelEndpoint.agents]: {
            statefulCodeSessions: {
              environments: [
                {
                  id: 'personal-vm',
                  name: 'Personal VM',
                  type: 'attached',
                  baseURL,
                  owner: 'deployment',
                  workerId: 'worker-a',
                  configSchema: { workspaces },
                },
              ],
            },
          },
        },
      } as NonNullable<typeof req.config>;
      const codeExecutionContext: CodeExecutionContext = {
        baseUrl: baseURL,
        codeSessionKey: 'execute_code:stateful:route:session',
        executionProfile: 'stateful',
        statefulSessions: true,
        environmentId: 'personal-vm',
        environmentType: 'attached',
        bridgeWorkerId: 'worker-a',
        codeEnvironmentConfigSchema: { workspaces },
        commandSecrets: secrets.map((name) => ({ name, hosts: ['api.example.com'] })),
        codeWorkspace: {
          environmentId: 'personal-vm',
          workspaceId: 'project-a',
          operations: ['read_file', 'execute_command'],
        },
      };
      loadTools.mockResolvedValue({
        tools: [],
        toolContextMap: {},
        dynamicToolContextMap: {},
        toolDefinitions: [],
        hasDeferredTools: false,
        codeExecutionContext,
      });

      const { toolDefinitions } = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );

      const description = toolDefinitions?.find(({ name }) => name === 'bash_tool')?.description;
      expect(description).toBeDefined();
      expect(description?.includes('cannot use: SHOP_TOKEN')).toBe(unusable);
      expect(description?.includes('@librechat/code@latest')).toBe(hint);
    },
  );

  it.each([
    { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' as const } },
    Object.fromEntries(
      Array.from({ length: 1025 }, (_, i) => [`${i}`, { approval_mode: 'ask' as const }]),
    ),
    Object.fromEntries(
      Array.from({ length: 129 }, (_, i) => [
        `${i}`.padEnd(256, 'é'),
        { approval_mode: 'ask' as const },
      ]),
    ),
  ])(
    'rejects legacy option-limit violations before loading tools or priming resources',
    async (tool_options) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.tool_options = tool_options;
      const primeCalls = jest.mocked(primeResources).mock.calls.length;
      await expect(
        initializeAgent(
          {
            req,
            res,
            agent,
            loadTools,
            endpointOption: { endpoint: EModelEndpoint.agents },
            allowedProviders: new Set([Providers.OPENAI]),
            isInitialAgent: true,
          },
          db,
        ),
      ).rejects.toMatchObject({ code: 'AGENT_TOOL_OPTIONS_LIMIT_EXCEEDED' });
      expect(loadTools).not.toHaveBeenCalled();
      expect(primeResources).toHaveBeenCalledTimes(primeCalls);
    },
  );

  it('rejects a stateful environment excluded by deployment policy', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];
    agent.stateful_code_sessions = true;
    agent.stateful_code_environment = 'conversation';
    req.config = {
      endpoints: {
        [EModelEndpoint.agents]: {
          statefulCodeSessions: { allowedEnvironments: ['user'] },
        },
      },
    } as NonNullable<typeof req.config>;

    let error;
    try {
      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
        },
        db,
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({
      code: ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
      message: 'Stateful code environment is not allowed by this deployment: conversation',
    });
    expect(isFatalAgentInitializationError(error)).toBe(true);
    expect(loadTools).not.toHaveBeenCalled();
  });

  it('uses an explicit stateful environment allowlist when req.config is unavailable', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];
    agent.stateful_code_sessions = true;
    agent.stateful_code_environment = 'conversation';
    req.config = undefined;

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          statefulSessionsAvailable: true,
          allowedStatefulCodeEnvironments: ['user'],
        },
        db,
      ),
    ).rejects.toMatchObject({ code: ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED });
    expect(loadTools).not.toHaveBeenCalled();
  });

  it('upgrades read_file to the skill-aware description when active skills are in scope', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const author = { toString: () => req.user?.id } as unknown as import('mongoose').Types.ObjectId;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        accessibleSkillIds: [skillId],
      },
      {
        ...db,
        listSkillsByAccess: jest.fn().mockResolvedValue({
          skills: [
            {
              _id: skillId,
              name: 'data-cleaner',
              description: 'Clean tabular data.',
              author,
            },
          ],
          has_more: false,
          after: null,
        }),
      },
    );

    const readFile = result.toolDefinitions?.find((d) => d.name === 'read_file');
    expect(readFile?.description).toContain('{skillName}/{filePath}');
    expect(readFile?.description).toContain('skills/{skillName}/');
    expect(readFile?.description).toContain('SKILL.md');
    const names = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(names).toContain('skill');
    expect(names).toContain('create_file');
    expect(names).toContain('edit_file');
  });

  it('keeps skill authoring tools hidden for read-only skill access', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const author = { toString: () => req.user?.id } as unknown as import('mongoose').Types.ObjectId;

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: false,
        accessibleSkillIds: [skillId],
        skillAuthoringAvailable: false,
      },
      {
        ...db,
        listSkillsByAccess: jest.fn().mockResolvedValue({
          skills: [
            {
              _id: skillId,
              name: 'read-only-skill',
              description: 'Read-only skill.',
              author,
            },
          ],
          has_more: false,
          after: null,
        }),
      },
    );

    const names = result.toolDefinitions?.map((d) => d.name) ?? [];
    expect(names).toContain('skill');
    expect(names).toContain('read_file');
    expect(names).not.toContain('create_file');
    expect(names).not.toContain('edit_file');
    expect(names).not.toContain('bash_tool');
    expect(result.skillAuthoringAvailable).toBe(false);
  });

  it('registers skill authoring tools for first-time skill creators', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [],
        skillAuthoringAvailable: true,
        codeEnvAvailable: false,
      },
      db,
    );

    const names = (result.toolDefinitions ?? []).map((d) => d.name);
    expect(names).toContain('create_file');
    expect(names).toContain('edit_file');
    expect(names).toContain('read_file');
    expect(names).not.toContain('bash_tool');
    const readFile = result.toolDefinitions?.find((d) => d.name === 'read_file');
    expect(readFile?.description).toContain('skills/{skillName}/');
    expect(readFile?.description).toContain('SKILL.md');
    const createFile = result.toolDefinitions?.find((d) => d.name === 'create_file');
    expect(createFile?.description).toContain('skills/');
    expect(createFile?.description).toContain('Do NOT use it for general documents');
    expect(createFile?.description).not.toContain('/mnt/data/');
    expect(result.skillAuthoringAvailable).toBe(true);
    expect(result.fileAuthoringToolNames).toEqual(new Set(['create_file', 'edit_file']));
  });

  it('does not register bash_tool + read_file when codeEnvAvailable=false', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['execute_code'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: false,
      },
      db,
    );

    const names = (result.toolDefinitions ?? []).map((d) => d.name);
    expect(names).not.toContain('bash_tool');
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('create_file');
    expect(names).not.toContain('edit_file');
  });

  it('does not register bash_tool + read_file when agent does not request execute_code', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['web_search'];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );

    const names = (result.toolDefinitions ?? []).map((d) => d.name);
    expect(names).not.toContain('bash_tool');
    expect(names).not.toContain('read_file');
    expect(names).not.toContain('create_file');
    expect(names).not.toContain('edit_file');
  });

  it('narrows codeEnvAvailable on InitializedAgent to the per-agent effective value', async () => {
    /* The admin-level `params.codeEnvAvailable` is AND-ed with
       `agent.tools.includes('execute_code')` and stored on the returned
       agent. Downstream runtime code (JS controllers, `primeInvokedSkills`)
       reads the narrowed value from the stored context so skills-only
       agents never accidentally trip sandbox-side logic. */
    const { agent, req, res, loadTools, db } = createMocks();

    // Admin cap on, agent asks for execute_code → effective true.
    agent.tools = ['execute_code'];
    const execAgent = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );
    expect(execAgent.codeEnvAvailable).toBe(true);

    // Admin cap on, agent does NOT ask for execute_code → effective false.
    agent.tools = ['web_search'];
    const skillsOnlyAgent = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );
    expect(skillsOnlyAgent.codeEnvAvailable).toBe(false);

    // Admin cap off, agent asks for execute_code → still effective false.
    agent.tools = ['execute_code'];
    const capOffAgent = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: false,
      },
      db,
    );
    expect(capOffAgent.codeEnvAvailable).toBe(false);

    // Neither → effective false.
    agent.tools = ['web_search'];
    const neitherAgent = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: false,
      },
      db,
    );
    expect(neitherAgent.codeEnvAvailable).toBe(false);
  });

  it('allows Google provider tools alongside execute_code definitions', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      overrideProvider: Providers.GOOGLE,
      model: 'gemini-3.5-flash',
    });
    agent.tools = ['execute_code'];

    /* Surface an options.tools array from the provider config — this is
       the `googleSearch` / `urlContext` built-in LLM tooling that
       Google/Vertex exposes via provider options. */
    mockGetProviderConfig.mockReturnValue({
      getOptions: jest.fn().mockResolvedValue({
        llmConfig: { model: 'gemini-3.5-flash', maxTokens: 4096 },
        tools: [{ googleSearch: {} }],
      } satisfies InitializeResultBase),
      overrideProvider: Providers.GOOGLE,
    });

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.GOOGLE]),
          isInitialAgent: true,
          codeEnvAvailable: true,
        },
        db,
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        tools: [{ googleSearch: {} }],
        model_parameters: expect.objectContaining({
          includeServerSideToolInvocations: true,
        }),
        toolDefinitions: expect.arrayContaining([
          expect.objectContaining({ name: 'bash_tool' }),
          expect.objectContaining({ name: 'read_file' }),
        ]),
      }),
    );
  });

  it('combines Google provider tools with structured external tools', async () => {
    const structuredTool = {
      name: 'weather',
      description: 'Get weather',
      schema: { type: 'object', properties: {} },
    };
    const providerTool = { googleSearch: {} };
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.GOOGLE,
      overrideProvider: Providers.GOOGLE,
      model: 'gemini-3.5-flash',
      providerTools: [providerTool],
      structuredTools: [structuredTool],
    });
    agent.tools = ['weather'];

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.GOOGLE]),
          isInitialAgent: true,
          codeEnvAvailable: false,
        },
        db,
      ),
    ).resolves.toEqual(
      expect.objectContaining({
        tools: [structuredTool, providerTool],
        model_parameters: expect.objectContaining({
          includeServerSideToolInvocations: true,
        }),
      }),
    );
  });
});

describe('initializeAgent — code-generated file thread filter (regression)', () => {
  /* Sibling-branched conversation regression. Pre-fix the priming chain
   * filtered code-generated files by `messageId IN threadMessageIds`,
   * which excluded files whose creator messageId lived on a sibling
   * branch (preserved on the File record by `processCodeOutput` for
   * provenance). The fix anchors `getCodeGeneratedFiles` on
   * `threadFileIds` instead — file_ids referenced by the thread's
   * `messages.files[]` arrays. This block locks the new contract at
   * the integration boundary: assert the right call shape, not the
   * underlying Mongo query (covered separately by
   * `data-schemas/methods/file.spec`). */

  beforeEach(() => {
    jest.clearAllMocks();
    mockExtractLibreChatParams.mockReset();
    mockGetThreadData.mockReset();
  });

  function setupExecuteCodeAgent() {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: Providers.OPENAI,
    });
    agent.tools = ['execute_code'];

    /* `resendFiles: true` is the gate that opens the thread-file
     * priming block in initialize.ts. Without it the whole
     * codeGeneratedFiles fetch is skipped. */
    mockExtractLibreChatParams.mockReturnValue({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: 'test-model' },
    });

    return { agent, req, res, loadTools, db };
  }

  it('provisions code files for a skill tool that never names execute_code', async () => {
    /**
     * `bash_tool` reads the code environment but is not an `EToolResources` key, so an
     * agent that gets it only through a skill built no provisioning state and invoked
     * the tool against an empty sandbox. Execution-time eligibility already counted it.
     */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();
    agent.tools = ['web_search'];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const getSkillByName = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'sandbox-skill',
      body: 'body of sandbox-skill',
      author: { toString: () => req.user!.id } as unknown as import('mongoose').Types.ObjectId,
      allowedTools: ['bash_tool'],
    });
    mockGetThreadData.mockReturnValue({ messageIds: ['msgN'], fileIds: ['file-1'] });
    const getCodeGeneratedFiles = jest.fn().mockResolvedValue([]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'msgN',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['sandbox-skill'],
      },
      {
        ...db,
        getCodeGeneratedFiles,
        getSkillByName,
        listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
      },
    );

    expect(getCodeGeneratedFiles).toHaveBeenCalledTimes(1);
  });

  it('passes threadFileIds (not threadMessageIds) to getCodeGeneratedFiles', async () => {
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    /* Simulate the branched scenario: parent message N is a sibling
     * regeneration. `getThreadData` walks back from N and collects
     * messageIds [N, root] plus fileIds referenced by N.files[]. */
    mockGetThreadData.mockReturnValue({
      messageIds: ['msgN', 'msgRoot'],
      fileIds: ['file-pptx-skill', 'file-output-csv'],
    });

    const getCodeGeneratedFiles = jest.fn().mockResolvedValue([]);
    const getUserCodeFiles = jest.fn().mockResolvedValue([]);
    const getMessages = jest
      .fn()
      .mockResolvedValue([{ messageId: 'msgN', parentMessageId: 'msgRoot', files: [] }]);

    const dbWithThreadCalls: InitializeAgentDbMethods = {
      ...db,
      getMessages,
      getCodeGeneratedFiles,
      getUserCodeFiles,
    };

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'msgN',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      dbWithThreadCalls,
    );

    expect(getCodeGeneratedFiles).toHaveBeenCalledTimes(1);
    expect(getCodeGeneratedFiles).toHaveBeenCalledWith(
      'conv-1',
      ['file-pptx-skill', 'file-output-csv'],
      { userId: 'user-1', tenantId: undefined },
    );
    /* Both functions now share the same primary anchor — symmetric
     * design that closes the sibling-branch hole. */
    expect(getUserCodeFiles).toHaveBeenCalledWith(['file-pptx-skill', 'file-output-csv'], {
      userId: 'user-1',
      tenantId: undefined,
    });
  });

  it('selects messages.attachments alongside messages.files (regression)', async () => {
    /* Code-execution outputs land on `messages.attachments` via
     * `processCodeOutput`; user uploads land on `messages.files`.
     * Selecting only `files` silently dropped every code-output
     * file_id from the thread walk, so the next turn's
     * `tool_resources.execute_code.file_ids` came up empty and the
     * sandbox saw `_injected_files: []`. The visible symptom: "the
     * previous file isn't persisted between executions" on a single
     * linear thread. Lock the select string so a future field
     * trim doesn't silently re-introduce the bug. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    mockGetThreadData.mockReturnValue({ messageIds: [], fileIds: [] });

    const getCodeGeneratedFiles = jest.fn().mockResolvedValue([]);
    const getUserCodeFiles = jest.fn().mockResolvedValue([]);
    const getMessages = jest.fn().mockResolvedValue([]);

    const dbWithThreadCalls: InitializeAgentDbMethods = {
      ...db,
      getMessages,
      getCodeGeneratedFiles,
      getUserCodeFiles,
    };

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'msgN',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      dbWithThreadCalls,
    );

    expect(getMessages).toHaveBeenCalledTimes(1);
    const [, selectFields] = getMessages.mock.calls[0];
    /* Asserting on a substring instead of exact equality keeps the
     * test resilient to future ordering / new fields, while still
     * catching a regression where `attachments` is dropped. */
    expect(selectFields).toMatch(/\battachments\b/);
    expect(selectFields).toMatch(/\bfiles\b/);
    expect(selectFields).toMatch(/\bmessageId\b/);
    expect(selectFields).toMatch(/\bparentMessageId\b/);
  });

  it('skips the code-generated fetch entirely when threadFileIds is empty', async () => {
    /* Empty `messages.files[]` across the thread — nothing to look up.
     * The function returns early without hitting Mongo, mirroring the
     * pre-fix behavior for empty-thread cases. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    mockGetThreadData.mockReturnValue({
      messageIds: ['msgN', 'msgRoot'],
      fileIds: [],
    });

    const getCodeGeneratedFiles = jest.fn().mockResolvedValue([]);
    const getUserCodeFiles = jest.fn().mockResolvedValue([]);
    const getMessages = jest
      .fn()
      .mockResolvedValue([{ messageId: 'msgN', parentMessageId: 'msgRoot', files: [] }]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'msgN',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getCodeGeneratedFiles, getUserCodeFiles },
    );

    expect(getCodeGeneratedFiles).toHaveBeenCalledWith('conv-1', [], {
      userId: 'user-1',
      tenantId: undefined,
    });
    /* `getUserCodeFiles` is gated on a non-empty array at the call site,
     * so it shouldn't be invoked at all. `getCodeGeneratedFiles`'s own
     * empty-guard is exercised by data-schemas tests. */
    expect(getUserCodeFiles).not.toHaveBeenCalled();
  });

  it('charges a file appearing in both sets against the allowance once', async () => {
    /* An embedded attachment still missing the active code route is hydrated for delivery
     * and returned as a provisioning candidate. Charging its bytes twice would spend an
     * allowance the request never uses and drop a different candidate that fits. */
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const shared = { file_id: 'shared', filename: 'a.csv', bytes: 400 };
    const deferredOnly = { file_id: 'deferred', filename: 'b.csv', bytes: 100 };
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    /* Delivery has admitted the shared file; deferred screening sees only new ids. */
    filterFilesByEndpointRuntimeConfig
      .mockReturnValueOnce([shared])
      .mockReturnValueOnce([deferredOnly]);
    const getDeferredProvisionFiles = jest.fn().mockResolvedValue([shared, deferredOnly]);
    const getConvoFiles = jest.fn().mockResolvedValue(['shared', 'deferred']);
    const getToolFilesByIds = jest.fn().mockResolvedValue([shared]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      {
        ...db,
        getDeferredProvisionFiles,
        getConvoFiles,
        getToolFilesByIds,
        getFiles: jest.fn().mockResolvedValue([shared, deferredOnly]),
      },
    );

    const chargedToDeferred = filterFilesByEndpointRuntimeConfig.mock.calls
      .map(([, params]) => (params as { consumedBytes?: number }).consumedBytes)
      .find((bytes) => bytes !== undefined);
    expect(chargedToDeferred).toBe(400);
    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ files: [deferredOnly], consumedBytes: 400 }),
    );

    /* The persistent screening runs inside the callback, and must see the two unique
     * files rather than three. */
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const lastCall = primeResources.mock.calls[primeResources.mock.calls.length - 1];
    const screen = lastCall?.[0].screenPersistentFiles as (files: unknown[]) => unknown[];
    filterFilesByEndpointRuntimeConfig.mockClear();
    filterFilesByEndpointRuntimeConfig.mockReturnValueOnce([]);
    screen([]);
    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ consumedBytes: 500 }),
    );
  });

  it('screens persistent agent files under the remaining size allowance and content policy', async () => {
    /* These are read inside primeResources, so the caller never sees them. Both checks it
     * applied to this turn's other files have to reach them through the callback. */
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );

    const screen = primeResources.mock.calls[0][0].screenPersistentFiles as (
      files: unknown[],
    ) => unknown[];
    expect(typeof screen).toBe('function');

    filterFilesByEndpointRuntimeConfig.mockClear();
    const persistent = [{ file_id: 'persistent-1', filename: 'notes.csv', bytes: 10 }];
    filterFilesByEndpointRuntimeConfig.mockReturnValueOnce(persistent);

    expect(screen(persistent)).toEqual(persistent);
    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ consumedBytes: expect.any(Number) }),
    );
  });

  it('drops a persistent agent file the content policy now refuses', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { assertModelBoundContent } = jest.requireMock('../../middleware/modelBoundContent') as {
      assertModelBoundContent: jest.Mock;
    };
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );

    const screen = primeResources.mock.calls[0][0].screenPersistentFiles as (
      files: unknown[],
    ) => unknown[];
    const persistent = [
      {
        file_id: 'blocked-1',
        filename: 'secrets.bin',
        bytes: 10,
        type: 'application/octet-stream',
      },
    ];
    filterFilesByEndpointRuntimeConfig.mockReturnValueOnce(persistent);
    assertModelBoundContent.mockImplementationOnce(() => {
      throw new Error('content policy');
    });

    expect(screen(persistent)).toEqual([]);
  });

  it('finds deferred files from the conversation when no anchor is supplied', async () => {
    /* The Responses API always continues via `previous_response_id` and passes a null
     * parentMessageId, and chat completions may omit it. Without an anchor there is no
     * thread walk, so the conversation's own file refs are the only available scope. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    const getMessages = jest.fn().mockResolvedValue([]);
    const getConvoFiles = jest.fn().mockResolvedValue(['convo-file-1']);
    const getDeferredProvisionFiles = jest.fn().mockResolvedValue([]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: null,
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getConvoFiles, getDeferredProvisionFiles },
    );

    expect(getMessages).not.toHaveBeenCalled();
    expect(getDeferredProvisionFiles).toHaveBeenCalledWith(
      ['convo-file-1'],
      expect.anything(),
      expect.objectContaining({ code: true }),
    );
  });

  it('takes no conversation files for a turn sent at the root', async () => {
    /* A root turn has no history: the conversation's file refs belong to sibling roots, such
     * as the first message edited or retried without its files, and must not come back. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    const getMessages = jest.fn().mockResolvedValue([]);
    const getConvoFiles = jest.fn().mockResolvedValue(['sibling-root-file']);
    const getDeferredProvisionFiles = jest.fn().mockResolvedValue([]);
    const getToolFilesByIds = jest.fn().mockResolvedValue([]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: Constants.NO_PARENT as string,
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getConvoFiles, getDeferredProvisionFiles, getToolFilesByIds },
    );

    expect(getConvoFiles).not.toHaveBeenCalled();
    expect(getMessages).not.toHaveBeenCalled();
    expect(getDeferredProvisionFiles).not.toHaveBeenCalled();
    for (const [ids] of getToolFilesByIds.mock.calls) {
      expect(ids).toEqual([]);
    }
  });

  it('keeps an anchored branch scoped to itself when it references no files', async () => {
    /* Widening an empty branch to the conversation would provision a sibling branch's
     * attachments, sending files this branch never mentioned to the Code API or RAG. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    const getMessages = jest.fn().mockResolvedValue([{ messageId: 'm1' }]);
    const getConvoFiles = jest.fn().mockResolvedValue(['sibling-branch-file']);
    const getDeferredProvisionFiles = jest.fn().mockResolvedValue([]);
    mockGetThreadData.mockReturnValueOnce({ fileIds: [] });

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'parent-1',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getConvoFiles, getDeferredProvisionFiles },
    );

    expect(getDeferredProvisionFiles).not.toHaveBeenCalled();
  });

  it('prefers the thread scope for deferred files when an anchor is supplied', async () => {
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    const getMessages = jest.fn().mockResolvedValue([{ messageId: 'm1' }]);
    const getConvoFiles = jest.fn().mockResolvedValue(['convo-file-1']);
    const getDeferredProvisionFiles = jest.fn().mockResolvedValue([]);
    mockGetThreadData.mockReturnValueOnce({ fileIds: ['thread-file-1'] });

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'parent-1',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getConvoFiles, getDeferredProvisionFiles },
    );

    expect(getDeferredProvisionFiles).toHaveBeenCalledWith(
      ['thread-file-1'],
      expect.anything(),
      expect.objectContaining({ code: true }),
    );
  });

  it('skips the thread walk when parentMessageId is an empty string', async () => {
    /* An empty anchor can never match a parent chain, so walking the
     * conversation only buys an unbounded read whose result is discarded.
     * `req.body.parentMessageId` reaches this layer unnormalized. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    const getMessages = jest.fn().mockResolvedValue([]);
    const getConvoFiles = jest.fn().mockResolvedValue([]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: '',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getMessages, getConvoFiles },
    );

    expect(getMessages).not.toHaveBeenCalled();
    expect(mockGetThreadData).not.toHaveBeenCalled();
    /* The conversation read is unconditional and must survive the guard. */
    expect(getConvoFiles).toHaveBeenCalledTimes(1);
  });

  it('dispatches the convo-file read and the thread walk concurrently', async () => {
    /* Both reads gate the model call, so serializing them costs
     * time-to-first-token on every turn. Holding BOTH unresolved is what
     * makes this fail under either ordering: whichever runs first blocks,
     * and the second is never dispatched.
     *
     * DELETE this test, do not repair it, if the thread walk ever gains a
     * data dependency on the convo file ids — serializing becomes correct. */
    const { agent, req, res, loadTools, db } = setupExecuteCodeAgent();

    let releaseConvoFiles!: (fileIds: string[]) => void;
    let releaseMessages!: (messages: Array<{ messageId: string }>) => void;
    const getConvoFiles = jest
      .fn()
      .mockReturnValue(new Promise<string[]>((resolve) => (releaseConvoFiles = resolve)));
    const getMessages = jest
      .fn()
      .mockReturnValue(
        new Promise<Array<{ messageId: string }>>((resolve) => (releaseMessages = resolve)),
      );

    const initialized = initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conv-1',
        parentMessageId: 'msgN',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      { ...db, getConvoFiles, getMessages },
    );

    /* Drain pending microtasks so the mocked chain runs up to the first
     * genuinely-pending await. */
    await new Promise((resolve) => setImmediate(resolve));

    expect(getConvoFiles).toHaveBeenCalledTimes(1);
    expect(getMessages).toHaveBeenCalledTimes(1);
    expect(getConvoFiles).toHaveBeenCalledWith('conv-1', 'user-1');
    expect(getMessages.mock.calls[0][0]).toEqual({ conversationId: 'conv-1', user: 'user-1' });

    releaseConvoFiles([]);
    releaseMessages([]);
    await initialized;
  });
});

describe('initializeAgent — run-scoped MCP tool definitions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('carries mcpAvailableTools from the loadTools result onto the initialized agent', async () => {
    /** Regression guard for the request-scoped MCP/PTC handoff: dropping this
     *  field at the destructure boundary forces per-call reinitialization
     *  downstream and can storm the MCP circuit breaker. */
    const { agent, req, res, loadTools, db } = createMocks();
    const mcpTool = 'list_tables_mcp_ClickHouse';
    const mcpAvailableTools = {
      ClickHouse: {
        [mcpTool]: {
          type: 'function' as const,
          function: {
            name: mcpTool,
            description: 'List tables',
            parameters: { type: 'object' as const, properties: {} },
          },
        },
      },
    };
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      dynamicToolContextMap: {},
      userMCPAuthMap: undefined,
      toolRegistry: undefined,
      toolDefinitions: [],
      hasDeferredTools: false,
      mcpAvailableTools,
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.mcpAvailableTools).toEqual(mcpAvailableTools);
  });

  it('retains the resolved collision audit on the initialized agent', async () => {
    /** Deferred/event-driven execution reuses this snapshot instead of
     *  repeating the merged-registry read — a transient failure there
     *  would fail-closed a tool the turn already advertised. */
    const { agent, req, res, loadTools, db } = createMocks();
    const rawServerName = 'Connector: Company';
    const accessibleNames = [rawServerName, 'plain_server'];
    (req as { config: { mcpConfig?: Record<string, unknown> } }).config = {
      mcpConfig: { [rawServerName]: {} },
    };
    agent.tools = [`search${Constants.mcp_delimiter}${rawServerName}`];
    const getAccessibleMcpServerNames = jest.fn(async () => accessibleNames);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getAccessibleMcpServerNames },
    );

    expect(result.accessibleMcpServerNames).toEqual(accessibleNames);
    expect(loadTools).toHaveBeenCalledWith(
      expect.objectContaining({ accessibleMcpServerNames: accessibleNames }),
    );
  });

  it('never runs a tool in the background that uses a secret of the agent on its server', async () => {
    const [keyed, open] = ['added', 'open'].map(
      (server) => `search${Constants.mcp_delimiter}${server}`,
    );
    const { agent, req, res, loadTools, db } = createMocks({
      loadedToolDefinitions: [{ name: keyed }, { name: open }],
    });
    agent.tools = [keyed, open];
    agent.tool_options = {
      [keyed]: { run_in_background: true },
      [open]: { run_in_background: true },
    };
    /** A server that people add in the app is not part of `mcpConfig`. */
    agent.secret_tools = [`${Constants.mcp_prefix}added`];

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        backgroundToolsAvailable: true,
      },
      db,
    );

    expect(result.backgroundToolNames).toEqual([open]);
    /** The loader reads the values that such a server lists its tools for. */
    expect(loadTools).toHaveBeenCalledWith(
      expect.objectContaining({ secret_tools: agent.secret_tools }),
    );
  });

  it('keeps valid authored limits through symbol-only server normalization and chat admission', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      structuredTools: [{ name: 'web_search' }],
      loadedToolDefinitions: [{ name: 'web_search' }],
    });
    const names = Array.from({ length: 1023 }, (_, i) => `${`${i}`.padEnd(58, 'q')}_mcp_!`);
    agent.tools = ['web_search'];
    agent.tool_options = Object.fromEntries([
      ...names.map((name) => [name, { approval_mode: 'ask' as const }]),
      ['web_search', { approval_mode: 'ask' as const }],
    ]);
    req.config!.mcpConfig = { '!': { type: 'stdio', command: 'node', args: [] } };
    db.getAccessibleMcpServerNames = jest.fn().mockResolvedValue(['!']);
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );
    expect(loadTools).toHaveBeenCalledWith(
      expect.objectContaining({
        tool_options: expect.objectContaining({
          [names[0].replace(/!$/, 'server_33')]: { approval_mode: 'ask' },
        }),
      }),
    );
    expect(
      canAgentGraphPause({ policy: { enabled: true, mode: 'bypass' }, agents: [result] }),
    ).toBe(true);
  });

  it('threads the normalized MCP request body into tool discovery', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = ['custom_tool'];
    const requestBody = {
      messageId: 'message-1',
      conversationId: 'conversation-1',
      parentMessageId: 'parent-1',
    };

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestBody,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    expect(loadTools).toHaveBeenCalledWith(expect.objectContaining({ requestBody }));
  });

  it('unions snapshot config names into the audit when the merged read omits them', async () => {
    /** The registry's merged read tolerates config-server init failures and
     *  can silently drop config-only servers — the heal audit must restore
     *  them from the request's config snapshot or a collision goes unseen
     *  while the audit still claims completeness. */
    const { agent, req, res, loadTools, db } = createMocks();
    const rawServerName = 'Connector: Company';
    (req as { config: { mcpConfig?: Record<string, unknown> } }).config = {
      mcpConfig: { [rawServerName]: {} },
    };
    agent.tools = [`search${Constants.mcp_delimiter}${rawServerName}`];
    const getAccessibleMcpServerNames = jest.fn(async () => ['db_only_server']);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getAccessibleMcpServerNames },
    );

    expect(result.accessibleMcpServerNames).toEqual(['db_only_server', rawServerName]);
  });
});

describe('initializeAgent — authorized run file snapshots', () => {
  const resourceMock = jest.requireMock('../resources') as { primeResources: jest.Mock };
  const filterMock = jest.requireMock('~/files') as {
    filterFilesByEndpointRuntimeConfig: jest.Mock;
  };
  const realResources = jest.requireActual<typeof import('../resources')>('../resources');
  const realFilters = jest.requireActual<typeof import('~/files/filter')>('~/files/filter');

  const inputFile = (overrides: Partial<TFile> = {}): TFile => ({
    file_id: 'current-pdf',
    user: 'user-1',
    filename: 'current.pdf',
    filepath: '/uploads/current.pdf',
    type: 'application/pdf',
    source: FileSources.local,
    bytes: 20,
    usage: 1,
    embedded: false,
    object: 'file',
    llmDeliveryPath: 'provider',
    metadata: { destinationChosen: false },
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resourceMock.primeResources.mockReset().mockImplementation(realResources.primeResources);
    filterMock.filterFilesByEndpointRuntimeConfig
      .mockReset()
      .mockImplementation(realFilters.filterFilesByEndpointRuntimeConfig);
  });

  afterEach(() => {
    resourceMock.primeResources
      .mockReset()
      .mockResolvedValue({ attachments: [], tool_resources: undefined });
    filterMock.filterFilesByEndpointRuntimeConfig.mockReset().mockReturnValue([]);
  });

  function setup() {
    const result = createMocks();
    result.agent.tools = [Tools.execute_code, Tools.file_search];
    result.agent.endpoint = EModelEndpoint.openAI;
    return result;
  }

  it('hydrates TXT, Office and subsequent TXT through cached production MIME policy before inspection', async () => {
    const { assertModelBoundContent } = jest.requireActual<
      typeof import('../../middleware/modelBoundContent')
    >('../../middleware/modelBoundContent');
    const officeMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const config: AppConfig = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: EImageOutputType.PNG,
      fileConfig: {
        endpoints: {
          openAI: {
            supportedMimeTypes: ['text/plain', officeMime],
            defaultLLMDeliveryPath: { fallback: 'text' as const },
          },
        },
      },
      filters: {
        messages: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
          },
        },
      },
    };
    configureFileConfigRegexEngine();
    try {
      let cachedPolicy;
      for (const type of ['text/plain', officeMime, 'text/plain']) {
        const { agent, req, loadTools, db } = setup();
        agent.tools = [];
        req.config = config;
        const file = Object.freeze(
          inputFile({
            type,
            filename: type === officeMime ? 'context.docx' : 'context.txt',
            text: 'safe extracted text',
            llmDeliveryPath: 'text',
          }),
        );
        const result = await initializeAgent(
          {
            req,
            agent,
            loadTools,
            authorizedRunFiles: [file],
            allowedProviders: new Set([Providers.OPENAI]),
          },
          db,
        );
        expect(result.requestAttachments).toHaveLength(1);
        expect(result.requestAttachments[0].text).toBe('safe extracted text');
        expect(() =>
          assertModelBoundContent({ filters: config.filters, agents: [result as never] }),
        ).not.toThrow();
        cachedPolicy ??= result.deliveryRouting.fileConfig;
        expect(result.deliveryRouting.fileConfig).toBe(cachedPolicy);
        expect(file.filepath).toBe('/uploads/current.pdf');
        expect(db.getFiles).not.toHaveBeenCalled();
        expect(db.getConvoFiles).not.toHaveBeenCalled();
        expect(db.getToolFilesByIds).not.toHaveBeenCalled();
      }
    } finally {
      setFileConfigRegexCompiler((pattern) => new RegExp(pattern));
    }
  });

  it('inspects a hydrated initialized agent with a large tool catalog without extra file reads', async () => {
    const { assertModelBoundContent } = jest.requireActual<
      typeof import('../../middleware/modelBoundContent')
    >('../../middleware/modelBoundContent');
    const loadedToolDefinitions = Array.from({ length: 67 }, (_, index) => ({
      name: `report_${index}`,
      description: 'Query a report',
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 64 }, (_, field) => [
            `field_${field}`,
            { type: 'string', description: 'A report dimension', enum: ['one', 'two'] },
          ]),
        ),
      },
    }));
    const { agent, req, loadTools, db } = createMocks({ loadedToolDefinitions });
    req.config = {
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: EImageOutputType.PNG,
      fileConfig: {
        endpoints: {
          openAI: {
            supportedMimeTypes: ['text/plain'],
            defaultLLMDeliveryPath: { fallback: 'text' },
          },
        },
      },
      filters: {
        files: {
          pii: {
            starterPatterns: [],
            fields: ['content', 'extracted_text'],
            uninspectable: 'block',
          },
        },
      },
    };
    const file = Object.freeze(
      inputFile({
        type: 'text/plain',
        filename: 'context.txt',
        text: 'safe extracted text',
        llmDeliveryPath: 'text',
      }),
    );
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        authorizedRunFiles: [file],
        allowedProviders: new Set([Providers.OPENAI]),
      },
      db,
    );
    expect(result.toolDefinitions).toHaveLength(67);
    expect(result.requestAttachments).toHaveLength(1);
    expect(() =>
      assertModelBoundContent({ filters: req.config?.filters, agents: [result as never] }),
    ).not.toThrow();
    expect(db.getFiles).not.toHaveBeenCalled();
    expect(db.getConvoFiles).not.toHaveBeenCalled();
    expect(db.getToolFilesByIds).not.toHaveBeenCalled();
    expect(file.filepath).toBe('/uploads/current.pdf');

    // Responses callers can merge definitions after initialization; the final check must see them.
    result.toolDefinitions?.push({
      name: 'caller',
      description: 'data:application/pdf;base64,c2VjcmV0',
      parameters: { type: 'object' },
    });
    expect(() =>
      assertModelBoundContent({ filters: req.config?.filters, agents: [result as never] }),
    ).toThrow('Submitted file content could not be inspected before processing.');
  });

  it.each([undefined, 'Extracted document contents'])(
    'advertises a queued file before tool execution with extracted text %p',
    async (text) => {
      const { agent, req, loadTools, db } = setup();
      if (req.config == null) throw new Error('Missing test configuration');
      req.config.fileConfig = {
        endpoints: {
          [EModelEndpoint.openAI]: {
            defaultLLMDeliveryPath: { overrides: { 'application/pdf': 'text' } },
          },
        },
      };
      loadTools.mockResolvedValue({ toolDefinitions: [{ name: Tools.execute_code }] });
      const file = inputFile({ filename: 'report.pdf', text });
      const result = await initializeAgent(
        {
          req,
          agent,
          loadTools,
          authorizedRunFiles: [file],
          allowedProviders: new Set([Providers.OPENAI]),
          codeEnvAvailable: true,
        },
        db,
      );

      expect(result.dynamicToolContextMap?.queued_code_files).toContain('/mnt/data/report.pdf');
      expect(result.dynamicToolContextMap?.queued_code_files).toContain('read or edit');
      expect(result.dynamicToolContextMap?.queued_code_files).not.toContain(file.filepath);
      expect(result.provisionState?.codeEnvDestinations?.get(file.file_id)).toBe('report.pdf');
      expect(result.provisionState?.codeEnvFiles).toHaveLength(1);
      expect(result.requestAttachments[0].llmDeliveryPath).toBe('text');
      expect(result.requestAttachments[0].text).toBe(text);
      expect(db.getConvoFiles).not.toHaveBeenCalled();
      expect(db.getToolFilesByIds).not.toHaveBeenCalled();
    },
  );

  it('does not advertise code paths when code execution is disabled', async () => {
    const { agent, req, loadTools, db } = setup();
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        authorizedRunFiles: [inputFile()],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: false,
      },
      db,
    );
    expect(result.fileConsumers?.executeCode).toBe(false);
    expect(result.dynamicToolContextMap?.queued_code_files).toBeUndefined();
  });

  it('routes spreadsheets to Code Interpreter and announces them when enabled, while keeping text extraction when off', async () => {
    const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const promotedSheet = inputFile({
      file_id: 'sheet-promoted',
      filename: 'sales.xlsx',
      type: xlsxMime,
      llmDeliveryPath: 'none',
      metadata: { destinationChosen: false },
    });
    const extractedSheet = inputFile({
      file_id: 'sheet-extracted',
      filename: 'summary.xlsx',
      type: xlsxMime,
      text: 'region,total\nwest,42',
      llmDeliveryPath: 'text',
      metadata: { destinationChosen: false },
    });

    const withCode = setup();
    withCode.agent.tools = [Tools.execute_code];
    withCode.loadTools.mockResolvedValue({ toolDefinitions: [{ name: Tools.execute_code }] });
    const enabled = await initializeAgent(
      {
        req: withCode.req,
        agent: withCode.agent,
        loadTools: withCode.loadTools,
        authorizedRunFiles: [promotedSheet, extractedSheet],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
      },
      withCode.db,
    );

    expect(enabled.requestAttachments.map((f) => f.llmDeliveryPath)).toEqual(['none', 'none']);
    expect(enabled.provisionState?.codeEnvFiles.map((f) => f.file_id)).toEqual([
      'sheet-promoted',
      'sheet-extracted',
    ]);
    expect(enabled.dynamicToolContextMap?.queued_code_files).toContain('/mnt/data/sales.xlsx');
    expect(enabled.dynamicToolContextMap?.queued_code_files).toContain('/mnt/data/summary.xlsx');

    const withoutCode = setup();
    const disabled = await initializeAgent(
      {
        req: withoutCode.req,
        agent: withoutCode.agent,
        loadTools: withoutCode.loadTools,
        authorizedRunFiles: [extractedSheet],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: false,
      },
      withoutCode.db,
    );

    expect(disabled.requestAttachments[0].llmDeliveryPath).toBe('text');
    expect(disabled.provisionState?.codeEnvFiles ?? []).toEqual([]);
    expect(disabled.dynamicToolContextMap?.queued_code_files).toBeUndefined();

    /* Uploading with Run Code enabled skips text extraction. Disabling Run Code before
     * sending that spreadsheet must fail with an actionable error instead of silently
     * delivering an empty text attachment. */
    const disabledAfterCodeUpload = setup();
    await expect(
      initializeAgent(
        {
          req: disabledAfterCodeUpload.req,
          agent: disabledAfterCodeUpload.agent,
          loadTools: disabledAfterCodeUpload.loadTools,
          authorizedRunFiles: [promotedSheet],
          allowedProviders: new Set([Providers.OPENAI]),
          codeEnvAvailable: false,
        },
        disabledAfterCodeUpload.db,
      ),
    ).rejects.toMatchObject({
      code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
      status: 400,
      message: expect.stringContaining('Enable Run Code'),
    });
  });

  it.each([undefined, 'Extracted document contents'])(
    'advertises an earlier upload after code is toggled back on with extracted text %p',
    async (text) => {
      const { agent, req, loadTools, db } = setup();
      agent.tools = [Tools.execute_code];
      const params = {
        req,
        agent,
        loadTools,
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
      };
      await initializeAgent({ ...params, authorizedRunFiles: [] }, db);

      const file = inputFile({ filename: 'report.pdf', text });
      agent.tools = [];
      const disabled = await initializeAgent({ ...params, authorizedRunFiles: [file] }, db);
      expect(disabled.fileConsumers?.executeCode).toBe(false);
      expect(disabled.dynamicToolContextMap?.queued_code_files).toBeUndefined();
      expect(disabled.provisionState?.codeEnvFiles ?? []).toEqual([]);

      agent.tools = [Tools.execute_code];
      (db.getConvoFiles as jest.Mock).mockResolvedValue([file.file_id]);
      (db.getFiles as jest.Mock).mockResolvedValue([file]);
      const getDeferredProvisionFiles = jest.fn().mockResolvedValue([file]);
      const getMessages = jest.fn().mockResolvedValue([{ messageId: 'upload-turn' }]);
      mockGetThreadData.mockReturnValueOnce({ fileIds: [file.file_id] });
      const enabled = await initializeAgent(
        { ...params, conversationId: 'conv-1', parentMessageId: 'upload-turn' },
        { ...db, getMessages, getDeferredProvisionFiles },
      );

      expect(enabled.fileConsumers?.executeCode).toBe(true);
      expect(enabled.requestAttachments).toEqual([]);
      expect(enabled.dynamicToolContextMap?.queued_code_files).toContain('/mnt/data/report.pdf');
      expect(enabled.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toEqual([
        file.file_id,
      ]);
      expect(getDeferredProvisionFiles).toHaveBeenCalledWith(
        [file.file_id],
        expect.anything(),
        expect.objectContaining({ code: true, hydrateProvisioned: true }),
      );
    },
  );

  it('advertises an unembedded attachment queued for file_search instead of the empty-state prompt', async () => {
    const { agent, req, loadTools, db } = setup();
    agent.tools = [Tools.file_search];
    loadTools.mockResolvedValue({
      toolDefinitions: [{ name: Tools.file_search }],
      dynamicToolContextMap: {
        [Tools.file_search]: formatFileSearchContext([], new Set()),
      },
    });
    const pptx = inputFile({
      file_id: 'pptx-1',
      filename: 'deck.pptx',
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      llmDeliveryPath: 'none',
      embedded: false,
    });
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        authorizedRunFiles: [pptx],
        allowedProviders: new Set([Providers.OPENAI]),
        fileSearchAvailable: true,
      },
      db,
    );

    expect(result.provisionState?.vectorDBFiles.map((entry) => entry.file_id)).toEqual(['pptx-1']);
    expect(result.dynamicToolContextMap?.[Tools.file_search]).toBe(
      '- Note: Use the file_search tool to find relevant information within:\n\t- deck.pptx (attached by user)',
    );
  });

  it('does not advertise queued search files when file_search is unavailable', async () => {
    const { agent, req, loadTools, db } = setup();
    agent.tools = [Tools.file_search];
    loadTools.mockResolvedValue({ toolDefinitions: [] });
    const pptx = inputFile({
      file_id: 'pptx-disabled',
      filename: 'deck.pptx',
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      llmDeliveryPath: 'none',
      embedded: false,
    });
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        authorizedRunFiles: [pptx],
        allowedProviders: new Set([Providers.OPENAI]),
        fileSearchAvailable: false,
      },
      db,
    );

    expect(result.fileConsumers?.fileSearch).toBe(false);
    expect(result.dynamicToolContextMap?.[Tools.file_search]).toBeUndefined();
  });

  it('reuses current inputs without reading parent history or counting their usage again', async () => {
    const { agent, req, loadTools, db } = setup();
    const file = inputFile();
    const getMessages = jest.fn();
    const getDeferredProvisionFiles = jest.fn();
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        conversationId: 'parent-conversation',
        parentMessageId: 'previous-parent-message',
        authorizedRunFiles: [file],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
        fileSearchAvailable: true,
      },
      { ...db, getMessages, getDeferredProvisionFiles },
    );
    expect(result.requestAttachments.map((entry) => entry.file_id)).toEqual([file.file_id]);
    expect(result.provisionState?.codeEnvFiles.map((entry) => entry.file_id)).toEqual([
      file.file_id,
    ]);
    expect(result.provisionState?.vectorDBFiles.map((entry) => entry.file_id)).toEqual([
      file.file_id,
    ]);
    expect(result.requestAttachments[0]).not.toBe(file);
    expect(result.provisionState?.agentScopedFileIds.size).toBe(0);
    expect(getMessages).not.toHaveBeenCalled();
    expect(getDeferredProvisionFiles).not.toHaveBeenCalled();
    expect(db.getConvoFiles).not.toHaveBeenCalled();
    expect(db.getToolFilesByIds).not.toHaveBeenCalled();
    expect(db.getFiles).not.toHaveBeenCalled();
    expect(db.recordFilesUsage).not.toHaveBeenCalled();
  });

  it('still authorizes and primes the child agent own setup files separately', async () => {
    const { agent, req, loadTools, db } = setup();
    const shared = inputFile();
    const setupFile = inputFile({
      file_id: 'child-setup',
      filename: 'setup.txt',
      type: 'text/plain',
      text: 'child setup instructions',
      llmDeliveryPath: 'text',
      context: FileContext.agents,
    });
    if (req.config == null) throw new Error('Missing test configuration');
    req.config.endpoints = { ...req.config.endpoints };
    req.config.endpoints.agents = configSchema.parse({
      version: '1.3.9',
      endpoints: { agents: { capabilities: [AgentCapabilities.context] } },
    }).endpoints?.agents;
    agent.tools?.push(EToolResources.context);
    agent.tool_resources = { context: { file_ids: [setupFile.file_id] } };
    (db.getFiles as jest.Mock).mockResolvedValue([setupFile]);
    const filterFilesByAgentAccess = jest.fn(async ({ files }: { files: TFile[] }) => files);
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        conversationId: 'parent-conversation',
        authorizedRunFiles: [shared],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
        fileSearchAvailable: true,
      },
      { ...db, filterFilesByAgentAccess },
    );
    expect(result.requestAttachments.map((entry) => entry.file_id)).toEqual([shared.file_id]);
    expect(result.agentContextAttachments.map((entry) => entry.file_id)).toEqual([
      setupFile.file_id,
    ]);
    expect(result.provisionState?.agentScopedFileIds).toEqual(new Set([setupFile.file_id]));
    expect(filterFilesByAgentAccess).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: agent.id, userId: 'user-1', files: [setupFile] }),
    );
    expect(db.getFiles).toHaveBeenCalledTimes(1);
    expect(db.getConvoFiles).not.toHaveBeenCalled();
  });

  it('treats an empty authorized snapshot as no shared inputs', async () => {
    const { agent, req, loadTools, db } = setup();
    (db.getConvoFiles as jest.Mock).mockResolvedValue(['unrelated-history']);
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        conversationId: 'parent-conversation',
        authorizedRunFiles: [],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
      },
      db,
    );
    expect(result.requestAttachments).toEqual([]);
    expect(result.provisionState).toBeUndefined();
    expect(db.getConvoFiles).not.toHaveBeenCalled();
  });

  it.each([{ user: 'foreign-user' }, { tenantId: 'foreign-tenant' }])(
    'rejects an incorrectly scoped snapshot before priming: %o',
    async (difference) => {
      const { agent, req, loadTools, db } = setup();
      await expect(
        initializeAgent(
          {
            req,
            agent,
            loadTools,
            authorizedRunFiles: [inputFile(difference)],
            allowedProviders: new Set([Providers.OPENAI]),
            codeEnvAvailable: true,
          },
          db,
        ),
      ).rejects.toThrow('authenticated owner');
      expect(resourceMock.primeResources).not.toHaveBeenCalled();
    },
  );

  it('applies the child endpoint policy to the supplied snapshot', async () => {
    const { agent, req, loadTools, db } = setup();
    if (req.config == null) throw new Error('Missing test configuration');
    req.config.fileConfig = { endpoints: { [EModelEndpoint.openAI]: { disabled: true } } };
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        authorizedRunFiles: [inputFile()],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
      },
      db,
    );
    expect(result.requestAttachments).toEqual([]);
    expect(result.provisionState).toBeUndefined();
  });

  it('checks current content policy before a shared text file reaches a child', async () => {
    const { agent, req, loadTools, db } = setup();
    if (req.config == null) throw new Error('Missing test configuration');
    req.config.filters = {
      files: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE-[A-Z]+' }],
        },
      },
    };
    await expect(
      initializeAgent(
        {
          req,
          agent,
          loadTools,
          authorizedRunFiles: [inputFile({ llmDeliveryPath: 'text', text: 'PRIVATE-SECRET' })],
          allowedProviders: new Set([Providers.OPENAI]),
          codeEnvAvailable: true,
        },
        db,
      ),
    ).rejects.toMatchObject({ code: 'content_filter_block' });
    expect(resourceMock.primeResources).not.toHaveBeenCalled();
  });

  it('returns only exact current request IDs for seeding a shared-file manifest', async () => {
    const { agent, req, loadTools, db } = setup();
    const current = inputFile();
    const historical = inputFile({ file_id: 'history-file', embedded: true });
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: true,
      modelOptions: { model: agent.model },
    });
    (db.getFiles as jest.Mock).mockResolvedValue([current, historical]);
    (db.getConvoFiles as jest.Mock).mockResolvedValue([historical.file_id]);
    (db.getToolFilesByIds as jest.Mock).mockResolvedValue([historical]);
    const result = await initializeAgent(
      {
        req,
        agent,
        loadTools,
        conversationId: 'parent-conversation',
        requestFiles: [{ file_id: current.file_id } as IMongoFile],
        allowedProviders: new Set([Providers.OPENAI]),
        codeEnvAvailable: true,
        fileSearchAvailable: true,
      },
      db,
    );
    expect(result.requestAttachments.map((entry) => entry.file_id)).toEqual([
      current.file_id,
      historical.file_id,
    ]);
    expect(result.currentRequestAttachments.map((entry) => entry.file_id)).toEqual([
      current.file_id,
    ]);
    expect(result.currentRequestAttachments[0].user).toBe('user-1');
  });
});

/**
 * Provider-native web search is gated on what the provider builder produced, not
 * on `model_parameters.web_search`: an endpoint's `defaultParams`, `customParams`
 * defaults and `addParams` reach the same switch, and `addParams` is applied last.
 */
describe('initializeAgent — provider-native web search role gate', () => {
  const OPENAI_SEARCH = { type: 'web_search' };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  const roleWithWebSearch = (use: boolean) =>
    jest.fn().mockResolvedValue({
      name: 'USER',
      permissions: { [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: use } },
    });

  const roleGatedReq = () =>
    ({ user: { id: 'user-1', role: 'USER' }, config: {} }) as unknown as ServerRequest;

  const run = async ({
    provider = Providers.OPENAI,
    providerTools = [OPENAI_SEARCH],
    getRoleByName,
    params = {},
  }: {
    provider?: Providers;
    providerTools?: unknown[];
    getRoleByName?: jest.Mock;
    params?: Partial<Parameters<typeof initializeAgent>[0]>;
  }) => {
    const { agent, res, loadTools, db } = createMocks({ provider, providerTools });
    return initializeAgent(
      {
        req: roleGatedReq(),
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([provider]),
        isInitialAgent: true,
        ...params,
      },
      { ...db, getRoleByName },
    );
  };

  it.each([
    ['OpenAI', Providers.OPENAI, OPENAI_SEARCH],
    ['Anthropic', Providers.ANTHROPIC, { type: 'web_search_20250305', name: 'web_search' }],
    ['Google', Providers.GOOGLE, { googleSearch: {} }],
  ])(
    'strips the %s native search tool when the role denies WEB_SEARCH',
    async (_label, provider, nativeTool) => {
      const result = await run({
        provider: provider as Providers,
        providerTools: [nativeTool],
        getRoleByName: roleWithWebSearch(false),
      });
      expect(result.tools).not.toContainEqual(nativeTool);
    },
  );

  it.each([
    ['OpenAI', Providers.OPENAI, OPENAI_SEARCH],
    ['Anthropic', Providers.ANTHROPIC, { type: 'web_search_20250305', name: 'web_search' }],
    ['Google', Providers.GOOGLE, { googleSearch: {} }],
  ])(
    'keeps the %s native search tool when the role grants WEB_SEARCH',
    async (_label, provider, nativeTool) => {
      const result = await run({
        provider: provider as Providers,
        providerTools: [nativeTool],
        getRoleByName: roleWithWebSearch(true),
      });
      expect(result.tools).toContainEqual(nativeTool);
    },
  );

  it.each([
    ['OpenAI', Providers.OPENAI, OPENAI_SEARCH, 'web_search'],
    [
      'Anthropic',
      Providers.ANTHROPIC,
      { type: 'web_search_20250305', name: 'web_search' },
      'web_search',
    ],
    ['Google', Providers.GOOGLE, { googleSearch: {} }, 'web_search'],
    ["Google's address reader", Providers.GOOGLE, { urlContext: {} }, 'url_context'],
  ])('leaves out the native tool of %s that a rule denies', async (_l, provider, tool, name) => {
    const req = (rules: object) =>
      ({
        ...roleGatedReq(),
        config: { endpoints: { agents: { toolApproval: { enabled: true, ...rules } } } },
      }) as unknown as ServerRequest;
    const setup = (rules: object) =>
      run({
        provider,
        providerTools: [tool],
        getRoleByName: roleWithWebSearch(true),
        params: { req: req({ mode: 'bypass', ...rules }) },
      });
    expect((await setup({ ask: [name] })).tools).toContainEqual(tool);
    expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Left out'));
    expect((await setup({ deny: [name] })).tools).not.toContainEqual(tool);
    const lines = jest
      .mocked(logger.info)
      .mock.calls.filter(([line]) => /Left out 1/.test(`${line}`));
    expect(lines).toHaveLength(1);
  });

  /** An agent that stores `web_search: false` still gets native search when its
   *  endpoint's `addParams` turns it on, so the stored value cannot short-circuit
   *  the gate. */
  it('strips endpoint-enabled search for a denied role even when the agent stores false', async () => {
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: false,
      maxContextTokens: undefined,
      modelOptions: { model: 'test-model', web_search: false },
    });

    const result = await run({ getRoleByName: roleWithWebSearch(false) });

    expect(result.tools).not.toContainEqual(OPENAI_SEARCH);
  });

  it('keeps native search when the external pipeline capability is disabled', async () => {
    const getRoleByName = roleWithWebSearch(true);
    const result = await run({
      getRoleByName,
      params: {
        req: {
          ...roleGatedReq(),
          config: { endpoints: { agents: { capabilities: [AgentCapabilities.file_search] } } },
        } as ServerRequest,
      },
    });

    expect(result.tools).toContainEqual(OPENAI_SEARCH);
    expect(getRoleByName).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('Restore the role grant'));
  });

  it('explains a blocked native request even when the caller supplies the denial', async () => {
    const result = await run({
      params: { resolveWebSearchGrant: jest.fn().mockResolvedValue(false) },
    });

    expect(result.tools).not.toContainEqual(OPENAI_SEARCH);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('removing interface.webSearch does not reset stored permissions'),
    );
  });

  it('reads no role when the built config turns no native search on', async () => {
    const getRoleByName = roleWithWebSearch(false);
    const resolveWebSearchGrant = jest.fn().mockResolvedValue(false);
    mockExtractLibreChatParams.mockReturnValueOnce({
      resendFiles: false,
      maxContextTokens: undefined,
      modelOptions: { model: 'test-model', web_search: true },
    });

    await run({ providerTools: [], getRoleByName, params: { resolveWebSearchGrant } });

    expect(getRoleByName).not.toHaveBeenCalled();
    expect(resolveWebSearchGrant).not.toHaveBeenCalled();
  });

  /** OpenRouter receives web search as `modelKwargs.plugins`, not as a tool, so
   *  the plugin alone has to trigger the gate. */
  it('strips the OpenRouter web search plugin when the role denies WEB_SEARCH', async () => {
    const { agent, res, loadTools, db } = createMocks({ provider: Providers.OPENAI });
    const llmConfig = {
      model: agent.model,
      modelKwargs: { plugins: [{ id: 'web' }, { id: 'file-parser' }] },
    };
    mockGetProviderConfig.mockReturnValue({
      getOptions: jest.fn().mockResolvedValue({ llmConfig }),
      overrideProvider: Providers.OPENAI,
    });
    const getRoleByName = roleWithWebSearch(false);

    await initializeAgent(
      {
        req: roleGatedReq(),
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getRoleByName },
    );

    expect(getRoleByName).toHaveBeenCalledTimes(1);
    expect(llmConfig.modelKwargs.plugins).toEqual([{ id: 'file-parser' }]);
  });

  /** The OpenAI-compatible and Responses routes reach the initializer with
   *  `runtime` and no `req`; their resolver joins the grants memoized on their
   *  own request, so the initializer must not read the role itself. */
  it('uses the caller resolver instead of reading the role', async () => {
    const getRoleByName = roleWithWebSearch(true);
    const resolveWebSearchGrant = jest.fn().mockResolvedValue(false);

    const result = await run({ getRoleByName, params: { resolveWebSearchGrant } });

    expect(resolveWebSearchGrant).toHaveBeenCalledTimes(1);
    expect(getRoleByName).not.toHaveBeenCalled();
    expect(result.tools).not.toContainEqual(OPENAI_SEARCH);
  });

  it('keeps native search when the caller resolver grants it', async () => {
    const resolveWebSearchGrant = jest.fn().mockResolvedValue(true);

    const result = await run({ params: { resolveWebSearchGrant } });

    expect(result.tools).toContainEqual(OPENAI_SEARCH);
  });

  it('denies native search when the caller resolver throws', async () => {
    const resolveWebSearchGrant = jest.fn().mockRejectedValue(new Error('role store down'));

    const result = await run({ params: { resolveWebSearchGrant } });

    expect(result.tools).not.toContainEqual(OPENAI_SEARCH);
  });

  it('authorizes the runtime user when the caller passes runtime and no req', async () => {
    const getRoleByName = roleWithWebSearch(false);

    const result = await run({
      getRoleByName,
      params: {
        req: undefined,
        runtime: {
          user: { id: 'user-1', role: 'USER' } as never,
          appConfig: {} as never,
          requestBody: {},
          turnStartedAt: 1000,
        },
      },
    });

    expect(getRoleByName).toHaveBeenCalledWith('USER', undefined);
    /** One read, not one per grant: without a `req` there is no per-request
     *  cache to dedupe the three permission checks. */
    expect(getRoleByName).toHaveBeenCalledTimes(1);
    expect(result.tools).not.toContainEqual(OPENAI_SEARCH);
  });

  it('applies no role gate when neither a resolver nor a role lookup is wired', async () => {
    const result = await run({});

    expect(result.tools).toContainEqual(OPENAI_SEARCH);
  });
});

describe('initializeAgent — linked instructions', () => {
  const link: AgentInstructionsPrompt = {
    source: 'native',
    groupId: 'group-1',
    selection: { type: 'production' },
  };

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  /** `ResolveLinkedInstructions` is a callable that also carries a `recordUse`
   *  method (see `../instructions/linked`); a bare `jest.fn()` has no such
   *  property, so tests build the mock the same shape the real resolver has. */
  type ResolveLinkedInstructionsMock = jest.Mock<
    ReturnType<ResolveLinkedInstructions>,
    Parameters<ResolveLinkedInstructions>
  > & { recordUse: jest.Mock };
  function makeResolveLinkedInstructions(): ResolveLinkedInstructionsMock {
    const resolve = jest.fn() as unknown as ResolveLinkedInstructionsMock;
    return Object.assign(resolve, { recordUse: jest.fn() });
  }

  const run = async ({
    agentOverrides,
    turnUsage,
    reqOverrides,
    params = {},
    loadToolsOverride,
  }: {
    turnUsage?: InitializeAgentDbMethods['turnUsage'];
    agentOverrides?: Partial<Agent>;
    reqOverrides?: Partial<ServerRequest>;
    params?: Partial<Parameters<typeof initializeAgent>[0]>;
    loadToolsOverride?: (loadTools: ReturnType<typeof createMocks>['loadTools']) => void;
  }) => {
    const { agent, req, res, loadTools, db } = createMocks({});
    Object.assign(agent, agentOverrides);
    Object.assign(req, reqOverrides);
    loadToolsOverride?.(loadTools);
    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        ...params,
      },
      { ...db, turnUsage },
    );
  };

  beforeEach(() => {
    (logger.warn as jest.Mock).mockClear?.();
  });

  it('resolves a linked agent, still applies special-vars substitution, and records exactly one usage', async () => {
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({
      status: 'resolved',
      prompt: 'Hello {{current_user}}, be concise.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    });

    const groups: string[] = [];
    const result = await run({
      turnUsage: createTurnUsage({
        enabled: true,
        user: { id: 'user-1' },
        secret: 'test',
        write: async ({ itemId }) => {
          groups.push(itemId);
        },
      }),
      agentOverrides: { instructionsPrompt: link },
      reqOverrides: { user: { id: 'user-1', name: 'Ada' } as never },
      params: { resolveLinkedInstructions },
    });
    await flush();
    expect(groups).toEqual(['group-1']);

    expect(resolveLinkedInstructions).toHaveBeenCalledWith(expect.objectContaining({ link }));
    expect(result.instructions).toBe('Hello Ada, be concise.');
    expect(result.instructionsPromptFacts).toEqual({
      source: 'native',
      groupId: 'group-1',
      promptId: 'prompt-1',
    });
    expect(resolveLinkedInstructions.recordUse).toHaveBeenCalledTimes(1);
    expect(resolveLinkedInstructions.recordUse).toHaveBeenCalledWith({
      source: 'native',
      groupId: 'group-1',
      promptId: 'prompt-1',
    });
  });

  it('falls back to empty instructions with a warning, and records no usage, when the link is unavailable', async () => {
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({ status: 'unavailable', reason: 'timeout' });

    const result = await run({
      agentOverrides: { instructionsPrompt: link, instructions: 'stale inline text' },
      params: { resolveLinkedInstructions },
    });
    await flush();

    expect(result.instructions).toBe('');
    expect(result.instructionsPromptFacts).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('group-1'));
    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('falls back to empty instructions with a warning, and records no usage, when a Langfuse link is disabled', async () => {
    const langfuseLink: AgentInstructionsPrompt = {
      source: 'langfuse',
      groupId: 'group-1',
      selection: { type: 'production' },
    };
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({ status: 'unavailable', reason: 'disabled' });

    const result = await run({
      agentOverrides: { instructionsPrompt: langfuseLink, instructions: 'stale inline text' },
      params: { resolveLinkedInstructions },
    });
    await flush();

    expect(result.instructions).toBe('');
    expect(result.instructionsPromptFacts).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('group-1'));
    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('resolves a linked Langfuse agent and records exactly one usage with version-shaped facts', async () => {
    const langfuseLink: AgentInstructionsPrompt = {
      source: 'langfuse',
      groupId: 'group-1',
      selection: { type: 'production' },
    };
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({
      status: 'resolved',
      prompt: 'Hello {{current_user}}, be concise.',
      facts: { source: 'langfuse', groupId: 'group-1', version: 3 },
    });

    const result = await run({
      agentOverrides: { instructionsPrompt: langfuseLink },
      reqOverrides: { user: { id: 'user-1', name: 'Ada' } as never },
      params: { resolveLinkedInstructions },
    });
    await flush();

    expect(resolveLinkedInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ link: langfuseLink }),
    );
    expect(result.instructions).toBe('Hello Ada, be concise.');
    expect(result.instructionsPromptFacts).toEqual({
      source: 'langfuse',
      groupId: 'group-1',
      version: 3,
    });
    expect(resolveLinkedInstructions.recordUse).toHaveBeenCalledTimes(1);
    expect(resolveLinkedInstructions.recordUse).toHaveBeenCalledWith({
      source: 'langfuse',
      groupId: 'group-1',
      version: 3,
    });
  });

  it('resolves a linked Langfuse agent normally, but records no usage, when recordLinkedPromptUsage is false (resume)', async () => {
    const langfuseLink: AgentInstructionsPrompt = {
      source: 'langfuse',
      groupId: 'group-1',
      selection: { type: 'exact', version: 3 },
    };
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({
      status: 'resolved',
      prompt: 'Fixed Langfuse instructions.',
      facts: { source: 'langfuse', groupId: 'group-1', version: 3 },
    });

    const result = await run({
      agentOverrides: { instructionsPrompt: langfuseLink },
      params: { resolveLinkedInstructions, recordLinkedPromptUsage: false },
    });
    await flush();

    expect(result.instructions).toBe('Fixed Langfuse instructions.');
    expect(resolveLinkedInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ link: langfuseLink }),
    );
    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('falls back to empty instructions with a warning when no resolver is provided', async () => {
    const result = await run({
      agentOverrides: { instructionsPrompt: link, instructions: 'stale inline text' },
    });

    expect(result.instructions).toBe('');
    expect(result.instructionsPromptFacts).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('group-1'));
  });

  it('leaves an unlinked agent unchanged, never calls the resolver, and records no usage', async () => {
    const resolveLinkedInstructions = makeResolveLinkedInstructions();

    const result = await run({
      agentOverrides: { instructions: 'Be helpful.' },
      params: { resolveLinkedInstructions },
    });
    await flush();

    expect(resolveLinkedInstructions).not.toHaveBeenCalled();
    expect(result.instructions).toBe('Be helpful.');
    expect(result.instructionsPromptFacts).toBeUndefined();
    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('resolves and initializes normally, but records no usage, when recordLinkedPromptUsage is false', async () => {
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({
      status: 'resolved',
      prompt: 'Fixed instructions.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    });

    const result = await run({
      agentOverrides: { instructionsPrompt: link },
      params: { resolveLinkedInstructions, recordLinkedPromptUsage: false },
    });
    await flush();

    expect(result.instructions).toBe('Fixed instructions.');
    expect(resolveLinkedInstructions).toHaveBeenCalledWith(expect.objectContaining({ link }));
    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('records no usage when initializeAgent throws after a successful resolution', async () => {
    const resolveLinkedInstructions = makeResolveLinkedInstructions();
    resolveLinkedInstructions.mockResolvedValue({
      status: 'resolved',
      prompt: 'Fixed instructions.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    });
    const failure = new Error('boom after resolution');

    await expect(
      run({
        agentOverrides: { instructionsPrompt: link },
        params: { resolveLinkedInstructions },
        loadToolsOverride: (loadTools) =>
          loadTools.mockResolvedValue({
            tools: [],
            toolContextMap: {},
            dynamicToolContextMap: {},
            toolDefinitions: [],
            hasDeferredTools: false,
            // Rejects well after the instructions block has resolved and set
            // `agent.instructions`, so the throw happens on the way OUT.
            repositoryInstructionSource: { load: jest.fn().mockRejectedValue(failure) },
          }),
      }),
    ).rejects.toBe(failure);
    await flush();

    expect(resolveLinkedInstructions.recordUse).not.toHaveBeenCalled();
  });

  it('does not throw when the resolver is a plain function with no recordUse (a successful init still returns normally)', async () => {
    // `resolveLinkedInstructions` is typed as a plain callable in
    // `InitializeAgentParams`; a caller-supplied function that matches the
    // type but not the real resolver's `Object.assign(resolve, { recordUse })`
    // shape must not throw after initialization has already succeeded.
    const resolveLinkedInstructions: ResolveLinkedInstructions = jest.fn().mockResolvedValue({
      status: 'resolved',
      prompt: 'Fixed instructions.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    }) as unknown as ResolveLinkedInstructions;

    const result = await run({
      agentOverrides: { instructionsPrompt: link },
      params: { resolveLinkedInstructions },
    });
    await flush();

    expect(result.instructions).toBe('Fixed instructions.');
  });

  it('does not produce an unhandled rejection when the resolution rejects before it is awaited', async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const rejection = new Error('rejected before the instructions block awaits it');
      const resolveLinkedInstructions = makeResolveLinkedInstructions();
      // Rejects on the same tick it's called — well before `initializeAgent`
      // reaches the instructions block, since that only happens after tool
      // loading (delayed below) and several other steps.
      resolveLinkedInstructions.mockImplementation(() => Promise.reject(rejection));

      await expect(
        run({
          agentOverrides: { instructionsPrompt: link },
          params: { resolveLinkedInstructions },
          loadToolsOverride: (loadTools) =>
            loadTools.mockImplementation(
              () =>
                new Promise((resolve) => {
                  setTimeout(
                    () =>
                      resolve({
                        tools: [],
                        toolContextMap: {},
                        dynamicToolContextMap: {},
                        toolDefinitions: [],
                        hasDeferredTools: false,
                      }),
                    10,
                  );
                }),
            ),
        }),
      ).rejects.toBe(rejection);

      // Give the process a turn to report an unhandled rejection, if any occurred.
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
    expect(unhandled).toEqual([]);
  });
});

describe('initializeAgent — linked instructions and the agent-definition content policy', () => {
  const link: AgentInstructionsPrompt = {
    source: 'native',
    groupId: 'group-1',
    selection: { type: 'production' },
  };
  const blockingAgentInstructionsFilters: FiltersConfig = {
    agentInstructions: {
      pii: {
        starterPatterns: [],
        customPatterns: [{ id: 'secret', label: 'secret value', regex: 'SECRET-[A-Z]+' }],
        fields: ['instructions'],
      },
    },
  };

  it('blocks a stored inline instructions field that trips the policy when there is no link', async () => {
    const { agent, req, res, loadTools, db } = createMocks({});
    agent.instructions = 'Contains SECRET-VALUE marker';
    Object.assign(req, { config: { filters: blockingAgentInstructionsFilters } });

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        db,
      ),
    ).rejects.toThrow();
  });

  it('excludes the stored inline instructions from that scan when the agent has a valid link', async () => {
    const { agent, req, res, loadTools, db } = createMocks({});
    Object.assign(agent, {
      instructionsPrompt: link,
      instructions: 'Contains SECRET-VALUE marker',
    });
    Object.assign(req, { config: { filters: blockingAgentInstructionsFilters } });
    const resolveLinkedInstructions = jest.fn().mockResolvedValue({
      status: 'resolved',
      prompt: 'Safe resolved prompt.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    });
    Object.assign(resolveLinkedInstructions, { recordUse: jest.fn() });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        resolveLinkedInstructions:
          resolveLinkedInstructions as unknown as ResolveLinkedInstructions,
      },
      db,
    );

    expect(result.instructions).toBe('Safe resolved prompt.');
  });

  it('never calls the resolver when the definition-content check rejects a field other than instructions', async () => {
    const { agent, req, res, loadTools, db } = createMocks({});
    Object.assign(agent, {
      instructionsPrompt: link,
      // The stored inline `instructions` are excluded from the scan by the
      // link (see the test above), but `description` is not — the check
      // must still run, and reject, before the resolver is ever started.
      description: 'Contains SECRET-VALUE marker',
    });
    Object.assign(req, {
      config: {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'secret', label: 'secret value', regex: 'SECRET-[A-Z]+' }],
              fields: ['description'],
            },
          },
        },
      },
    });
    const resolveLinkedInstructions = jest.fn().mockResolvedValue({
      status: 'resolved',
      prompt: 'Safe resolved prompt.',
      facts: { source: 'native', groupId: 'group-1', promptId: 'prompt-1' },
    });
    Object.assign(resolveLinkedInstructions, { recordUse: jest.fn() });

    await expect(
      initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
          resolveLinkedInstructions:
            resolveLinkedInstructions as unknown as ResolveLinkedInstructions,
        },
        db,
      ),
    ).rejects.toThrow();

    expect(resolveLinkedInstructions).not.toHaveBeenCalled();
  });
});

describe('initializeAgent tool-routed text fallback', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const routedCsv = () =>
    ({
      file_id: 'csv-file',
      filename: 'sales.csv',
      type: 'text/csv',
      text: 'region,total',
      llmDeliveryPath: 'none',
      metadata: { destinationChosen: false },
    }) as IMongoFile;

  /** A tool serves a file only once it holds it, so these carry the evidence provisioning
   *  writes: vectors for file search, a sandbox pointer for code execution. */
  const embeddedCsv = () => ({ ...routedCsv(), embedded: true }) as IMongoFile;
  const sandboxCsv = () =>
    ({
      ...routedCsv(),
      metadata: {
        destinationChosen: false,
        codeEnvRef: {
          kind: 'user',
          id: 'user_1',
          storage_session_id: 'session_1',
          file_id: 'sandbox_file_1',
        },
      },
    }) as IMongoFile;

  async function initializeWith({
    tools,
    csv,
    textFallbackWithoutTools = true,
    provider = Providers.OPENAI,
    overrideProvider,
    supportedMimeTypes,
    softFailure = false,
    fileSearchAvailable = true,
    fileContextCharLimit,
    useResponsesApi,
  }: {
    tools: string[];
    csv: IMongoFile;
    textFallbackWithoutTools?: boolean;
    provider?: string;
    overrideProvider?: string;
    supportedMimeTypes?: string[];
    softFailure?: boolean;
    fileSearchAvailable?: boolean;
    fileContextCharLimit?: number;
    useResponsesApi?: boolean;
  }) {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const { agent, req, res, loadTools, db } = createMocks({
      provider,
      overrideProvider,
      loadedToolDefinitions: tools.includes(EToolResources.file_search)
        ? [{ name: EToolResources.file_search }]
        : [],
    });
    if (useResponsesApi != null) {
      mockGetProviderConfig.mockReturnValue({
        overrideProvider: overrideProvider ?? provider,
        getOptions: jest
          .fn()
          .mockResolvedValue({ llmConfig: { model: agent.model, useResponsesApi } }),
      });
    }
    (primeResources as jest.Mock).mockImplementationOnce(async ({ attachments }) => {
      const files = await attachments;
      return {
        attachments: files,
        requestAttachments: files,
        agentContextAttachments: [],
        tool_resources: {},
      };
    });
    agent.tools = tools;
    if (softFailure) loadTools.mockResolvedValue(undefined);
    req.config = {
      fileConfig: {
        fileContextCharLimit,
        endpoints: {
          [provider]: {
            defaultLLMDeliveryPath: { overrides: { 'text/csv': 'none' } },
            textFallbackWithoutTools,
            ...(supportedMimeTypes != null && { supportedMimeTypes }),
          },
        },
      },
    } as unknown as ServerRequest['config'];
    (db.getFiles as jest.Mock).mockResolvedValueOnce([csv]);
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_config: ServerRequest['config'], { files }: { files: IMongoFile[] }) => files,
    );

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestFiles: [csv],
        codeEnvAvailable: true,
        fileSearchAvailable,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([provider]),
        isInitialAgent: true,
      },
      db,
    );
    return { result, filterFilesByEndpointRuntimeConfig };
  }

  it.each([true, false])(
    'admits Azure PDFs with the final Responses mode %s',
    async (useResponsesApi) => {
      const pdf = { ...routedCsv(), type: 'application/pdf', text: undefined };
      const { result, filterFilesByEndpointRuntimeConfig } = await initializeWith({
        tools: [],
        csv: pdf,
        provider: EModelEndpoint.azureOpenAI,
        overrideProvider: Providers.OPENAI,
        useResponsesApi,
      });
      expect(result.deliveryRouting.useResponsesApi).toBe(useResponsesApi);
      expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          files: [{ ...pdf, llmDeliveryPath: useResponsesApi ? 'provider' : 'text' }],
        }),
      );
    },
  );

  it('keeps fallback out of the prompt when file search loads and holds the file', async () => {
    const csv = embeddedCsv();
    const { result } = await initializeWith({ tools: [EToolResources.file_search], csv });
    expect(result.fileConsumers).toEqual({ executeCode: false, fileSearch: true });
    expect(result.requestAttachments).toEqual([csv]);
  });

  it('delivers fallback text when file search runs but never received the file', async () => {
    /* The plain-chat File Search toggle: the upload names no destination, so nothing files it
     * under a tool resource and the vector store stays empty. Withholding the text for the
     * toggle alone left the attachment readable by neither the model nor the tool. */
    const csv = routedCsv();
    const { result } = await initializeWith({ tools: [EToolResources.file_search], csv });
    expect(result.fileConsumers).toEqual({ executeCode: false, fileSearch: true });
    expect(result.requestAttachments).toEqual([{ ...csv, llmDeliveryPath: 'text' }]);
    expect(csv.llmDeliveryPath).toBe('none');
  });

  it('falls back after file search soft-fails and admits the returned text copy', async () => {
    const csv = routedCsv();
    const { result } = await initializeWith({
      tools: [EToolResources.file_search],
      csv,
      softFailure: true,
    });
    expect(result.fileConsumers).toEqual({ executeCode: false, fileSearch: false });
    expect(result.requestAttachments).toEqual([{ ...csv, llmDeliveryPath: 'text' }]);
    expect(csv.llmDeliveryPath).toBe('none');
  });

  it('rejects fallback text that exceeds admission after a reader soft-fails', async () => {
    await expect(
      initializeWith({
        tools: [EToolResources.file_search],
        csv: routedCsv(),
        softFailure: true,
        fileContextCharLimit: 3,
      }),
    ).rejects.toMatchObject({ name: 'AgentAttachmentLimitError' });
  });

  it('hands endpoint filtering a text copy when the agent runs no tool that can read the file', async () => {
    const csv = routedCsv();

    const { result, filterFilesByEndpointRuntimeConfig } = await initializeWith({ tools: [], csv });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [{ ...csv, llmDeliveryPath: 'text' }] }),
    );
    expect(result.fileConsumers).toEqual({ executeCode: false, fileSearch: false });
    expect(csv.llmDeliveryPath).toBe('none');
  });

  it('hands endpoint filtering the provider route a tool-routed file takes on this turn', async () => {
    /* Admission reads the route, so a record left for tools that this endpoint sends to the
     * provider must reach filtering, limits and inspection as a provider file. */
    const image = {
      file_id: 'image-file',
      filename: 'chart.png',
      type: 'image/png',
      llmDeliveryPath: 'none',
      metadata: { destinationChosen: false },
    } as IMongoFile;

    const { filterFilesByEndpointRuntimeConfig } = await initializeWith({
      tools: [],
      csv: image,
    });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [{ ...image, llmDeliveryPath: 'provider' }] }),
    );
    expect(image.llmDeliveryPath).toBe('none');
  });

  it('keeps media a custom endpoint opted into on its provider route before the provider swap', async () => {
    /* The encoders send OpenAI-format media to a custom endpoint that lists the type, so the
     * route has to read that endpoint's dialect from config, not the name still in `provider`. */
    const video = {
      file_id: 'video-file',
      filename: 'clip.mp4',
      type: 'video/mp4',
      llmDeliveryPath: 'provider',
      metadata: { destinationChosen: false },
    } as IMongoFile;

    const { filterFilesByEndpointRuntimeConfig } = await initializeWith({
      tools: [],
      csv: video,
      provider: 'MyGateway',
      overrideProvider: Providers.OPENAI,
      supportedMimeTypes: ['video/mp4'],
    });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [video] }),
    );
  });

  it('resolves a custom endpoint agent under the endpoint its upload was routed by', async () => {
    /* Uploads resolve the agent's saved provider, which for a custom endpoint is its name.
     * Initialization later swaps the provider for the backing client, so an opt-in set only
     * on the custom endpoint must still be read under that name, here and after the swap. */
    const csv = routedCsv();

    const { result, filterFilesByEndpointRuntimeConfig } = await initializeWith({
      tools: [],
      csv,
      provider: 'MyGateway',
      overrideProvider: Providers.OPENAI,
    });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [{ ...csv, llmDeliveryPath: 'text' }] }),
    );
    expect(result.provider).toBe(Providers.OPENAI);
    expect(result.endpoint).toBe('MyGateway');
  });

  it('leaves the file on its tool route where the endpoint has not enabled the fallback', async () => {
    const csv = routedCsv();

    const { filterFilesByEndpointRuntimeConfig } = await initializeWith({
      tools: [],
      csv,
      textFallbackWithoutTools: false,
    });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [csv] }),
    );
  });

  it('leaves the file to Run Code when the sandbox already holds it', async () => {
    const csv = sandboxCsv();

    const { result, filterFilesByEndpointRuntimeConfig } = await initializeWith({
      tools: [EToolResources.execute_code],
      csv,
    });

    expect(filterFilesByEndpointRuntimeConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ files: [csv] }),
    );
    expect(result.fileConsumers).toEqual({ executeCode: true, fileSearch: false });
  });
});

describe('initializeAgent turn delivery routing', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('settles the routing once, after the provider swap and the Responses API decision', async () => {
    const { agent, req, res, loadTools, db } = createMocks({ provider: 'MyClaude' });
    req.config = {
      fileConfig: { endpoints: { MyClaude: { supportedMimeTypes: ['video/mp4'] } } },
      endpoints: { custom: [{ name: 'MyClaude', provider: 'anthropic' }] },
    } as unknown as ServerRequest['config'];
    mockGetProviderConfig.mockReturnValue({
      overrideProvider: Providers.ANTHROPIC,
      getOptions: jest
        .fn()
        .mockResolvedValue({ llmConfig: { model: 'test-model', useResponsesApi: true } }),
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set(['MyClaude']),
        isInitialAgent: true,
      },
      db,
    );

    expect(result.provider).toBe(Providers.ANTHROPIC);
    expect(result.deliveryRouting).toMatchObject({
      endpoint: 'MyClaude',
      endpointProvider: 'anthropic',
      useResponsesApi: true,
      sttConfigured: false,
    });
    expect(result.deliveryRouting.endpointConfig.supportedMimeTypes).toEqual([/video\/mp4/]);
  });

  it('resolves the provider and its options before any attachment is loaded', async () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const { agent, req, res, loadTools, db } = createMocks();
    const getOptions = jest.fn().mockResolvedValue({ llmConfig: { model: 'test-model' } });
    mockGetProviderConfig.mockReturnValue({ overrideProvider: Providers.OPENAI, getOptions });
    const file = {
      file_id: 'file-1',
      filename: 'notes.txt',
      type: 'text/plain',
      bytes: 10,
      text: 'notes',
      llmDeliveryPath: 'text',
    } as IMongoFile;
    (db.getFiles as jest.Mock).mockResolvedValueOnce([file]);
    filterFilesByEndpointRuntimeConfig.mockImplementationOnce(
      (_config: ServerRequest['config'], { files }: { files: IMongoFile[] }) => files,
    );

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestFiles: [file],
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );

    const [optionsOrder] = getOptions.mock.invocationCallOrder;
    const [filesOrder] = (db.getFiles as jest.Mock).mock.invocationCallOrder;
    const [toolsOrder] = loadTools.mock.invocationCallOrder;
    expect(optionsOrder).toBeLessThan(filesOrder);
    expect(filesOrder).toBeLessThan(toolsOrder);
  });
});

describe('initializeAgent — inference trust boundary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([true, false])(
    'projects saved settings and request overrides (initial: %s)',
    async (isInitialAgent) => {
      const { agent, req, res, loadTools, db } = createMocks({
        provider: Providers.OPENAI,
        model: 'gpt-4o-mini',
      });
      Object.assign(agent.model_parameters, {
        temperature: 0.2,
        apiKey: 'untrusted-secret',
        modelKwargs: { model: 'gpt-4o', service_tier: 'flex' },
        configuration: { baseURL: 'https://unchecked.invalid' },
        callbacks: ['not-user-configurable'],
        fallbacks: [{ provider: 'openAI', clientOptions: { model: 'gpt-4o' } }],
        unknownConstructorField: true,
      });
      mockExtractLibreChatParams.mockImplementation(realUtils.extractLibreChatParams);

      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: {
            endpoint: EModelEndpoint.agents,
            model_parameters: { temperature: 0.4, modelKwargs: { model: 'gpt-4o' } },
          },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent,
        },
        db,
      );

      const { results } = mockGetProviderConfig.mock;
      const { getOptions } = results[results.length - 1].value;
      expect(getOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          model_parameters: {
            model: 'gpt-4o-mini',
            temperature: isInitialAgent ? 0.4 : 0.2,
          },
        }),
      );
    },
  );

  it.each(['custom', 'anthropic', 'google'])(
    'retains canonical settings and endpoint identity for same-agent memory reentry (%s)',
    async (mode) => {
      const { agent, req, res, loadTools, db } = createMocks({
        provider: 'Gateway',
        overrideProvider: Providers.OPENAI,
        model: 'permitted',
      });
      Object.assign(agent.model_parameters, { min_p: 0.7, modelKwargs: { min_p: 0.9 } });
      const getOptions = jest
        .fn()
        .mockImplementation(async ({ model_parameters, inferenceParameters }) => ({
          llmConfig: {
            model: model_parameters.model,
            apiKey: 'trusted-key',
            modelKwargs: { min_p: inferenceParameters?.min_p ?? 0.1 },
          },
          configOptions: { baseURL: 'https://trusted.invalid' },
        }));
      mockGetProviderConfig.mockImplementation(({ provider }) => {
        if (provider !== 'Gateway') throw new Error('Lost original endpoint identity');
        return {
          getOptions,
          overrideProvider: Providers.OPENAI,
          customEndpointConfig: {
            customParams: {
              defaultParamsEndpoint: mode,
              paramDefinitions: [
                { key: 'min_p', type: 'number', default: 0.1, range: { min: 0, max: 1 } },
              ],
            },
          },
        };
      });
      mockExtractLibreChatParams.mockImplementation(realUtils.extractLibreChatParams);
      const params = {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI, 'Gateway']),
        isInitialAgent: true,
      };
      const main = await initializeAgent(params, db);
      const mainConfig = main.model_parameters;
      expect(mainConfig).toMatchObject({ modelKwargs: { min_p: 0.7 } });
      for (let attempt = 0; attempt < 3; attempt++) {
        const memory = await initializeAgent(
          { ...params, agent: { ...main }, isInitialAgent: false },
          db,
        );
        expect(memory.model_parameters).toMatchObject({ modelKwargs: { min_p: 0.7 } });
        expect(memory).not.toBe(main);
        expect(main.model_parameters).toBe(mainConfig);
        expect(getOptions).toHaveBeenLastCalledWith(
          expect.objectContaining({
            endpoint: 'Gateway',
            model_parameters: { model: 'permitted' },
            inferenceParameters: { min_p: 0.7 },
          }),
        );
      }
      await expect(
        initializeAgent(
          {
            ...params,
            agent: main,
            allowedProviders: new Set([Providers.OPENAI]),
            isInitialAgent: false,
          },
          db,
        ),
      ).rejects.toThrow('invalid_agent_provider');
    },
  );

  it('uses the trusted URL profile before projecting saved and request caching controls', async () => {
    const key = 'TEST_INFERENCE_GATEWAY_URL';
    const previous = process.env[key];
    process.env[key] = 'https://openrouter.ai/api/v1';
    try {
      const { agent, req, res, loadTools, db } = createMocks({
        provider: 'Gateway',
        overrideProvider: Providers.OPENAI,
        model: 'permitted',
      });
      Object.assign(agent.model_parameters, { promptCache: false, promptCacheTtl: '1h' });
      const endpoint = {
        name: 'Gateway',
        apiKey: 'synthetic-key',
        baseURL: '${TEST_INFERENCE_GATEWAY_URL}',
        models: { default: ['permitted'], fetch: false },
      };
      if (req.config == null) throw new Error('Expected the request configuration fixture');
      req.config.endpoints = { custom: [endpoint] };
      const getOptions = jest
        .fn()
        .mockResolvedValue({ llmConfig: { model: 'permitted', promptCache: false } });
      mockGetProviderConfig.mockReturnValue({
        getOptions,
        overrideProvider: Providers.OPENAI,
        customEndpointConfig: endpoint,
      });
      mockExtractLibreChatParams.mockImplementation(realUtils.extractLibreChatParams);
      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI, 'Gateway']),
          isInitialAgent: true,
        },
        db,
      );
      expect(getOptions).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: 'Gateway',
          model_parameters: { model: 'permitted', promptCache: false, promptCacheTtl: '1h' },
        }),
      );
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it('constructs custom request kwargs only from administrator-declared inference values', async () => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: 'Gateway',
      overrideProvider: Providers.OPENAI,
      model: 'permitted',
    });
    Object.assign(agent.model_parameters, { min_p: 0.1, modelKwargs: { model: 'restricted' } });
    const getOptions = jest.fn().mockResolvedValue({
      llmConfig: {
        model: 'permitted',
        apiKey: 'trusted-key',
        configuration: { baseURL: 'https://trusted.invalid' },
        modelKwargs: { seed: 7 },
      },
    });
    mockGetProviderConfig.mockReturnValue({
      getOptions,
      overrideProvider: Providers.OPENAI,
      customEndpointConfig: {
        customParams: {
          defaultParamsEndpoint: 'custom',
          paramDefinitions: [{ key: 'min_p', type: 'number', range: { min: 0, max: 1 } }],
        },
      },
    });
    mockExtractLibreChatParams.mockImplementation(realUtils.extractLibreChatParams);
    const initialized = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI, 'Gateway']),
        isInitialAgent: true,
      },
      db,
    );

    expect(getOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        model_parameters: { model: 'permitted' },
        inferenceParameters: { min_p: 0.1 },
      }),
    );
    expect(initialized.model_parameters).toMatchObject({
      model: 'permitted',
      apiKey: 'trusted-key',
      configuration: { baseURL: 'https://trusted.invalid' },
      modelKwargs: { seed: 7 },
    });
  });
});

describe('initializeAgent — deferred system tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /** A loader result shaped like the definitions-only tool loader's. */
  function mockDeferrableLoad(
    loadTools: ReturnType<typeof createMocks>['loadTools'],
    deferredToolsEnabled: boolean,
  ) {
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => {
      const loaded = tools
        .filter((name) => name === Tools.web_search || name === Tools.file_search)
        .map((name) => ({ name, description: `${name} tool`, parameters: { type: 'object' } }));
      return {
        tools: [],
        toolContextMap: {},
        userMCPAuthMap: undefined,
        toolRegistry: new Map(
          loaded.map((def) => [def.name, { name: def.name, allowed_callers: ['direct'] }]),
        ),
        toolDefinitions: loaded,
        hasDeferredTools: false,
        deferredToolsEnabled,
      };
    });
  }

  async function initialize(
    toolOptions: Agent['tool_options'],
    deferredToolsEnabled = true,
  ): Promise<Awaited<ReturnType<typeof initializeAgent>>> {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.web_search, Tools.file_search, Tools.execute_code];
    agent.tool_options = toolOptions;
    mockDeferrableLoad(loadTools, deferredToolsEnabled);
    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );
  }

  const deferred = (result: Awaited<ReturnType<typeof initializeAgent>>): string[] =>
    (result.toolDefinitions ?? []).filter((d) => d.defer_loading === true).map((d) => d.name);

  it('defers search and code-execution tools registered during initialization', async () => {
    const result = await initialize({ '*': { defer_loading: true } });

    expect(deferred(result)).toEqual(
      expect.arrayContaining(['web_search', 'file_search', 'bash_tool', 'read_file']),
    );
    expect(result.hasDeferredTools).toBe(true);
    const names = (result.toolDefinitions ?? []).map((d) => d.name);
    expect(names.filter((name) => name === 'tool_search')).toHaveLength(1);
    for (const def of result.toolDefinitions ?? []) {
      if (def.defer_loading === true) {
        expect(result.toolRegistry?.get(def.name)).toBe(def);
      }
    }
  });

  it('defers only the tools a capability marker registered', async () => {
    const result = await initialize({
      '*': { defer_loading: false },
      execute_code: { defer_loading: true },
    });
    const names = deferred(result);
    expect(names).toEqual(expect.arrayContaining(['bash_tool', 'read_file']));
    expect(names).not.toContain('web_search');
    expect(names).not.toContain('file_search');
  });

  it('defers nothing when the deferred_tools capability is off', async () => {
    const result = await initialize({ '*': { defer_loading: true } }, false);
    expect(deferred(result)).toEqual([]);
    expect(result.hasDeferredTools).toBe(false);
    expect((result.toolDefinitions ?? []).map((d) => d.name)).not.toContain('tool_search');
  });
});

describe('initializeAgent — MCP sign-in tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function initialize(
    mcpSignIns: MCPSignIn[] | undefined,
    toolOptions?: Agent['tool_options'],
    target?: { provider: Providers; model: string },
  ): Promise<Awaited<ReturnType<typeof initializeAgent>>> {
    const { agent, req, res, loadTools, db } = createMocks(target);
    agent.tools = [Tools.web_search, 'read_mcp_Notes'];
    agent.tool_options = toolOptions;
    const loaded = { name: Tools.web_search, description: 'Search', parameters: {} };
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      userMCPAuthMap: undefined,
      toolRegistry: new Map([[loaded.name, { ...loaded, allowed_callers: ['direct'] }]]),
      toolDefinitions: [loaded],
      hasDeferredTools: false,
      deferredToolsEnabled: true,
      mcpSignIns,
    });
    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI, Providers.BEDROCK]),
        isInitialAgent: true,
      },
      db,
    );
  }

  it('leaves the definitions byte for byte alone when every server loaded', async () => {
    const before = await initialize(undefined);
    const after = await initialize([]);
    expect(JSON.stringify(after.toolDefinitions)).toBe(JSON.stringify(before.toolDefinitions));
    expect([...(after.toolRegistry?.keys() ?? [])]).toEqual([
      ...(before.toolRegistry?.keys() ?? []),
    ]);
  });

  it('appends one tool per server, after every definition the agent already had', async () => {
    const before = (await initialize(undefined)).toolDefinitions ?? [];
    const result = await initialize([{ serverName: 'Notes' }]);
    const after = result.toolDefinitions ?? [];
    expect(JSON.stringify(after.slice(0, -1))).toBe(JSON.stringify(before));
    expect(after[after.length - 1].name).toBe('sign_in_mcp_Notes');
    expect(result.toolRegistry?.get('sign_in_mcp_Notes')).toBe(after[after.length - 1]);
  });

  it('never defers the tool itself, and defers the tools it adds as the agent asks', async () => {
    const added: LCTool = { name: 'read_mcp_Notes', description: 'Read a note' };
    const result = await initialize(
      [
        {
          serverName: 'Notes',
          attended: {
            signIn: async () => 'signed_in',
            reload: async () => ({
              toolDefinitions: [added],
              toolRegistry: new Map([[added.name, added]]),
            }),
          },
        },
      ],
      { '*': { defer_loading: true } },
    );
    const signIn = result.toolDefinitions?.find(({ name }) => name === 'sign_in_mcp_Notes');
    expect(signIn?.defer_loading).toBeUndefined();

    const { toolAdditions } = await getMCPSignInRunner(signIn)!.run({ toolCallId: 'call-1' });
    expect(toolAdditions).toEqual([
      expect.objectContaining({ name: 'read_mcp_Notes', defer_loading: true }),
    ]);
  });

  it.each([
    ['openai.gpt-oss-120b-1:0', 10000],
    ['anthropic.claude-opus-5-5', 50000],
  ])('fits the schemas of added tools to %s', async (model, maxLength) => {
    const added: LCTool = {
      name: 'read_mcp_Notes',
      parameters: { type: 'object', properties: { text: { type: 'string', maxLength: 50000 } } },
    };
    const result = await initialize(
      [
        {
          serverName: 'Notes',
          attended: {
            signIn: async () => 'signed_in',
            reload: async () => ({
              toolDefinitions: [added],
              toolRegistry: new Map([[added.name, added]]),
            }),
          },
        },
      ],
      undefined,
      { provider: Providers.BEDROCK, model },
    );
    const signIn = result.toolDefinitions?.find(({ name }) => name === 'sign_in_mcp_Notes');
    const { toolAdditions } = await getMCPSignInRunner(signIn)!.run({ toolCallId: 'call-1' });
    expect(toolAdditions?.[0].parameters?.properties?.text).toEqual({ type: 'string', maxLength });
    expect(result.toolRegistry?.get(added.name)).toBe(added);
  });
});

describe('initializeAgent — agent_builder marker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  async function initialize(
    toolOptions: Agent['tool_options'],
    agentBuilderEnabled: boolean,
    options: { builder?: unknown; agentsCreate?: boolean; toolApproval?: unknown } = {},
  ): Promise<Awaited<ReturnType<typeof initializeAgent>>> {
    const { agent, req, res, loadTools, db } = createMocks();
    req.user = { id: 'user-1', role: 'USER' } as never;
    req.config = {
      endpoints: { agents: { builder: options.builder, toolApproval: options.toolApproval } },
    } as never;
    db.getRoleByName = jest.fn().mockResolvedValue({
      permissions: { AGENTS: { USE: true, CREATE: options.agentsCreate ?? true } },
    });
    agent.tools = [AgentCapabilities.agent_builder];
    agent.tool_options = toolOptions;
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      toolRegistry: new Map(),
      toolDefinitions: [],
      hasDeferredTools: false,
      deferredToolsEnabled: true,
      agentBuilderEnabled,
    });
    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );
  }

  const byName = (result: Awaited<ReturnType<typeof initializeAgent>>) =>
    new Map((result.toolDefinitions ?? []).map((def) => [def.name, def]));

  it('expands the marker into direct-only read tools that stay bound by default', async () => {
    const tools = byName(await initialize(undefined, true));

    expect([...tools.keys()]).toEqual(['list_agents', 'get_agent']);
    expect(tools.get('list_agents')?.allowed_callers).toEqual(['direct']);
    expect(tools.get('list_agents')?.defer_loading).toBeUndefined();
  });

  it('defers the marker tools when tool_options opts the marker in', async () => {
    const result = await initialize({ agent_builder: { defer_loading: true } }, true);
    const tools = byName(result);

    expect(tools.get('list_agents')?.defer_loading).toBe(true);
    expect(tools.get('get_agent')?.defer_loading).toBe(true);
    expect(tools.has('tool_search')).toBe(true);
    expect(result.toolRegistry?.get('get_agent')).toBe(tools.get('get_agent'));
  });

  it('sizes list_agents pages from endpoints.agents.builder', async () => {
    const builder = { list: { defaultLimit: 4, maxLimit: 8 } };
    const listAgents = byName(await initialize(undefined, true, { builder })).get('list_agents');
    const { limit } = (listAgents?.parameters as { properties: Record<string, object> }).properties;

    expect(limit).toMatchObject({ maximum: 8, description: 'Page size, default 4.' });
  });

  it('offers no write tool without a builder block', async () => {
    const tools = byName(await initialize(undefined, true));

    expect(tools.has('create_agent')).toBe(false);
  });

  it('offers create_agent with the listed fields when configured and the role may create', async () => {
    const builder = { create: { fields: ['name', 'provider', 'model'] } };
    const tools = byName(await initialize(undefined, true, { builder }));

    expect([...tools.keys()]).toEqual(['list_agents', 'get_agent', 'create_agent']);
    expect(Object.keys(tools.get('create_agent')?.parameters?.properties ?? {})).toEqual([
      'name',
      'provider',
      'model',
    ]);
  });

  it('keeps create_agent direct-only even when tool options allow code callers', async () => {
    const builder = { create: { fields: ['name', 'provider', 'model'] } };
    const tools = byName(
      await initialize(
        {
          '*': { allowed_callers: ['code_execution'] },
          [AgentCapabilities.agent_builder]: { allowed_callers: ['code_execution'] },
          create_agent: { allowed_callers: ['code_execution'] },
        },
        true,
        { builder },
      ),
    );

    expect(tools.get('create_agent')?.allowed_callers).toEqual(['direct']);
  });

  it('offers update_agent with id, the listed fields and tool changes when configured', async () => {
    const builder = { update: { fields: ['description', 'tools'] } };
    const tools = byName(await initialize(undefined, true, { builder }));

    expect([...tools.keys()]).toEqual(['list_agents', 'get_agent', 'update_agent']);
    expect(tools.get('update_agent')?.allowed_callers).toEqual(['direct']);
    expect(Object.keys(tools.get('update_agent')?.parameters?.properties ?? {})).toEqual([
      'id',
      'description',
      'add_tools',
      'remove_tools',
    ]);
  });

  it('keeps update_agent direct-only even when tool options allow code callers', async () => {
    const builder = { update: { fields: ['description'] } };
    const tools = byName(
      await initialize(
        {
          '*': { allowed_callers: ['code_execution'] },
          [AgentCapabilities.agent_builder]: { allowed_callers: ['code_execution'] },
          update_agent: { allowed_callers: ['code_execution'] },
        },
        true,
        { builder },
      ),
    );

    expect(tools.get('update_agent')?.allowed_callers).toEqual(['direct']);
  });

  it('offers no write tool when the role lacks AGENTS CREATE', async () => {
    const builder = {
      create: { fields: ['name', 'provider', 'model'] },
      update: { fields: ['description'] },
    };
    const tools = byName(await initialize(undefined, true, { builder, agentsCreate: false }));

    expect(tools.has('create_agent')).toBe(false);
    expect(tools.has('update_agent')).toBe(false);
    expect(tools.has('list_agents')).toBe(true);
  });

  it('offers no create_agent where toolApproval turns approval off, unless it allows it', async () => {
    const builder = { create: { fields: ['name', 'provider', 'model'] } };
    for (const toolApproval of [{ enabled: false }, { enabled: true, mode: 'bypass' }]) {
      const tools = byName(await initialize(undefined, true, { builder, toolApproval }));
      expect(tools.has('create_agent')).toBe(false);
      expect(tools.has('list_agents')).toBe(true);
    }
    const allowed = byName(
      await initialize(undefined, true, {
        builder,
        toolApproval: { enabled: false, allow: ['create_agent'] },
      }),
    );
    expect(allowed.has('create_agent')).toBe(true);
  });

  it('offers no create_agent that toolApproval denies', async () => {
    const builder = { create: { fields: ['name', 'provider', 'model'] } };
    const toolApproval = { enabled: true, allow: ['create_agent'], deny: ['create_agent'] };
    const tools = byName(await initialize(undefined, true, { builder, toolApproval }));

    expect(tools.has('create_agent')).toBe(false);
  });

  it.each([
    ['create_agent', 'create'],
    ['update_agent', 'update'],
  ])('asks before %s when only a skill brought it into the turn', async (toolName, operation) => {
    const { agent, req, res, loadTools, db } = createMocks();
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const fields: AgentBuilderField[] = ['name', 'provider', 'model'];
    const agentsConfig = { builder: { [operation]: { fields } } };
    req.user = { id: 'user-1', role: 'USER' } as never;
    req.config = { endpoints: { agents: agentsConfig } } as never;
    db.getRoleByName = jest.fn().mockResolvedValue({
      permissions: { AGENTS: { USE: true, CREATE: true } },
    });
    agent.tools = [];
    loadTools.mockImplementation(async ({ tools }: { tools: string[] }) => ({
      tools: [],
      toolContextMap: {},
      toolRegistry: new Map(),
      toolDefinitions: [],
      hasDeferredTools: false,
      agentBuilderEnabled: tools.includes(AgentCapabilities.agent_builder),
    }));
    const getSkillByName = jest.fn().mockResolvedValue({
      _id: skillId,
      name: 'builder-skill',
      body: 'Build agents.',
      author: { toString: () => 'user-1' },
      allowedTools: [AgentCapabilities.agent_builder],
    });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        accessibleSkillIds: [skillId],
        manualSkills: ['builder-skill'],
      },
      {
        ...db,
        listSkillsByAccess: async () => ({ skills: [], has_more: false, after: null }),
        getSkillByName,
      },
    );

    expect(byName(result).has(toolName)).toBe(true);
    const { asks } = resolveAgentBuilderRunApproval({
      config: agentsConfig,
      agents: [result],
      approvalCard: true,
    });
    const policy = resolveToolApprovalPolicy({ asks });
    expect(policy).toMatchObject({ enabled: true, mode: 'bypass', ask: [toolName] });
  });

  it('registers nothing when the loader dropped the marker', async () => {
    const tools = byName(await initialize(undefined, false));

    expect(tools.has('list_agents')).toBe(false);
    expect(tools.has('get_agent')).toBe(false);
  });
});

describe('initializeAgent — deferral without a loader registry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('defers late registrations when the loader returned early with no capability or registry', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.execute_code];
    agent.tool_options = { '*': { defer_loading: true } };
    (req as unknown as { config: unknown }).config = {
      endpoints: { [EModelEndpoint.agents]: { capabilities: [AgentCapabilities.deferred_tools] } },
    };
    loadTools.mockResolvedValue({ toolDefinitions: [] });

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      db,
    );

    const bash = result.toolDefinitions?.find((d) => d.name === 'bash_tool');
    expect(bash?.defer_loading).toBe(true);
    expect(result.toolRegistry?.get('bash_tool')).toBe(bash);
    expect(result.toolRegistry?.has('tool_search')).toBe(true);
    expect(result.hasDeferredTools).toBe(true);
  });
});

describe('snapshot destination admission invariants', () => {
  const MB = 1024 * 1024;
  const filterMock = jest.requireMock('~/files') as {
    filterFilesByEndpointRuntimeConfig: jest.Mock;
  };
  const realFilters = jest.requireActual<typeof import('~/files/filter')>('~/files/filter');
  const realResources = jest.requireActual<typeof import('../resources')>('../resources');
  beforeEach(() => {
    jest.clearAllMocks();
    filterMock.filterFilesByEndpointRuntimeConfig
      .mockReset()
      .mockImplementation(realFilters.filterFilesByEndpointRuntimeConfig);
    jest.mocked(primeResources).mockReset().mockImplementation(realResources.primeResources);
  });
  afterEach(() => {
    filterMock.filterFilesByEndpointRuntimeConfig.mockReset().mockReturnValue([]);
    jest.mocked(primeResources).mockReset().mockResolvedValue({
      attachments: [],
      requestAttachments: [],
      agentContextAttachments: undefined,
      tool_resources: undefined,
      warnings: [],
    });
  });
  function snapshot(id: string, time: number, overrides: Partial<TFile> = {}): TFile {
    return {
      file_id: id,
      user: 'user-1',
      tenantId: 'tenant-1',
      filename: 'report.txt',
      filepath: `/uploads/${id}`,
      source: FileSources.local,
      type: 'text/plain',
      bytes: 12 * MB,
      object: 'file',
      embedded: false,
      usage: 0,
      context: FileContext.execute_code_snapshot,
      createdAt: new Date(time),
      metadata: {
        codeDestination: true,
        sourceDispatchedAt: time,
        codeEnvSource: {
          kind: 'user',
          id: 'user-1',
          file_id: 'live-report',
          storage_session_id: 'sandbox',
        },
      },
      ...overrides,
    };
  }
  async function run(
    files: TFile[],
    deferred: TFile[] = [],
    config: { fileSizeLimit?: number; supportedMimeTypes?: string[]; disabled?: boolean } = {},
    filters?: FiltersConfig,
    tools: string[] = [Tools.execute_code],
  ) {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = tools;
    agent.endpoint = EModelEndpoint.openAI;
    req.user!.tenantId = 'tenant-1';
    req.config!.filters = filters;
    req.config!.fileConfig = {
      endpoints: { openAI: { totalSizeLimit: 20, fileSizeLimit: 20, ...config } },
    };
    mockExtractLibreChatParams.mockReturnValue({
      resendFiles: true,
      modelOptions: { model: agent.model },
    });
    const getFiles = jest.fn().mockResolvedValue([...files, ...deferred]);
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'snapshot-conversation',
        codeEnvAvailable: true,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
      },
      {
        ...db,
        getFiles,
        getConvoFiles: jest
          .fn()
          .mockResolvedValue([...files, ...deferred].map((file) => file.file_id)),
        getCodeGeneratedFiles: jest
          .fn()
          .mockResolvedValue(
            files.filter((file) => file.context === FileContext.execute_code_snapshot),
          ),
        getToolFilesByIds: jest
          .fn()
          .mockResolvedValue(
            files.filter((file) => file.context !== FileContext.execute_code_snapshot),
          ),
        getDeferredProvisionFiles: jest.fn().mockResolvedValue(deferred),
      },
    );
    const eager = await selectCodeFiles({
      files: result.tool_resources?.execute_code?.files ?? [],
      routeKey: 'default',
      getFileInfo: async () => ({ lastModified: new Date().toISOString() }),
    });
    const staged = new Map<string, string>();
    const callback = createProvisionFilesCallback({
      req,
      agentToolContexts: new Map([['agent-1', result]]),
      fileStorage: {
        recovery: createFileProvisionRecovery(),
        acquireFileProvision: jest.fn().mockResolvedValue(true),
        releaseFileProvision: jest.fn().mockResolvedValue(true),
        commitFileProvision: jest.fn().mockResolvedValue(true),
      },
      provisionToCodeEnv: async ({ file, sandboxFilename }) => {
        const name = sandboxFilename ?? file.filename;
        staged.set(name, file.file_id);
        return {
          referenceSet: {},
          sandboxFilename: name,
          refUpdate: {
            file_id: file.file_id,
            routeKey: 'default',
            ref: {
              kind: 'user',
              id: 'user-1',
              file_id: file.file_id,
              storage_session_id: 'sandbox',
              sandboxFilename: name,
            },
          },
        };
      },
      provisionToVectorDB: async ({ file }) => ({
        embedded: true,
        fileUpdate: { file_id: file.file_id, embedded: true },
      }),
      updateFile: async () => undefined,
      updateCodeEnvRef: async () => undefined,
      addEmbeddedEntity: async () => undefined,
    });
    await callback(tools, 'agent-1');
    expect(getFiles).toHaveBeenCalledTimes(1);
    expect(getFiles).toHaveBeenCalledWith(
      expect.objectContaining({ user: 'user-1', tenantId: 'tenant-1' }),
      {},
      {},
    );
    return { result, staged, eager };
  }
  it.each([false, true])(
    'selects two 12 MiB versions before the 20 MiB budget (deferred newest %s)',
    async (deferred) => {
      const old = snapshot('v1', 100);
      const newest = snapshot('v2', 200);
      const { staged } = await run(deferred ? [old] : [old, newest], deferred ? [newest] : []);
      expect(staged.get('report.txt')).toBe('v2');
      expect([...staged.values()]).not.toContain('v1');
    },
  );
  it.each(['oversized', 'mime', 'disabled'] as const)(
    'never revives an older version when the newest is %s',
    async (policy) => {
      const overrides: Partial<TFile> = {};
      const config: Parameters<typeof run>[2] = {};
      if (policy === 'oversized') overrides.bytes = 25 * MB;
      if (policy === 'mime') {
        overrides.type = 'application/pdf';
        config.supportedMimeTypes = ['text/plain'];
      }
      if (policy === 'disabled') config.disabled = true;
      const { staged } = await run(
        [snapshot('v1', 100), snapshot('v2', 200, overrides)],
        [],
        config,
      );
      expect(staged.size).toBe(0);
    },
  );
  it('inspects the selected generation instead of reviving safe older bytes', async () => {
    await expect(
      run(
        [
          snapshot('v1', 100, { text: 'Safe old content' }),
          snapshot('v2', 200, { text: 'BLOCKED' }),
        ],
        [],
        {},
        {
          files: {
            pii: {
              fields: ['extracted_text'],
              starterPatterns: [],
              customPatterns: [
                { id: 'snapshot-policy', label: 'Snapshot policy', regex: 'BLOCKED' },
              ],
            },
          },
        },
      ),
    ).rejects.toThrow();
  });
  it.each([
    { tools: [Tools.execute_code, Tools.file_search] },
    { tools: [Tools.execute_code] },
    { tools: [Tools.file_search] },
  ])('keeps independent consumer records when tools are $tools', async ({ tools }) => {
    const upload = snapshot('upload', 100, {
      context: FileContext.message_attachment,
      bytes: MB,
      embedded: true,
      metadata: { destinationChosen: true, codeDestination: true, searchDestination: true },
    });
    const output = snapshot('output', 200, { bytes: MB });
    const { result, staged } = await run([upload, output], [], {}, undefined, tools);
    expect(staged.get('report.txt')).toBe(
      tools.includes(Tools.execute_code) ? 'output' : undefined,
    );
    const search = result.tool_resources?.file_search?.files?.map((file) => file.file_id) ?? [];
    expect(search).toEqual(tools.includes(Tools.file_search) ? ['upload'] : []);
  });
  it.each([
    { deferred: false, tools: [Tools.execute_code, Tools.file_search] },
    { deferred: true, tools: [Tools.execute_code, Tools.file_search] },
    { deferred: false, tools: [Tools.execute_code] },
    { deferred: false, tools: [Tools.file_search] },
  ])(
    'keeps newer search-only intent independent (deferred $deferred, tools $tools)',
    async ({ deferred, tools }) => {
      const output = snapshot('output', 100, { bytes: MB });
      const upload = snapshot('search', 200, {
        context: FileContext.message_attachment,
        bytes: MB,
        embedded: !deferred,
        metadata: { destinationChosen: true, searchDestination: true },
      });
      const { result, staged } = await run(
        deferred ? [output] : [output, upload],
        deferred ? [upload] : [],
        {},
        undefined,
        tools,
      );
      expect(staged.get('report.txt')).toBe(
        tools.includes(Tools.execute_code) ? 'output' : undefined,
      );
      expect(result.tool_resources?.file_search?.files?.map((file) => file.file_id) ?? []).toEqual(
        tools.includes(Tools.file_search) ? ['search'] : [],
      );
    },
  );
  it('retains model-bound input independently of its superseded code copy', async () => {
    const input = snapshot('model-input', 100, {
      context: FileContext.message_attachment,
      bytes: MB,
      llmDeliveryPath: 'text',
      text: 'Prompt input',
      metadata: { destinationChosen: true, codeDestination: true },
    });
    const { result, staged } = await run([input, snapshot('output', 200, { bytes: MB })]);
    expect(staged.get('report.txt')).toBe('output');
    expect(result.attachments?.map((file) => file?.file_id)).toContain('model-input');
  });
  it.each(['oversized', 'mime'] as const)(
    'keeps search input but never restores its old code bytes when newest is %s',
    async (policy) => {
      const upload = snapshot('upload', 100, {
        context: FileContext.message_attachment,
        bytes: MB,
        embedded: true,
        metadata: { destinationChosen: true, codeDestination: true, searchDestination: true },
      });
      const output = snapshot(
        'output',
        200,
        policy === 'oversized' ? { bytes: 25 * MB } : { bytes: MB, type: 'application/pdf' },
      );
      const { result, staged } = await run(
        [upload, output],
        [],
        policy === 'mime' ? { supportedMimeTypes: ['text/plain'] } : {},
        undefined,
        [Tools.execute_code, Tools.file_search],
      );
      expect(staged.size).toBe(0);
      expect(result.tool_resources?.file_search?.files?.map((file) => file.file_id)).toEqual([
        'upload',
      ]);
    },
  );
  it('charges search-needed superseded inputs without reviving them for code when the union exceeds budget', async () => {
    const upload = snapshot('upload', 100, {
      context: FileContext.message_attachment,
      embedded: true,
      metadata: { destinationChosen: true, codeDestination: true, searchDestination: true },
    });
    const { result, staged } = await run([upload, snapshot('output', 200)], [], {}, undefined, [
      Tools.execute_code,
      Tools.file_search,
    ]);
    expect(staged.size).toBe(0);
    expect(result.tool_resources?.file_search?.files?.map((file) => file.file_id)).toEqual([
      'upload',
    ]);
  });
  it.each([
    [FileContext.execute_code_snapshot, true, false],
    [FileContext.execute_code, true, false],
    [FileContext.execute_code, false, false],
    [FileContext.execute_code, true, true],
    [FileContext.execute_code, false, true],
  ] as const)(
    'charges independent capture and assigned-path writes separately across repeated initialization (%s, named %s, deferred newest %s)',
    async (context, named, deferred) => {
      const original = snapshot('png', 100, {
        context,
        filename: 'nested/chart.png',
        type: 'image/webp',
        metadata: {
          codeDestination: true,
          sourceDispatchedAt: 100,
          codeEnvRef: {
            kind: 'user',
            id: 'user-1',
            storage_session_id: 'sandbox',
            file_id: 'png-copy',
            sandboxFilename: named ? 'nested/chart.webp' : undefined,
          },
        },
      });
      const literal = snapshot('literal', 200, {
        filename: 'nested/chart.webp',
        type: 'image/webp',
      });
      const first = await run(
        deferred ? [original] : [original, literal],
        deferred ? [literal] : [],
      );
      expect([...first.staged.values()]).toEqual(['png']);
      expect(first.staged.has('nested/chart.webp')).toBe(false);
      expect(first.eager.selected.map((entry) => entry.sandboxName)).not.toContain(
        'nested/chart.webp',
      );
      const again = await run(
        deferred ? [original] : [original, literal],
        deferred ? [literal] : [],
      );
      expect(again.staged).toEqual(first.staged);
    },
  );
  it.each([false, true])(
    'normalizes an unreferenced converted upload before code admission (deferred newest %s)',
    async (deferred) => {
      const upload = snapshot('converted-upload', 100, {
        filename: 'chart.png',
        type: 'image/webp',
        context: FileContext.message_attachment,
        metadata: { destinationChosen: false, codeDestination: true },
      });
      const output = snapshot('literal', 200, { filename: 'chart.webp', type: 'image/webp' });
      const { staged } = await run(
        deferred ? [upload] : [upload, output],
        deferred ? [output] : [],
      );
      expect([...staged.entries()]).toEqual([['chart.webp', 'literal']]);
    },
  );

  it('keeps unrelated files subject to their original shared budget and order', async () => {
    const { staged } = await run([
      snapshot('first', 100, { filename: 'first.txt' }),
      snapshot('other', 200, { filename: 'other.txt', bytes: 9 * MB }),
    ]);
    expect([...staged.entries()]).toEqual([['first.txt', 'first']]);
  });
});

describe('initializeAgent: servers of the plugins a person has', () => {
  const every = `${Constants.mcp_all}${Constants.mcp_delimiter}kit-docs`;
  async function run(
    change: (agent: Agent) => void,
    prepare?: (mocks: ReturnType<typeof createMocks>) => Promise<unknown> | void,
  ) {
    const mocks = createMocks();
    const { agent, req, res, loadTools, db } = mocks;
    change(agent);
    loadTools.mockResolvedValue({ toolDefinitions: [] });
    await prepare?.(mocks);
    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        pluginServers: ['kit-docs'],
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([agent.provider]),
        isInitialAgent: true,
      },
      db,
    );
    return loadTools.mock.calls.map(([call]) => call);
  }

  it('are added beside the tools of the agent, to be found by search', async () => {
    const [call, ...others] = await run((agent) => (agent.tools = ['read_mcp_own']));
    expect(others).toEqual([]);
    expect(call.tools).toEqual(['read_mcp_own', every]);
    expect(call.tool_options).toEqual({ [every]: { defer_loading: true } });
  });

  it('leave a selection the agent has of such a server as it is', async () => {
    const [call] = await run((agent) => (agent.tools = ['read_mcp_kit-docs']));
    expect(call.tools).toEqual(['read_mcp_kit-docs']);
    expect(call.tool_options).toBeUndefined();
  });

  it('never keep the agent from its own tools', async () => {
    const calls = await run(
      (agent) => (agent.tools = ['read_mcp_own']),
      ({ loadTools }) => {
        loadTools.mockRejectedValueOnce(new Error('the server is away'));
      },
    );
    expect(calls.map(({ tools }) => tools)).toEqual([['read_mcp_own', every], ['read_mcp_own']]);
  });

  it('stay out of a run whose owner allowed certain tools', async () => {
    const [call] = await run(
      (agent) => Object.assign(agent, { id: 'root', tools: ['query_mcp_warehouse'] }),
      async ({ req, res }) => {
        const fixture = await executionFixture('invoke', readTool, undefined, { offered: [] });
        await fixture.factory.attach(getMCPRequestContext(req, res)!, fixture.identity, 'invoke');
      },
    );
    expect(call.tools).toEqual(['query_mcp_warehouse']);
  });
});

describe("initializeAgent: under a schedule's grant", () => {
  const selected = [
    'query_mcp_warehouse',
    'export_mcp_warehouse',
    'purge_mcp_archive',
    Tools.web_search,
    Tools.execute_code,
  ];
  async function initialize(attach: boolean) {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.id = 'root';
    agent.tools = [...selected];
    loadTools.mockResolvedValue({ toolDefinitions: [] });
    if (attach) {
      // The agents select `query` and `export` on the warehouse; the owner allowed `query`.
      // Of the agent's other tools the owner allowed web search and left code execution out.
      const fixture = await executionFixture('invoke', readTool, undefined, {
        offered: ['export'],
        tools: [Tools.execute_code, Tools.web_search],
        allowTools: [Tools.web_search],
      });
      await fixture.factory.attach(getMCPRequestContext(req, res)!, fixture.identity, 'invoke');
    }
    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([agent.provider]),
        isInitialAgent: true,
      },
      db,
    );
    return loadTools.mock.calls.map(([call]) => call.tools as string[]);
  }

  it('loads only the tools the owner allowed, MCP or not, and nothing from a server left out', async () => {
    const [tools, ...retries] = await initialize(true);
    expect(retries).toEqual([]);
    expect(tools).toContain('query_mcp_warehouse');
    expect(tools).toContain(Tools.web_search);
    expect(tools).not.toContain(Tools.execute_code);
    expect(tools).not.toContain('export_mcp_warehouse');
    // The loader is never asked about the archive server, so it is never connected to.
    expect(tools).not.toContain('purge_mcp_archive');
  });

  it.each([false, true])(
    'holds a run no request started to its grant, with its own runtime=%s',
    async (withRuntime) => {
      const { agent, loadTools, db } = createMocks();
      agent.id = 'root';
      agent.tools = [...selected];
      loadTools.mockResolvedValue({ toolDefinitions: [] });
      const scope = createTurnScope({ user, config, body: {} });
      const context = getMCPRequestContext(scope, undefined, { cleanupOnResponse: false });
      const fixture = await executionFixture('invoke', readTool, undefined, {
        offered: ['export'],
      });
      await fixture.factory.attach(context!, fixture.identity, 'invoke');

      await initializeAgent(
        {
          req: scope,
          ...(withRuntime && { runtime: createRequestAgentExecutionContext(scope) }),
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: true,
        },
        db,
      );

      const { tools } = loadTools.mock.calls[0][0];
      expect(tools).toContain('query_mcp_warehouse');
      expect(tools).not.toContain('export_mcp_warehouse');
      expect(tools).not.toContain('purge_mcp_archive');
    },
  );

  it('sets up code execution and memory for the model only where the owner allowed them', async () => {
    const defined = async (allowTools: string[]) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.id = 'root';
      agent.tools = ['query_mcp_warehouse', Tools.execute_code, Tools.memory];
      loadTools.mockResolvedValue({ toolDefinitions: [] });
      const fixture = await executionFixture('invoke', readTool, undefined, {
        tools: [Tools.execute_code, Tools.memory],
        allowTools,
      });
      await fixture.factory.attach(getMCPRequestContext(req, res)!, fixture.identity, 'invoke');
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: true,
          codeEnvAvailable: true,
          memoryAvailable: true,
        },
        db,
      );
      return (result.toolDefinitions ?? []).map((tool) => tool.name);
    };
    // The markers on the agent's tool list set these up, not the loader: left out, they must
    // not be read there either, or the model is shown a tool that is then refused.
    const all = await defined([Tools.execute_code, Tools.memory]);
    expect(all).toEqual(expect.arrayContaining(['bash_tool', 'set_memory', 'delete_memory']));
    const none = await defined([]);
    expect(none).not.toContain('bash_tool');
    expect(none).not.toContain('set_memory');
    expect(none).not.toContain('delete_memory');
  });

  it('gives the agent its skills only where the owner allowed them', async () => {
    const { Types } = await import('mongoose');
    const run = async (allowTools?: string[]) => {
      const { agent, req, res, loadTools, db } = createMocks();
      agent.id = 'root';
      agent.tools = ['query_mcp_warehouse'];
      loadTools.mockResolvedValue({ toolDefinitions: [] });
      if (allowTools) {
        const fixture = await executionFixture('invoke', readTool, undefined, {
          tools: [AgentCapabilities.skills],
          allowTools,
        });
        await fixture.factory.attach(getMCPRequestContext(req, res)!, fixture.identity, 'invoke');
      }
      const listSkillsByAccess = jest.fn(async () => ({
        skills: [],
        has_more: false,
        after: null,
      }));
      const result = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([agent.provider]),
          isInitialAgent: true,
          accessibleSkillIds: [new Types.ObjectId()],
        },
        { ...db, listSkillsByAccess },
      );
      return {
        catalog: listSkillsByAccess.mock.calls.length > 0,
        names: (result.toolDefinitions ?? []).map((tool) => tool.name),
      };
    };
    // One item stands for every skill: allowed, the agent's catalog is read as in chat.
    expect((await run([AgentCapabilities.skills])).catalog).toBe(true);
    // Left out, nothing of it reaches the model: no catalog, no tool to be refused.
    const left = await run([]);
    expect(left.catalog).toBe(false);
    expect(left.names).not.toContain('read_file');
    expect(left.names).not.toContain('skill');
    // A request with no grant is untouched.
    expect((await run()).catalog).toBe(true);
  });

  it('tells the model about the servers it goes without until their owner signs in', async () => {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.id = 'root';
    agent.tools = [...selected];
    loadTools.mockResolvedValue({ toolDefinitions: [] });
    const fixture = await executionFixture('invoke', readTool);
    const servers = ['warehouse', 'archive'];
    await fixture.factory.attach(
      getMCPRequestContext(req, res)!,
      fixture.identity,
      'invoke',
      false,
      { without: { skip: servers, servers, signIn: servers } },
    );
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([agent.provider]),
        isInitialAgent: true,
      },
      db,
    );
    const asked = loadTools.mock.calls.flatMap(([call]) => call.tools as string[]);
    expect(asked.filter((name) => name.includes('_mcp_'))).toEqual([]);
    /** The owner allowed nothing on the archive server, so the model is not told of it. */
    const names = (result.toolDefinitions ?? []).map((tool) => tool.name);
    expect(names.filter((name) => name.includes('_mcp_'))).toEqual(['sign_in_mcp_warehouse']);
  });

  it('loads everything the agent selects for a request with no grant', async () => {
    const [tools] = await initialize(false);
    expect(tools).toEqual(expect.arrayContaining(selected));
  });
});

describe('initializeAgent — files the conversation leaves out', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtractLibreChatParams.mockReset();
    mockGetThreadData.mockReset();
  });

  /** `resendFiles` opens the block that reads the conversation's and the thread's files. */
  const setup = (...args: Parameters<typeof createMocks>) => {
    const mocks = createMocks(...args);
    mockExtractLibreChatParams.mockReturnValue({
      resendFiles: true,
      maxContextTokens: undefined,
      modelOptions: { model: 'test-model' },
    });
    return mocks;
  };

  const kept = { file_id: 'kept-file', filename: 'kept.txt' } as IMongoFile;
  const left = { file_id: 'left-out-file', filename: 'left.txt' } as IMongoFile;
  const byId = new Map([
    [kept.file_id, kept],
    [left.file_id, left],
  ]);
  const lookup = () =>
    jest
      .fn()
      .mockImplementation(async (filter: { file_id: { $in: string[] } }) =>
        filter.file_id.$in.map((id) => byId.get(id)).filter((entry) => entry != null),
      );
  const passThroughRuntimeFilter = () => {
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    filterFilesByEndpointRuntimeConfig.mockImplementation(
      (_req: ServerRequest, { files }: { files: IMongoFile[] }) => files,
    );
  };

  it('asks for no tool file the conversation leaves out, and names the list to the caller', async () => {
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = [EToolResources.file_search];
    passThroughRuntimeFilter();
    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([kept.file_id, left.file_id]);
    const getToolFilesByIds = jest
      .fn()
      .mockImplementation(async (ids: string[]) =>
        ids.map((id) => byId.get(id)).filter((entry) => entry != null),
      );
    const getConvoExcludedFiles = jest.fn().mockResolvedValue([left.file_id]);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conversation-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getToolFilesByIds, getFiles: lookup(), getConvoExcludedFiles },
    );

    expect(getConvoExcludedFiles).toHaveBeenCalledWith('conversation-1', 'user-1');
    expect(getToolFilesByIds).toHaveBeenCalledWith(
      [kept.file_id],
      new Set([EToolResources.file_search]),
      { userId: 'user-1', tenantId: undefined },
    );
    expect(result.excludedFiles).toEqual([left.file_id]);
  });

  it('does not send a left-out file the request names again', async () => {
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { agent, req, res, loadTools, db } = setup();
    passThroughRuntimeFilter();
    const getFiles = lookup();

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        requestFiles: [kept, left],
        conversationId: 'conversation-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getFiles, getConvoExcludedFiles: jest.fn().mockResolvedValue([left.file_id]) },
    );

    expect(getFiles).toHaveBeenCalledWith(
      { file_id: { $in: [kept.file_id] }, user: 'user-1' },
      {},
      {},
    );
    await expect(primeResources.mock.calls[0][0].attachments).resolves.toEqual([kept]);
  });

  it('leaves the file out of the thread walk that primes code files', async () => {
    const { agent, req, res, loadTools, db } = setup({ provider: Providers.OPENAI });
    agent.tools = ['execute_code'];
    mockGetThreadData.mockReturnValue({
      messageIds: ['message-2', 'message-1'],
      fileIds: [kept.file_id, left.file_id],
    });
    const getCodeGeneratedFiles = jest.fn().mockResolvedValue([]);
    const getUserCodeFiles = jest.fn().mockResolvedValue([]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        conversationId: 'conversation-1',
        parentMessageId: 'message-2',
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: true,
      },
      {
        ...db,
        getMessages: jest
          .fn()
          .mockResolvedValue([{ messageId: 'message-2', parentMessageId: 'message-1', files: [] }]),
        getCodeGeneratedFiles,
        getUserCodeFiles,
        getConvoExcludedFiles: jest.fn().mockResolvedValue([left.file_id]),
      },
    );

    expect(getCodeGeneratedFiles).toHaveBeenCalledWith('conversation-1', [kept.file_id], {
      userId: 'user-1',
      tenantId: undefined,
    });
    expect(getUserCodeFiles).toHaveBeenCalledWith([kept.file_id], {
      userId: 'user-1',
      tenantId: undefined,
    });
  });

  it('takes the list from the conversation the request already loaded, without a query', async () => {
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = [EToolResources.file_search];
    passThroughRuntimeFilter();
    Object.assign(req, {
      resolvedConversation: {
        conversationId: 'conversation-1',
        files: [kept.file_id, left.file_id],
        excludedFiles: [left.file_id],
      },
    });
    const getToolFilesByIds = jest.fn().mockResolvedValue([kept]);
    const getConvoExcludedFiles = jest.fn().mockResolvedValue([]);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conversation-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getToolFilesByIds, getFiles: lookup(), getConvoExcludedFiles },
    );

    expect(getConvoExcludedFiles).not.toHaveBeenCalled();
    expect(db.getConvoFiles).not.toHaveBeenCalled();
    expect(getToolFilesByIds.mock.calls[0][0]).toEqual([kept.file_id]);
    expect(result.excludedFiles).toEqual([left.file_id]);
  });

  it('changes nothing for a conversation that leaves no file out', async () => {
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = [EToolResources.file_search];
    passThroughRuntimeFilter();
    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([kept.file_id, left.file_id]);
    const getToolFilesByIds = jest.fn().mockResolvedValue([kept, left]);

    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conversation-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getToolFilesByIds, getFiles: lookup() },
    );

    expect(getToolFilesByIds.mock.calls[0][0]).toEqual([kept.file_id, left.file_id]);
    expect(result).not.toHaveProperty('excludedFiles');
  });
});

describe('initializeAgent: image input declarations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const initializeOn = async (
    customEndpointConfig: Record<string, unknown>,
    modelSpec?: TModelSpec,
    textOnly?: boolean,
  ) => {
    const { agent, req, res, loadTools, db } = createMocks({
      provider: 'LiteLLM',
      overrideProvider: Providers.OPENAI,
      model: 'qwen3',
    });
    agent.text_only = textOnly;
    mockGetProviderConfig.mockReturnValue({
      getOptions: jest.fn().mockResolvedValue({ llmConfig: { model: 'qwen3' } }),
      overrideProvider: Providers.OPENAI,
      customEndpointConfig,
    });
    return initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        modelSpec,
        allowedProviders: new Set([Providers.OPENAI, 'LiteLLM']),
        isInitialAgent: true,
      },
      db,
    );
  };

  it("declares the agent's model text-only from its entry in the custom endpoint", async () => {
    const result = await initializeOn({
      name: 'LiteLLM',
      models: { default: ['gpt-4o', { name: 'qwen3', vision: false }] },
    });

    expect(result.vision).toBe(false);
  });

  it('lets the model spec the agent runs under outrank its endpoint', async () => {
    const result = await initializeOn(
      { name: 'LiteLLM', vision: false, models: { default: ['qwen3'] } },
      {
        name: 'qwen',
        label: 'Qwen',
        vision: true,
        preset: { endpoint: 'LiteLLM', model: 'qwen3' },
      } as TModelSpec,
    );

    expect(result.vision).toBe(true);
  });

  it("lets the agent's own text-only switch outrank its spec and endpoint", async () => {
    const result = await initializeOn(
      { name: 'LiteLLM', vision: true, models: { default: ['qwen3'] } },
      {
        name: 'qwen',
        label: 'Qwen',
        vision: true,
        preset: { endpoint: 'LiteLLM', model: 'qwen3' },
      } as TModelSpec,
      true,
    );

    expect(result.vision).toBe(false);
  });

  it('declares nothing when the configuration says nothing', async () => {
    const result = await initializeOn({ name: 'LiteLLM', models: { default: ['qwen3'] } });

    expect(result).not.toHaveProperty('vision');
  });
});

describe('initializeAgent: conversation image fallback for image-edit tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExtractLibreChatParams.mockReset();
    mockGetThreadData.mockReset();
  });

  const setup = () => {
    const mocks = createMocks();
    mockExtractLibreChatParams.mockReturnValue({
      resendFiles: false,
      maxContextTokens: undefined,
      modelOptions: { model: 'test-model' },
    });
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    filterFilesByEndpointRuntimeConfig.mockImplementation(
      (_appConfig: unknown, { files }: { files: IMongoFile[] }) => files ?? [],
    );
    return mocks;
  };

  const makeImage = (file_id: string, filename = `${file_id}.png`): IMongoFile =>
    ({
      file_id,
      filename,
      filepath: `/uploads/${filename}`,
      type: 'image/png',
      bytes: 1024,
      width: 640,
      height: 480,
      user: 'user-1',
    }) as unknown as IMongoFile;

  const lastPrimedArg = (primeResources: jest.Mock) =>
    primeResources.mock.calls[primeResources.mock.calls.length - 1]?.[0];

  it('primes active-branch uploaded and generated images for image_edit_oai in a single hydration query', async () => {
    const realUtils = jest.requireActual('~/utils') as typeof import('~/utils');
    mockGetThreadData.mockImplementationOnce(realUtils.getThreadData);

    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = ['image_edit_oai'];

    const uploaded = makeImage('img-upload');
    const generated = makeImage('img-generated');
    const sibling = makeImage('img-sibling');
    const excluded = makeImage('img-excluded');
    const doc = {
      file_id: 'doc-1',
      filename: 'notes.pdf',
      type: 'application/pdf',
      bytes: 512,
      user: 'user-1',
    } as unknown as IMongoFile;

    const allFiles = new Map<string, IMongoFile>(
      [uploaded, generated, sibling, excluded, doc].map((file) => [file.file_id, file]),
    );
    const getFiles = jest
      .fn()
      .mockImplementation(async (filter: { file_id: { $in: string[] } }) =>
        filter.file_id.$in.map((id) => allFiles.get(id)).filter((file) => file != null),
      );
    const getMessages = jest.fn().mockResolvedValue([
      {
        messageId: 'm1',
        parentMessageId: Constants.NO_PARENT,
        files: [
          { file_id: uploaded.file_id },
          { file_id: excluded.file_id },
          { file_id: doc.file_id },
        ],
      },
      {
        messageId: 'm2',
        parentMessageId: 'm1',
        attachments: [{ file_id: generated.file_id }],
      },
      {
        messageId: 'm-sibling',
        parentMessageId: 'm1',
        files: [{ file_id: sibling.file_id }],
      },
    ]);
    const getConvoExcludedFiles = jest.fn().mockResolvedValue([excluded.file_id]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conv-1',
        parentMessageId: 'm2',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getFiles, getMessages, getConvoExcludedFiles },
    );

    expect(getMessages).toHaveBeenCalledWith(
      { conversationId: 'conv-1', user: 'user-1' },
      'messageId parentMessageId files attachments',
    );
    expect(getFiles).toHaveBeenCalledTimes(1);
    const primedArg = lastPrimedArg(primeResources);
    expect(primedArg.conversationImageFiles.map((f: IMongoFile) => f.file_id)).toEqual([
      generated.file_id,
      uploaded.file_id,
    ]);
  });

  it('does not prime conversation images on a root turn, for an isolated run, or without an image-edit tool', async () => {
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const uploaded = makeImage('img-upload');

    // Root turn
    {
      const { agent, req, res, loadTools, db } = setup();
      agent.tools = ['image_edit_oai'];
      (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([uploaded.file_id]);
      const getMessages = jest.fn().mockResolvedValue([]);

      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          conversationId: 'conv-1',
          parentMessageId: String(Constants.NO_PARENT),
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        { ...db, getMessages },
      );

      expect(getMessages).not.toHaveBeenCalled();
      expect(lastPrimedArg(primeResources).conversationImageFiles).toBeUndefined();
    }

    // Isolated run with authorizedRunFiles
    {
      const { agent, req, res, loadTools, db } = setup();
      agent.tools = ['image_edit_oai'];
      const getMessages = jest.fn().mockResolvedValue([]);

      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          conversationId: 'conv-1',
          parentMessageId: 'm2',
          authorizedRunFiles: [],
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        { ...db, getMessages },
      );

      expect(getMessages).not.toHaveBeenCalled();
      expect(lastPrimedArg(primeResources).conversationImageFiles).toBeUndefined();
    }

    // Agent without any image-edit tool
    {
      const { agent, req, res, loadTools, db } = setup();
      agent.tools = ['calculator'];
      const getMessages = jest.fn().mockResolvedValue([]);

      await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          conversationId: 'conv-1',
          parentMessageId: 'm2',
          endpointOption: { endpoint: EModelEndpoint.agents },
          allowedProviders: new Set([Providers.OPENAI]),
          isInitialAgent: true,
        },
        { ...db, getMessages },
      );

      expect(getMessages).not.toHaveBeenCalled();
      expect(lastPrimedArg(primeResources).conversationImageFiles).toBeUndefined();
    }
  });

  it('skips conversation image fallback when the current request already attaches an image', async () => {
    const realUtils = jest.requireActual('~/utils') as typeof import('~/utils');
    mockGetThreadData.mockImplementationOnce(realUtils.getThreadData);

    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = ['image_edit_oai'];

    const prior = makeImage('img-prior');
    const current = makeImage('img-current');
    const allFiles = new Map([
      [prior.file_id, prior],
      [current.file_id, current],
    ]);
    const getFiles = jest
      .fn()
      .mockImplementation(async (filter: { file_id: { $in: string[] } }) =>
        filter.file_id.$in.map((id) => allFiles.get(id)).filter((file) => file != null),
      );
    const getMessages = jest.fn().mockResolvedValue([
      {
        messageId: 'm1',
        parentMessageId: Constants.NO_PARENT,
        files: [{ file_id: prior.file_id }],
      },
    ]);

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conv-1',
        parentMessageId: 'm1',
        requestFiles: [current],
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getFiles, getMessages },
    );

    expect(getMessages).not.toHaveBeenCalled();
    expect(lastPrimedArg(primeResources).conversationImageFiles).toBeUndefined();
  });

  it('drops conversation images rejected by endpoint file config or content policy without failing the turn', async () => {
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = ['gemini_image_gen'];
    req.config = {
      ...req.config,
      filters: {
        files: {
          pii: {
            starterPatterns: [],
            customPatterns: [
              {
                id: 'secret',
                label: 'secret value',
                regex: 'SECRET-[A-Z]+',
              },
            ],
          },
        },
      },
    } as typeof req.config;

    const blocked = makeImage('img-secret', 'SECRET-DIAGRAM.png');
    const allowed = makeImage('img-ok', 'ok.png');
    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([blocked.file_id, allowed.file_id]);
    const byId = new Map([
      [blocked.file_id, blocked],
      [allowed.file_id, allowed],
    ]);
    const getFiles = jest
      .fn()
      .mockImplementation(async (filter: { file_id: { $in: string[] } }) =>
        filter.file_id.$in.map((id) => byId.get(id)).filter((file) => file != null),
      );

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conv-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      { ...db, getFiles },
    );

    const primedArg = lastPrimedArg(primeResources);
    const screened = primedArg.screenConversationImageFiles(
      primedArg.conversationImageFiles,
    ) as IMongoFile[];
    expect(screened.map((f) => f.file_id)).toEqual([allowed.file_id]);
  });

  it('shares the totalSizeLimit budget across persistent files, fallback conversation images, and project files', async () => {
    const { primeResources } = jest.requireMock('../resources') as { primeResources: jest.Mock };
    const { filterFilesByEndpointRuntimeConfig } = jest.requireMock('~/files') as {
      filterFilesByEndpointRuntimeConfig: jest.Mock;
    };
    const { agent, req, res, loadTools, db } = setup();
    agent.tools = ['image_edit_oai', EToolResources.file_search];
    req.config = {
      ...req.config,
      endpoints: {
        agents: {
          capabilities: [AgentCapabilities.file_search],
        },
      },
    } as typeof req.config;
    const projectFile: ProjectFileRecord = {
      _id: '507f1f77bcf86cd799439012',
      file_id: 'project-doc',
      filename: 'proj.txt',
      filepath: '/uploads/proj.txt',
      object: 'file',
      type: 'text/plain',
      bytes: 4096,
      usage: 0,
      user: 'user-1',
      embedded: true,
      context: FileContext.message_attachment,
      expiredAt: undefined,
      createdAt: new Date('2020-01-01'),
      updatedAt: new Date('2020-01-01'),
    };
    req.chatProjectContext = {
      projectId: 'project-1',
      contextRevision: 1,
      instructions: '',
      files: [{ file_id: projectFile.file_id, user: projectFile.user }],
      resources: [toCanonicalProjectResource(projectFile)],
    } as unknown as ServerRequest['chatProjectContext'];

    const persistentDoc = {
      file_id: 'persistent-doc',
      filename: 'guide.pdf',
      type: 'application/pdf',
      bytes: 8000,
      user: 'user-1',
    } as unknown as IMongoFile;
    const convImage = {
      ...makeImage('img-conv', 'conv.png'),
      bytes: 5000,
    } as unknown as IMongoFile;

    (db.getConvoFiles as jest.Mock).mockResolvedValueOnce([convImage.file_id]);
    const getFiles = jest.fn().mockResolvedValue([convImage]);
    const getProjectFiles = jest.fn().mockResolvedValue([projectFile]);

    primeResources.mockImplementationOnce(
      async (args: {
        screenPersistentFiles?: (files: unknown[]) => unknown[];
        screenConversationImageFiles?: (files: unknown[]) => unknown[];
        conversationImageFiles?: unknown[];
      }) => {
        args.screenPersistentFiles?.([persistentDoc]);
        args.screenConversationImageFiles?.(args.conversationImageFiles ?? []);
        return { attachments: [], tool_resources: {} };
      },
    );

    await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        conversationId: 'conv-1',
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        fileSearchAvailable: true,
        useChatProjectContext: true,
      },
      { ...db, getFiles, getProjectFiles },
    );

    const calls = filterFilesByEndpointRuntimeConfig.mock.calls.map(
      (call: unknown[]) => call[1] as { files: Array<{ file_id: string }>; consumedBytes?: number },
    );
    const convCall = calls.find((c) => c.files.some((f) => f.file_id === convImage.file_id));
    const projectCall = calls.find((c) => c.files.some((f) => f.file_id === projectFile.file_id));
    expect(convCall?.consumedBytes).toBe(8000);
    expect(projectCall?.consumedBytes).toBe(13000);
  });
});

describe('initializeAgent — inline memory on temporary turns', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  type Turn = {
    isTemporary?: boolean;
    retentionMode?: RetentionMode;
    runtimeOnly?: boolean;
    memory_access?: MemoryAccess;
  };

  async function inlineMemory({ isTemporary, retentionMode, runtimeOnly, memory_access }: Turn) {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [Tools.memory];
    agent.memory_access = memory_access;
    loadTools.mockResolvedValue({ toolDefinitions: [] });
    const appConfig = (retentionMode ? { interfaceConfig: { retentionMode } } : {}) as AppConfig;
    const body = { isTemporary } as RequestBody;
    Object.assign(req, { body, config: appConfig });
    const context = runtimeOnly
      ? { runtime: { user: req.user, appConfig, requestBody: body, turnStartedAt: Date.now() } }
      : { req, res };
    const result = await initializeAgent(
      {
        ...context,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([agent.provider]),
        isInitialAgent: true,
        memoryAvailable: true,
      },
      db,
    );
    const names = (result.toolDefinitions ?? []).map((tool) => tool.name);
    return {
      tools: names.filter((name) => name === 'set_memory' || name === 'delete_memory'),
      registered: result.memoryToolsRegistered,
    };
  }

  it.each([
    ['a normal turn', { isTemporary: false }],
    ['a normal turn without a request', { runtimeOnly: true }],
  ])('registers set_memory and delete_memory for %s', async (_name, turn) => {
    await expect(inlineMemory(turn)).resolves.toEqual({
      tools: ['set_memory', 'delete_memory'],
      registered: true,
    });
  });

  it.each([
    ['an agent that uses no memories', { memory_access: MemoryAccess.none }],
    ['a temporary chat', { isTemporary: true }],
    ['forced ephemeral retention', { retentionMode: RetentionMode.EPHEMERAL }],
    [
      'forced ephemeral retention without a request',
      { retentionMode: RetentionMode.EPHEMERAL, runtimeOnly: true },
    ],
  ])('registers no memory tool for %s', async (_name, turn) => {
    await expect(inlineMemory(turn)).resolves.toEqual({ tools: [], registered: false });
  });
});

describe('initializeAgent — artifact_tools marker', () => {
  const V1_PROMPT = 'Artifact guidance';

  async function initialize(
    artifactToolsEnabled: boolean,
    options: {
      v1?: boolean;
      create?: boolean;
      isRoleDown?: boolean;
      /** The agent runs code, and may share files with its subagents. */
      code?: boolean;
      shareFiles?: boolean;
      tool_options?: Agent['tool_options'];
    } = {},
  ) {
    const { generateArtifactsPrompt } = jest.requireMock('~/prompts') as {
      generateArtifactsPrompt: jest.Mock;
    };
    generateArtifactsPrompt.mockReturnValueOnce(V1_PROMPT);
    const { agent, req, res, loadTools, db } = createMocks();
    req.user = { id: 'user-1', role: 'USER' } as never;
    db.getRoleByName = jest.fn().mockResolvedValue({
      permissions: { ARTIFACTS: { USE: true, CREATE: options.create ?? true } },
    });
    if (options.isRoleDown) {
      db.getRoleByName = jest.fn().mockRejectedValue(new Error('down'));
    }
    agent.tools = [AgentCapabilities.artifact_tools];
    if (options.code) {
      agent.tools.push(AgentCapabilities.execute_code);
    }
    if (options.shareFiles) {
      agent.subagents = { enabled: true, shareFiles: true };
      req.config = { endpoints: { agents: { fileSharing: { enabled: true } } } } as never;
    }
    agent.tool_options = options.tool_options;
    if (options.v1 !== false) {
      agent.artifacts = 'enabled' as never;
    }
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      toolRegistry: new Map(),
      toolDefinitions: [],
      hasDeferredTools: false,
      deferredToolsEnabled: true,
      artifactToolsEnabled,
    });
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: options.code,
      },
      db,
    );
    generateArtifactsPrompt.mockReset();
    return {
      tools: new Map((result.toolDefinitions ?? []).map((def) => [def.name, def])),
      prompt: result.additional_instructions ?? '',
    };
  }

  it('adds the tools in place of the v1 prompt', async () => {
    const { tools, prompt } = await initialize(true);
    expect([...tools.keys()]).toEqual([
      'create_artifact',
      'update_artifact',
      'read_artifact',
      'list_artifacts',
      'inspect_artifact',
      'artifact_guide',
    ]);
    expect(prompt).not.toContain(V1_PROMPT);
  });

  it('leaves v1 as it was where the tools are not available', async () => {
    const { tools, prompt } = await initialize(false);
    expect(tools.size).toBe(0);
    expect(prompt).toContain(V1_PROMPT);
  });

  it.each([
    { v1: true, v2: false, available: true, gets: 'the v1 prompt' },
    { v1: true, v2: false, available: false, gets: 'the v1 prompt' },
    { v1: false, v2: true, available: true, gets: 'the tools' },
    { v1: false, v2: true, available: false, gets: 'neither' },
    { v1: true, v2: true, available: true, gets: 'the tools' },
    { v1: true, v2: true, available: false, gets: 'the v1 prompt' },
  ])('gives $gets with v1 $v1, v2 $v2, v2 available $available', async (agent) => {
    const { artifactToolsEnabled } = resolveMarkerTools({
      tools: agent.v2 ? [AgentCapabilities.artifact_tools] : [],
      config: {
        exhibits: exhibitsConfigSchema.parse({
          enabled: agent.available,
          origin: { url: 'https://artifacts.example.com' },
        }),
      },
      checkCapability: () => true,
      canUseTool: () => true,
      filter: () => true,
    });
    const { tools, prompt } = await initialize(artifactToolsEnabled, agent);
    expect(tools.has('create_artifact')).toBe(agent.gets === 'the tools');
    expect(prompt.includes(V1_PROMPT)).toBe(agent.gets === 'the v1 prompt');
  });

  it('keeps v1 when the role cannot be read and no tool is added', async () => {
    const { tools, prompt } = await initialize(true, { isRoleDown: true });
    expect(tools.size).toBe(0);
    expect(prompt).toContain(V1_PROMPT);
  });

  it('offers no create_artifact to a role that may not create', async () => {
    const { tools } = await initialize(true, { create: false });
    expect(tools.has('create_artifact')).toBe(false);
    expect(tools.has('update_artifact')).toBe(true);
  });

  it('offers files of the sandbox to an agent that has one of its own', async () => {
    const offered = async (options: { code?: boolean; shareFiles?: boolean }) => {
      const { tools } = await initialize(true, options);
      return JSON.stringify(tools.get('update_artifact')).includes('from_workspace');
    };
    expect(await offered({ code: true })).toBe(true);
    expect(await offered({})).toBe(false);
    expect(await offered({ code: true, shareFiles: true })).toBe(false);
  });

  it('applies the options of the marker, but never opens the tools to code', async () => {
    const options = { defer_loading: true, allowed_callers: ['code_execution' as const] };
    const { tools } = await initialize(true, { tool_options: { artifact_tools: options } });
    expect(tools.get('update_artifact')).toMatchObject({
      defer_loading: true,
      allowed_callers: ['direct'],
    });
  });
});

describe('initializeAgent — schedule marker', () => {
  async function initialize(
    scheduleToolsEnabled: boolean,
    options: { tool_options?: Agent['tool_options']; deferredToolsEnabled?: boolean } = {},
  ) {
    const { agent, req, res, loadTools, db } = createMocks();
    req.user = { id: 'user-1', role: 'USER' } as never;
    db.getRoleByName = jest
      .fn()
      .mockResolvedValue({ permissions: { SCHEDULES: { USE: true, CREATE: true } } });
    agent.tools = [AgentCapabilities.schedule];
    agent.tool_options = options.tool_options;
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      toolRegistry: new Map(),
      toolDefinitions: [],
      hasDeferredTools: false,
      deferredToolsEnabled: options.deferredToolsEnabled ?? true,
      scheduleToolsEnabled,
    });
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );
    return new Map((result.toolDefinitions ?? []).map((def) => [def.name, def]));
  }
  const NAMES = ['create_schedule', 'list_schedules', 'cancel_schedule'];

  it('adds the tools behind the tool search, for direct calls only', async () => {
    const tools = await initialize(true);
    for (const name of NAMES) {
      expect(tools.get(name)).toMatchObject({ defer_loading: true, allowed_callers: ['direct'] });
    }
  });

  it('adds nothing when the capability is off', async () => {
    const tools = await initialize(false);
    expect(NAMES.some((name) => tools.has(name))).toBe(false);
  });

  it('loads them at once where the agent asks for it or nothing can be deferred', async () => {
    const chosen = await initialize(true, {
      tool_options: { schedule: { defer_loading: false } },
    });
    expect(chosen.get('create_schedule')?.defer_loading).not.toBe(true);
    const plain = await initialize(true, { deferredToolsEnabled: false });
    expect(plain.get('create_schedule')?.defer_loading).not.toBe(true);
  });
});

describe('initializeAgent — subscribe marker', () => {
  async function initialize(
    subscribeToolsEnabled: boolean,
    options: { tool_options?: Agent['tool_options']; deferredToolsEnabled?: boolean } = {},
  ) {
    const { agent, req, res, loadTools, db } = createMocks();
    req.user = { id: 'user-1', role: 'USER' } as never;
    db.getRoleByName = jest
      .fn()
      .mockResolvedValue({ permissions: { AGENT_EVENTS: { USE: true, CREATE: true } } });
    agent.tools = [AgentCapabilities.subscribe];
    agent.tool_options = options.tool_options;
    loadTools.mockResolvedValue({
      tools: [],
      toolContextMap: {},
      toolRegistry: new Map(),
      toolDefinitions: [],
      hasDeferredTools: false,
      deferredToolsEnabled: options.deferredToolsEnabled ?? true,
      subscribeToolsEnabled,
    });
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
      },
      db,
    );
    return new Map((result.toolDefinitions ?? []).map((def) => [def.name, def]));
  }
  const NAMES = ['find_subscriptions', 'subscribe', 'unsubscribe'];

  it('adds the tools behind the tool search, for direct calls only', async () => {
    const tools = await initialize(true);
    for (const name of NAMES) {
      expect(tools.get(name)).toMatchObject({ defer_loading: true, allowed_callers: ['direct'] });
    }
  });

  it('adds nothing when the capability is off', async () => {
    const tools = await initialize(false);
    expect(NAMES.some((name) => tools.has(name))).toBe(false);
  });

  it('loads them at once where the agent asks for it or nothing can be deferred', async () => {
    const chosen = await initialize(true, {
      tool_options: { subscribe: { defer_loading: false } },
    });
    expect(chosen.get('subscribe')?.defer_loading).not.toBe(true);
    const plain = await initialize(true, { deferredToolsEnabled: false });
    expect(plain.get('subscribe')?.defer_loading).not.toBe(true);
  });
});

describe('initializeAgent skill authoring on temporary turns', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  type Turn = { isTemporary?: boolean; retentionMode?: RetentionMode };

  async function skillTools({ isTemporary, retentionMode }: Turn) {
    const { agent, req, res, loadTools, db } = createMocks();
    agent.tools = [];
    const { Types } = await import('mongoose');
    const skillId = new Types.ObjectId();
    const author = { toString: () => req.user?.id } as unknown as import('mongoose').Types.ObjectId;
    const appConfig = (retentionMode ? { interfaceConfig: { retentionMode } } : {}) as AppConfig;
    Object.assign(req, { body: { isTemporary } as RequestBody, config: appConfig });
    const result = await initializeAgent(
      {
        req,
        res,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        codeEnvAvailable: false,
        accessibleSkillIds: [skillId],
        skillAuthoringAvailable: true,
      },
      {
        ...db,
        listSkillsByAccess: jest.fn().mockResolvedValue({
          skills: [{ _id: skillId, name: 'notes', description: 'Take notes.', author }],
          has_more: false,
          after: null,
        }),
      },
    );
    const names = (result.toolDefinitions ?? []).map((tool) => tool.name);
    return {
      readable: names.includes('skill') && names.includes('read_file'),
      writers: names.filter((name) => name === 'create_file' || name === 'edit_file'),
      available: result.skillAuthoringAvailable,
    };
  }

  it.each([
    ['a normal turn', { isTemporary: false }, true],
    ['a temporary chat', { isTemporary: true }, false],
    ['forced ephemeral retention', { retentionMode: RetentionMode.EPHEMERAL }, false],
  ])('offers skill authoring only outside temporary turns: %s', async (_name, turn, offered) => {
    await expect(skillTools(turn)).resolves.toEqual({
      readable: true,
      writers: offered ? ['create_file', 'edit_file'] : [],
      available: offered,
    });
  });
});

describe('initializeAgent Google baseURL propagation', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    process.env.GOOGLE_KEY = 'test-google-key';
    delete process.env.GOOGLE_REVERSE_PROXY;
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it.each<[string, string, EModelEndpoint]>([
    ['chat', String(Constants.EPHEMERAL_AGENT_ID), EModelEndpoint.google],
    ['agents', 'agent_google_1', EModelEndpoint.agents],
  ])(
    'propagates endpoints.google.baseURL to the built Google client on the %s path',
    async (_label, agentId, endpoint) => {
      const configuredBaseURL = 'https://google-gateway.example.test';
      const { agent, req, res, loadTools, db } = createMocks({
        provider: Providers.GOOGLE,
        model: 'gemini-2.5-flash',
      });
      agent.id = agentId;
      req.config = {
        endpoints: {
          [EModelEndpoint.google]: { baseURL: configuredBaseURL },
        },
      } as AppConfig;
      mockGetProviderConfig.mockImplementationOnce(
        jest.requireActual<typeof import('~/endpoints')>('~/endpoints').getProviderConfig,
      );

      const initialized = await initializeAgent(
        {
          req,
          res,
          agent,
          loadTools,
          endpointOption: { endpoint },
          allowedProviders: new Set([Providers.GOOGLE]),
          isInitialAgent: true,
        },
        db,
      );

      expect(initialized.model_parameters).toHaveProperty('baseUrl', configuredBaseURL);
      const client = initializeModel({
        provider: Providers.GOOGLE,
        clientOptions: initialized.model_parameters as GoogleClientOptions,
      }) as { transport?: { options?: { baseUrl?: string } } };
      expect(client.transport?.options?.baseUrl).toBe(configuredBaseURL);
    },
  );
});
