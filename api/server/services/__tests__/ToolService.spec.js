const { createHash } = require('node:crypto');
const { Constants: AgentConstants } = require('@librechat/agents');
const {
  Tools,
  Constants,
  ResourceType,
  ErrorTypes,
  Permissions,
  EToolResources,
  EModelEndpoint,
  isActionTool,
  actionDelimiter,
  PermissionTypes,
  AgentCapabilities,
  defaultAgentCapabilities,
} = require('librechat-data-provider');
const { asTurn } = require('../../../test/helpers/turn');

const mockGetEndpointsConfig = jest.fn();
const mockGetAppConfig = jest.fn();
const mockGetMCPServerTools = jest.fn();
const mockGetCachedTools = jest.fn();
const mockSendEvent = jest.fn();
const mockEmitChunk = jest.fn();
const mockCreateAttachedWorkspaceBashTool = jest.fn(() => ({ name: AgentConstants.BASH_TOOL }));
const mockLaneGitRecorder = jest.fn();
const mockCreateLaneGitRecorder = jest.fn(() => mockLaneGitRecorder);
const mockSetConvoLaneGit = jest.fn();
const mockGetConvoLaneContext = jest.fn();
const mockReserveConvoLaneGitSeq = jest.fn();
const attachedWorkspaceOperations = [
  'read_file',
  'search_text',
  'list_files',
  'write_file',
  'preview_edit',
  'edit_file',
  'execute_command',
];
const fingerprint = (...parts) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const attachedEnvironment = (overrides = {}) => ({
  id: 'personal-machine',
  name: 'Personal machine',
  type: 'attached',
  owner: 'deployment',
  baseURL: 'http://attached-code.test/v1',
  workerId: 'worker-abc',
  ...overrides,
});
const mockResolveCodeExecutionWorkspaceContext = jest.fn(async ({ context }) => {
  if (context.environmentType !== 'attached') {
    return context;
  }
  const environmentId = context.environmentId ?? 'personal-machine';
  return {
    ...context,
    environmentId,
    codeWorkspace: {
      environmentId,
      workspaceId: 'project-a',
      operations: attachedWorkspaceOperations,
    },
  };
});
const mockPrimeSearchFiles = jest.fn().mockResolvedValue({});
const mockPrimeCodeFiles = jest.fn().mockResolvedValue({});
jest.mock('~/server/services/Config', () => ({
  getEndpointsConfig: (...args) => mockGetEndpointsConfig(...args),
  getAppConfig: (...args) => mockGetAppConfig(...args),
  getMCPServerTools: (...args) => mockGetMCPServerTools(...args),
  getCachedTools: (...args) => mockGetCachedTools(...args),
}));

const mockLoadToolDefinitions = jest.fn();
const mockGetUserMCPAuthMap = jest.fn();
const mockReadServerKey = jest.fn();
const mockCreateRepositoryInstructionSource = jest.fn();
jest.mock('@librechat/api', () => ({
  ...jest.requireActual('@librechat/api'),
  openActionMetadata: (...args) => mockOpenActionMetadata(...args),
  createRepositoryInstructionSource: (...args) => {
    mockCreateRepositoryInstructionSource(...args);
    return jest.requireActual('@librechat/api').createRepositoryInstructionSource(...args);
  },
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
  selectMCPUpstreamTokenProvider: ({
    upstreamTokenProvider,
    upstreamTokenProviderResolver,
    createSessionProvider,
  }) =>
    upstreamTokenProviderResolver
      ? upstreamTokenProvider
      : (upstreamTokenProvider ?? createSessionProvider()),
  loadToolDefinitions: (...args) => mockLoadToolDefinitions(...args),
  getUserMCPAuthMap: (...args) => mockGetUserMCPAuthMap(...args),
  createServerKeyReader: () => mockReadServerKey,
  createAuthIdentityContext: ({ user, tenantId }) => ({
    appUserId: user?._id?.toString?.() ?? user?.id,
    openidSubject: user?.openidId,
    tenantId: tenantId ?? user?.tenantId,
    openidIssuer: user?.openidIssuer,
  }),
  sendEvent: (...args) => mockSendEvent(...args),
  GenerationJobManager: {
    emitChunk: (...args) => mockEmitChunk(...args),
  },
  resolveCodeExecutionWorkspaceContext: (...args) =>
    mockResolveCodeExecutionWorkspaceContext(...args),
  createAttachedWorkspaceBashTool: (...args) => mockCreateAttachedWorkspaceBashTool(...args),
  createLaneGitRecorder: (...args) => mockCreateLaneGitRecorder(...args),
}));

const mockLoadToolsUtil = jest.fn();
jest.mock('~/app/clients/tools/util', () => ({
  loadTools: (...args) => mockLoadToolsUtil(...args),
}));

const mockLoadActionSets = jest.fn();
const mockDomainParser = jest.fn();
const mockLegacyDomainEncode = jest.fn();
const mockOpenActionMetadata = jest.fn();
const mockCreateActionTool = jest.fn();
const mockGetServerConfig = jest.fn();
const mockFlowManager = { getFlowState: jest.fn() };
const mockResolveConfigServers = jest.fn();
const mockResolveMcpServerNames = jest.fn();
const mockUserCanUseMCPServers = jest.fn().mockResolvedValue(true);
jest.mock('~/server/services/Tools/credentials', () => ({
  loadAuthValues: jest.fn().mockResolvedValue({}),
}));
jest.mock('~/server/services/Tools/search', () => ({
  createOnSearchResults: jest.fn(),
}));
jest.mock('~/server/services/Tools/mcp', () => ({
  reinitMCPServer: jest.fn(),
}));
jest.mock('~/server/services/Files/process', () => ({
  processFileURL: jest.fn(),
  uploadImageBuffer: jest.fn(),
}));
jest.mock('~/app/clients/tools/util/fileSearch', () => ({
  primeFiles: (...args) => mockPrimeSearchFiles(...args),
}));
jest.mock('~/server/services/Files/Code/process', () => ({
  primeFiles: (...args) => mockPrimeCodeFiles(...args),
}));
jest.mock('../ActionService', () => ({
  loadActionSets: (...args) => mockLoadActionSets(...args),
  createActionTool: (...args) => mockCreateActionTool(...args),
  domainParser: (...args) => mockDomainParser(...args),
  legacyDomainEncode: (...args) => mockLegacyDomainEncode(...args),
}));
const mockGetRoleByName = jest.fn();
jest.mock('~/models', () => ({
  findPluginAuthsByKeys: jest.fn(),
  getRoleByName: (...args) => mockGetRoleByName(...args),
  setConvoLaneGit: (...args) => mockSetConvoLaneGit(...args),
  getConvoLaneContext: (...args) => mockGetConvoLaneContext(...args),
  reserveConvoLaneGitSeq: (...args) => mockReserveConvoLaneGitSeq(...args),
}));
jest.mock('~/config', () => ({
  getFlowStateManager: jest.fn(() => mockFlowManager),
  getMCPServersRegistry: jest.fn(() => ({
    getServerConfig: (...args) => mockGetServerConfig(...args),
  })),
}));
jest.mock('~/server/services/MCP', () => ({
  resolveConfigServers: (...args) => mockResolveConfigServers(...args),
  resolveMcpServerNames: (...args) => mockResolveMcpServerNames(...args),
  resolveMcpServerContext: async (...args) => {
    const configServers = (await mockResolveConfigServers(...args)) ?? {};
    const serverNames = Object.keys(configServers);
    return { configServers, serverNames, rawServerNames: serverNames };
  },
  /** Mirrors the real resolver's shape; these fixtures use safe names, so the
   *  raw set is always the complete audit. */
  resolveCollisionAuditNames: jest.fn(async ({ rawServerNames, accessibleServerNames }) => ({
    names: accessibleServerNames?.length ? accessibleServerNames : rawServerNames,
    complete: true,
  })),
  createMCPPermissionContext: jest.fn((req) => ({
    canUseServers: (user) => mockUserCanUseMCPServers(user, req),
  })),
  userCanUseMCPServers: mockUserCanUseMCPServers,
}));
jest.mock('~/cache', () => ({
  getLogStores: jest.fn(() => ({})),
}));
const {
  loadAgentTools,
  loadToolsForExecution,
  resolveAgentCapabilities,
} = require('../ToolService');
const { createOnSearchResults } = require('~/server/services/Tools/search');
const { reinitMCPServer } = require('~/server/services/Tools/mcp');
const { noteMCPLoadFailure, MCPOAuthDeferredError, PENDING_STALE_MS } = require('@librechat/api');

/** Role document shape `checkAccess` reads; all three role-gated tools granted. */
function buildRole(overrides = {}) {
  return {
    name: 'USER',
    permissions: {
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      ...overrides,
    },
  };
}

function createMockReq(capabilities) {
  return {
    user: { id: 'user_123', role: 'USER' },
    config: {
      endpoints: {
        [EModelEndpoint.agents]: {
          capabilities,
        },
      },
    },
  };
}

function createEndpointsConfig(capabilities) {
  return {
    [EModelEndpoint.agents]: { capabilities },
  };
}

beforeAll(() => {
  process.env.GITHUB_TOKEN = process.env.GITHUB_TOKEN || 'ghp_test';
});

describe('ToolService - Action Capability Gating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLoadToolDefinitions.mockResolvedValue({
      toolDefinitions: [],
      toolRegistry: new Map(),
      hasDeferredTools: false,
    });
    mockLoadToolsUtil.mockResolvedValue({ loadedTools: [], toolContextMap: {} });
    mockLoadActionSets.mockResolvedValue([]);
    mockOpenActionMetadata.mockImplementation(async ({ metadata }) => metadata);
    mockGetMCPServerTools.mockResolvedValue(null);
    mockGetCachedTools.mockResolvedValue(null);
    mockGetUserMCPAuthMap.mockResolvedValue({});
    mockGetRoleByName.mockResolvedValue(buildRole());
    mockGetServerConfig.mockImplementation(async (name, _userId, candidates) => candidates?.[name]);
    mockFlowManager.getFlowState.mockResolvedValue(undefined);
    mockResolveConfigServers.mockResolvedValue({});
    mockResolveMcpServerNames.mockResolvedValue([]);
    mockPrimeSearchFiles.mockResolvedValue({});
    mockPrimeCodeFiles.mockResolvedValue({});
  });

  describe('resolveAgentCapabilities', () => {
    it('should return capabilities from endpoints config', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await resolveAgentCapabilities(req, req.config, 'agent_123');

      expect(result).toBeInstanceOf(Set);
      expect(result.has(AgentCapabilities.tools)).toBe(true);
      expect(result.has(AgentCapabilities.actions)).toBe(true);
      expect(result.has(AgentCapabilities.web_search)).toBe(false);
    });

    it('should fall back to default capabilities for ephemeral agents with empty config', async () => {
      const req = createMockReq(defaultAgentCapabilities);
      mockGetEndpointsConfig.mockResolvedValue({});

      const result = await resolveAgentCapabilities(req, req.config, Constants.EPHEMERAL_AGENT_ID);

      for (const cap of defaultAgentCapabilities) {
        expect(result.has(cap)).toBe(true);
      }
    });

    it('should return empty set when no capabilities and not ephemeral', async () => {
      const req = createMockReq([]);
      mockGetEndpointsConfig.mockResolvedValue({});

      const result = await resolveAgentCapabilities(req, req.config, 'agent_123');

      expect(result.size).toBe(0);
    });
  });

  it.each([true, false])(
    'starts repository instructions with the agent preference and endpoint limits (definitionsOnly=%s)',
    async (definitionsOnly) => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      const repositoryInstructions = { timeoutMs: 500, maxBytes: 4096 };
      req.config.endpoints[EModelEndpoint.agents].codeApiMaxRetryWaitMs = 0;
      req.config.endpoints[EModelEndpoint.agents].repositoryInstructions = repositoryInstructions;
      req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
        environments: [attachedEnvironment()],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const signal = new AbortController().signal;

      const result = await loadAgentTools({
        req,
        res: {},
        signal,
        agent: {
          id: 'attached-agent',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          code_environment_id: 'personal-machine',
          repositoryInstructions: 'defer',
        },
        definitionsOnly,
      });

      expect(mockCreateRepositoryInstructionSource).toHaveBeenCalledTimes(1);
      expect(mockCreateRepositoryInstructionSource).toHaveBeenCalledWith(
        expect.objectContaining({
          codeApiMaxRetryWaitMs: 0,
          mode: 'defer',
          config: repositoryInstructions,
          signal,
        }),
      );
      expect(result.repositoryInstructionSource).toEqual({ load: expect.any(Function) });
    },
  );

  describe('isActionTool — cross-delimiter collision guard', () => {
    it('should identify real action tools', () => {
      expect(isActionTool(`get_weather${actionDelimiter}api_example_com`)).toBe(true);
      expect(isActionTool(`fetch_data${actionDelimiter}my---domain---com`)).toBe(true);
    });

    it('should identify action tools whose operationId contains _mcp_', () => {
      expect(isActionTool(`sync_mcp_state${actionDelimiter}api---example---com`)).toBe(true);
      expect(isActionTool(`get_mcp_config${actionDelimiter}internal---api---com`)).toBe(true);
    });

    it('should reject MCP tools whose name ends with _action', () => {
      expect(isActionTool(`get_action${Constants.mcp_delimiter}myserver`)).toBe(false);
      expect(isActionTool(`fetch_action${Constants.mcp_delimiter}server_name`)).toBe(false);
      expect(isActionTool(`retrieve_action${Constants.mcp_delimiter}srv`)).toBe(false);
    });

    it('should reject MCP tools with _action_ in the middle of their name', () => {
      expect(isActionTool(`get_action_data${Constants.mcp_delimiter}myserver`)).toBe(false);
      expect(isActionTool(`create_action_item${Constants.mcp_delimiter}server`)).toBe(false);
    });

    it('should reject tools without the action delimiter', () => {
      expect(isActionTool('calculator')).toBe(false);
      expect(isActionTool(`web_search${Constants.mcp_delimiter}myserver`)).toBe(false);
    });

    it('known limitation: non-RFC domain with _mcp_ substring yields false negative', () => {
      // RFC 952/1123 prohibit underscores in hostnames, so this is not expected in practice.
      // Encoded domain `api_mcp_internal_com` places `_mcp_` after `_action_`, which
      // the guard interprets as the MCP suffix.
      const edgeCaseTool = `getData${actionDelimiter}api_mcp_internal_com`;
      expect(isActionTool(edgeCaseTool)).toBe(false);
    });
  });

  describe('loadAgentTools tool-resource content protection', () => {
    const opaqueFileFilters = {
      files: {
        pii: {
          fields: ['content'],
          starterPatterns: ['sk_prefix'],
          uninspectable: 'block',
        },
      },
    };

    const patternFilters = (source, fields, regex) => ({
      [source]: {
        pii: {
          fields,
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex }],
        },
      },
    });

    it.each([true, false])(
      'blocks historical execute-code resources before code-file priming (definitionsOnly=%s)',
      async (definitionsOnly) => {
        const privateFileId = 'file-historical-code';
        const req = createMockReq([AgentCapabilities.execute_code]);
        req.config.filters = opaqueFileFilters;
        mockGetEndpointsConfig.mockResolvedValue(
          createEndpointsConfig([AgentCapabilities.execute_code]),
        );

        await expect(
          loadAgentTools({
            req,
            res: {},
            agent: { id: 'agent_code', tools: [Tools.execute_code] },
            tool_resources: {
              [EToolResources.execute_code]: { file_ids: [privateFileId] },
            },
            definitionsOnly,
          }),
        ).rejects.toMatchObject({
          code: 'content_filter_uninspectable',
          message: expect.not.stringContaining(privateFileId),
        });

        expect(mockLoadToolDefinitions).not.toHaveBeenCalled();
        expect(mockPrimeCodeFiles).not.toHaveBeenCalled();
        expect(mockPrimeSearchFiles).not.toHaveBeenCalled();
      },
    );

    it.each([true, false])(
      'blocks historical file-search resources before search-file priming (definitionsOnly=%s)',
      async (definitionsOnly) => {
        const privateFileId = 'file-historical-search';
        const req = createMockReq([AgentCapabilities.file_search]);
        req.config.filters = opaqueFileFilters;
        mockGetEndpointsConfig.mockResolvedValue(
          createEndpointsConfig([AgentCapabilities.file_search]),
        );

        await expect(
          loadAgentTools({
            req,
            res: {},
            agent: { id: 'agent_search', tools: [Tools.file_search] },
            tool_resources: {
              [EToolResources.file_search]: { file_ids: [privateFileId] },
            },
            definitionsOnly,
          }),
        ).rejects.toMatchObject({
          code: 'content_filter_uninspectable',
          message: expect.not.stringContaining(privateFileId),
        });

        expect(mockLoadToolDefinitions).not.toHaveBeenCalled();
        expect(mockPrimeCodeFiles).not.toHaveBeenCalled();
        expect(mockPrimeSearchFiles).not.toHaveBeenCalled();
      },
    );

    it('does not apply prompt policy to canonical file-resource content', async () => {
      const privateFilename = 'PRIVATE-FILE.txt';
      const req = createMockReq([AgentCapabilities.file_search]);
      req.config.filters = patternFilters('prompts', ['name'], privateFilename);
      mockGetEndpointsConfig.mockResolvedValue(
        createEndpointsConfig([AgentCapabilities.file_search]),
      );

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_search', tools: [Tools.file_search] },
          tool_resources: {
            [EToolResources.file_search]: {
              files: [{ file_id: 'file-safe', filename: privateFilename }],
            },
          },
          definitionsOnly: true,
        }),
      ).resolves.toBeDefined();

      expect(mockPrimeSearchFiles).toHaveBeenCalledTimes(1);
      expect(mockPrimeCodeFiles).not.toHaveBeenCalled();
    });

    it('does not apply an unselected file field to canonical resource content', async () => {
      const privateContent = 'PRIVATE-CONTENT';
      const req = createMockReq([AgentCapabilities.execute_code]);
      req.config.filters = patternFilters('files', ['name'], privateContent);
      mockGetEndpointsConfig.mockResolvedValue(
        createEndpointsConfig([AgentCapabilities.execute_code]),
      );

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_code', tools: [Tools.execute_code] },
          tool_resources: {
            [EToolResources.execute_code]: {
              files: [
                {
                  file_id: 'file-safe',
                  filename: 'safe.txt',
                  text: privateContent,
                },
              ],
            },
          },
          definitionsOnly: true,
        }),
      ).resolves.toBeDefined();

      expect(mockPrimeCodeFiles).toHaveBeenCalledTimes(1);
      expect(mockPrimeSearchFiles).not.toHaveBeenCalled();
    });

    it('does not log raw code-file priming errors', async () => {
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'PRIVATE-CODE-FILE-PROVIDER-ECHO';
      const errorSpy = jest.spyOn(logger, 'error');
      const providerError = Object.assign(new Error(`Provider echoed ${rawValue}`), {
        response: { status: 502, data: { file: rawValue } },
      });
      mockPrimeCodeFiles.mockRejectedValueOnce(providerError);
      const req = createMockReq([AgentCapabilities.execute_code]);
      mockGetEndpointsConfig.mockResolvedValue(
        createEndpointsConfig([AgentCapabilities.execute_code]),
      );

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_code', tools: [Tools.execute_code] },
        tool_resources: {
          [EToolResources.execute_code]: { file_ids: ['file-safe'] },
        },
        definitionsOnly: true,
      });

      expect(errorSpy).toHaveBeenCalledWith(
        '[loadToolDefinitionsWrapper] Error priming code files:',
        { type: 'Error', status: 502 },
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(rawValue);
      errorSpy.mockRestore();
    });

    it('does not log raw search-file priming errors', async () => {
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'PRIVATE-SEARCH-FILE-PROVIDER-ECHO';
      const errorSpy = jest.spyOn(logger, 'error');
      const providerError = Object.assign(new Error(`Provider echoed ${rawValue}`), {
        response: { status: 503, data: { file: rawValue } },
      });
      mockPrimeSearchFiles.mockRejectedValueOnce(providerError);
      const req = createMockReq([AgentCapabilities.file_search]);
      mockGetEndpointsConfig.mockResolvedValue(
        createEndpointsConfig([AgentCapabilities.file_search]),
      );

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_search', tools: [Tools.file_search] },
        tool_resources: {
          [EToolResources.file_search]: { file_ids: ['file-safe'] },
        },
        definitionsOnly: true,
      });

      expect(errorSpy).toHaveBeenCalledWith(
        '[loadToolDefinitionsWrapper] Error priming search files:',
        { type: 'Error', status: 503 },
      );
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(rawValue);
      errorSpy.mockRestore();
    });
  });

  describe('loadAgentTools (definitionsOnly=true) — action tool filtering', () => {
    const actionToolName = `get_weather${actionDelimiter}api_example_com`;
    const regularTool = 'calculator';

    it('should preserve the remote-agent permission boundary while priming files', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.file_search,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const tool_resources = {
        file_search: { file_ids: ['search-file'] },
        execute_code: { file_ids: ['code-file'] },
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code] },
        tool_resources,
        agentResourceType: ResourceType.REMOTE_AGENT,
        definitionsOnly: true,
      });

      const expectedParams = {
        req,
        tool_resources,
        agentId: 'agent_123',
        agentResourceType: ResourceType.REMOTE_AGENT,
      };
      expect(mockPrimeSearchFiles).toHaveBeenCalledWith(expectedParams);
      expect(mockPrimeCodeFiles).toHaveBeenCalledWith({
        ...expectedParams,
        codeApiBaseUrl: 'https://api.librechat.ai/v1',
        executionProfile: 'default',
        codeFileLocation: 'sandbox',
      });
    });

    it('primes code files through the initializer-selected stateful route', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.execute_code];
      const req = createMockReq(capabilities);
      const tool_resources = { execute_code: { file_ids: ['stateful-file'] } };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'stateful-agent', tools: [Tools.execute_code] },
        tool_resources,
        definitionsOnly: true,
        codeExecutionContext: {
          baseUrl: 'https://stateful-code.example.com',
          codeSessionKey: 'execute_code:stateful:v2:user:abc',
          executionProfile: 'stateful',
          runtimeSessionHint: 'v2:user:abc',
          statefulSessions: true,
          bridgeWorkerId: 'worker-abc',
        },
      });

      expect(mockPrimeCodeFiles).toHaveBeenCalledWith({
        req,
        tool_resources,
        agentId: 'stateful-agent',
        agentResourceType: undefined,
        codeApiBaseUrl: 'https://stateful-code.example.com',
        executionProfile: 'stateful',
        bridgeWorkerId: 'worker-abc',
        codeFileLocation: 'sandbox',
      });
    });

    it('primes code files for an attached workspace as unavailable to workspace tools', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.execute_code];
      const req = createMockReq(capabilities);
      req.body = {
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      const tool_resources = { execute_code: { file_ids: ['attached-file'] } };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'attached-agent', tools: [Tools.execute_code] },
        tool_resources,
        definitionsOnly: true,
        codeExecutionContext: {
          baseUrl: 'http://attached-code.test/v1',
          codeSessionKey: 'execute_code:stateful:attached',
          executionProfile: 'stateful',
          statefulSessions: true,
          environmentType: 'attached',
          environmentId: 'personal-machine',
          bridgeWorkerId: 'worker-abc',
        },
      });

      expect(mockPrimeCodeFiles).toHaveBeenCalledWith(
        expect.objectContaining({
          tool_resources,
          bridgeWorkerId: 'worker-abc',
          codeFileLocation: 'programmatic',
        }),
      );
    });

    it('propagates a typed CodeAPI resource recovery failure before model invocation', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.execute_code];
      const req = createMockReq(capabilities);
      const resourceRecoveryError = Object.assign(new Error('resource recovery required'), {
        code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      });
      mockPrimeCodeFiles.mockRejectedValueOnce(resourceRecoveryError);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: {
            id: 'agent_123',
            tools: [Tools.execute_code, 'run_query_mcp_warehouse'],
          },
          tool_resources: { execute_code: { file_ids: ['stale-file'] } },
          definitionsOnly: true,
        }),
      ).rejects.toBe(resourceRecoveryError);
    });

    it('should exclude action tools from definitions when actions capability is disabled', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, actionToolName] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(regularTool);
      expect(callArgs.tools).not.toContain(actionToolName);
    });

    it('puts the local turn date in the web search instructions by default', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      req.body = { timezone: 'America/Los_Angeles' };
      req.conversationCreatedAt = '2026-08-25T10:00:00.000Z';
      req.turnStartedAt = Date.parse('2026-08-31T06:20:00.000Z');
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        definitionsOnly: true,
      });

      expect(result.toolContextMap[Tools.web_search]).toContain(
        'Current Date: 2026-08-30 (Sunday)',
      );
      expect(result.dynamicToolContextMap?.[Tools.web_search]).toBeUndefined();
    });

    it('dates the web search context by the conversation start with stableContext', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      req.config.endpoints[EModelEndpoint.agents].promptCache = { stableContext: true };
      req.conversationCreatedAt = '2026-08-25T10:00:00.000Z';
      req.turnStartedAt = Date.parse('2026-08-31T06:20:00.000Z');
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        definitionsOnly: true,
      });

      expect(result.dynamicToolContextMap[Tools.web_search]).toContain('2026-08-25T10:00:00.000Z');
    });

    it('should include action tools in definitions when actions capability is enabled', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, actionToolName] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(regularTool);
      expect(callArgs.tools).toContain(actionToolName);
    });

    it('blocks a persisted action schema before domain parsing during definition loading', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      req.config.filters = {
        toolArguments: {
          pii: {
            fields: ['arguments'],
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
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_private_schema',
          metadata: {
            domain: 'https://api.example.com',
            raw_spec: '{"description":"PRIVATE-SCHEMA"}',
          },
        },
      ]);
      mockLoadToolDefinitions.mockImplementationOnce(async (_options, dependencies) => {
        await dependencies.getActionToolDefinitions('agent_123', [actionToolName]);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [actionToolName] },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: {
          source: 'tool_argument',
          field: 'arguments',
        },
      });

      expect(mockOpenActionMetadata).not.toHaveBeenCalled();
      expect(mockDomainParser).not.toHaveBeenCalled();
    });

    it('blocks decrypted persisted action secrets before definition-time domain work', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      req.config.filters = {
        actionMetadata: {
          pii: {
            fields: ['api_key'],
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
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const metadata = {
        domain: 'https://api.example.com',
        raw_spec: '{}',
        api_key: 'encrypted-value',
      };
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_private_auth',
          metadata,
        },
      ]);
      mockOpenActionMetadata.mockResolvedValue({
        ...metadata,
        api_key: 'PRIVATE-AUTH',
      });
      mockLoadToolDefinitions.mockImplementationOnce(async (_options, dependencies) => {
        await dependencies.getActionToolDefinitions('agent_123', [actionToolName]);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [actionToolName] },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: {
          source: 'action_metadata',
          field: 'api_key',
        },
      });

      expect(mockOpenActionMetadata).toHaveBeenCalledWith(expect.objectContaining({ metadata }));
      expect(mockDomainParser).not.toHaveBeenCalled();
    });

    it.each([
      [
        'inactive secret-field policy',
        {
          actionMetadata: {
            pii: {
              fields: ['api_key'],
              starterPatterns: [],
            },
          },
        },
      ],
      [
        'active plaintext-field policy',
        {
          actionMetadata: {
            pii: {
              fields: ['raw_spec'],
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
      ],
    ])('does not decrypt action metadata for an %s', async (_label, filters) => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      req.config.filters = filters;
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolDefinitions.mockReset().mockResolvedValue({
        toolDefinitions: [],
        toolRegistry: new Map(),
        hasDeferredTools: false,
      });
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_safe_metadata',
          metadata: {
            domain: 'https://api.example.com',
            raw_spec: '{}',
            api_key: 'encrypted-value',
          },
        },
      ]);

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [actionToolName] },
        definitionsOnly: true,
      });

      expect(mockOpenActionMetadata).not.toHaveBeenCalled();
    });

    it('blocks persisted action metadata before MCP definition initialization', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      const mcpTool = `search${Constants.mcp_delimiter}private-server`;
      req.config.filters = {
        actionMetadata: {
          pii: {
            fields: ['raw_spec'],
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
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_private_before_mcp',
          metadata: {
            domain: 'https://api.example.com',
            raw_spec: '{"description":"PRIVATE-ACTION"}',
          },
        },
      ]);
      mockLoadToolDefinitions.mockImplementationOnce(async (options, dependencies) => {
        await dependencies.getOrFetchMCPServerTools(options.userId, 'private-server');
        await dependencies.getActionToolDefinitions('agent_123', [actionToolName]);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [mcpTool, actionToolName] },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: {
          source: 'action_metadata',
          field: 'raw_spec',
        },
      });

      expect(mockLoadToolDefinitions).not.toHaveBeenCalled();
      expect(mockGetUserMCPAuthMap).not.toHaveBeenCalled();
      expect(mockResolveConfigServers).not.toHaveBeenCalled();
      expect(reinitMCPServer).not.toHaveBeenCalled();
    });

    it('should exclude ask_user_question when its capability is disabled (even if tools is enabled)', async () => {
      // ask_user_question is gated by its OWN capability, like execute_code —
      // NOT the generic `tools` capability. Here `tools` is on but the ask
      // capability is not, so the tool must be filtered out.
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, 'ask_user_question'] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(regularTool);
      expect(callArgs.tools).not.toContain('ask_user_question');
    });

    it('should include ask_user_question when its capability is enabled', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.ask_user_question];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, 'ask_user_question'] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain('ask_user_question');
    });

    it.each([
      ['capability off', false, [AgentCapabilities.tools], true],
      [
        'AGENTS.USE denied',
        false,
        [AgentCapabilities.tools, AgentCapabilities.agent_builder],
        false,
      ],
      [
        'capability on and AGENTS.USE granted',
        true,
        [AgentCapabilities.tools, AgentCapabilities.agent_builder],
        true,
      ],
    ])('agent_builder marker: %s', async (_label, kept, capabilities, agentsUse) => {
      mockGetRoleByName.mockResolvedValue(
        buildRole({ [PermissionTypes.AGENTS]: { [Permissions.USE]: agentsUse } }),
      );
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, AgentCapabilities.agent_builder] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(regularTool);
      expect(callArgs.tools.includes(AgentCapabilities.agent_builder)).toBe(kept);
    });

    it('should not filter MCP tools whose name contains _action (cross-delimiter collision)', async () => {
      const mcpToolWithAction = `get_action${Constants.mcp_delimiter}myserver`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, mcpToolWithAction] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(mcpToolWithAction);
      expect(callArgs.tools).toContain(regularTool);
    });

    it('fails initialization when an explicitly selected MCP tool cannot be resolved', async () => {
      const mcpTool = `search${Constants.mcp_delimiter}warehouse`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockResolveConfigServers.mockResolvedValue({
        warehouse: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/warehouse',
        },
      });
      mockLoadToolDefinitions.mockResolvedValueOnce({
        toolDefinitions: [],
        toolRegistry: new Map(),
        hasDeferredTools: false,
        mcpResolution: { expectedToolCount: 1, resolvedToolCount: 0 },
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', name: 'Target Agent', tools: [mcpTool] },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        statusCode: 503,
        message: expect.stringContaining('can access its selected tools'),
      });
    });

    it('fails closed when MCP definition loading throws before resolution completes', async () => {
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolDefinitions.mockRejectedValueOnce(new Error('MCP registry unavailable'));

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: {
            id: 'agent_123',
            name: 'Target Agent',
            tools: [`run_query${Constants.mcp_delimiter}warehouse`],
          },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        statusCode: 503,
        cause: expect.objectContaining({ message: 'MCP registry unavailable' }),
      });
    });

    it('allows a server pin with no explicitly selected MCP tools', async () => {
      const serverPin = `${Constants.mcp_server}${Constants.mcp_delimiter}warehouse`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolDefinitions.mockResolvedValueOnce({
        toolDefinitions: [],
        toolRegistry: new Map(),
        hasDeferredTools: false,
        mcpResolution: { expectedToolCount: 0, resolvedToolCount: 0 },
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [serverPin] },
          definitionsOnly: true,
        }),
      ).resolves.toMatchObject({ toolDefinitions: [] });
    });

    it('allows partial MCP resolution when at least one expected tool is available', async () => {
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolDefinitions.mockResolvedValueOnce({
        toolDefinitions: [{ name: 'list_sources_mcp_warehouse', toolType: 'mcp' }],
        toolRegistry: new Map(),
        hasDeferredTools: false,
        mcpResolution: { expectedToolCount: 2, resolvedToolCount: 1 },
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: {
            id: 'agent_123',
            tools: [
              `list_sources${Constants.mcp_delimiter}warehouse`,
              `run_query${Constants.mcp_delimiter}warehouse`,
            ],
          },
          definitionsOnly: true,
        }),
      ).resolves.toMatchObject({
        toolDefinitions: [expect.objectContaining({ name: 'list_sources_mcp_warehouse' })],
      });
    });

    it('records a server the collision audit set aside as missing configuration', async () => {
      const { resolveCollisionAuditNames } = require('~/server/services/MCP');
      const { readMCPLoad, findMCPRequestContext } = jest.requireActual('@librechat/api');
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      // `ware house` normalizes to the name `ware_house` already has, so it is shadowed.
      resolveCollisionAuditNames.mockResolvedValueOnce({
        names: ['ware_house', 'ware house'],
        complete: true,
      });
      mockLoadToolDefinitions.mockResolvedValueOnce({
        toolDefinitions: [{ name: 'list_mcp_alpha', toolType: 'mcp' }],
        toolRegistry: new Map(),
        hasDeferredTools: false,
        mcpResolution: { expectedToolCount: 1, resolvedToolCount: 1, unloaded: [] },
      });

      await loadAgentTools({
        req,
        res: {},
        agent: {
          id: 'agent_123',
          tools: [
            `list${Constants.mcp_delimiter}alpha`,
            `search${Constants.mcp_delimiter}ware house`,
          ],
        },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions.mock.calls[0][0].tools).not.toContain(
        `search${Constants.mcp_delimiter}ware house`,
      );
      expect(readMCPLoad(findMCPRequestContext(req))).toEqual([
        { server: 'ware house', agentId: 'agent_123', status: 'mcp_configuration_missing' },
      ]);
    });

    it("refuses a strict run a server's credential stopped, naming the server", async () => {
      const {
        resolveMCPStrict,
        noteMCPLoadFailure,
        findMCPRequestContext,
        OpenIDReauthRequiredError,
      } = jest.requireActual('@librechat/api');
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      req.apiKeyId = 'key-1';
      req.apiKeyMCPStrict = true;
      await resolveMCPStrict(req, null, { getAgentApiKeyById: jest.fn() });
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolDefinitions.mockImplementationOnce(async () => {
        const error = new OpenIDReauthRequiredError('Please sign in again');
        noteMCPLoadFailure(findMCPRequestContext(req), 'warehouse', { error });
        throw error;
      });

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [`run_query${Constants.mcp_delimiter}warehouse`] },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'mcp_reauth_required',
        status: 400,
        outcomes: [{ server: 'warehouse', agentId: 'agent_123', status: 'mcp_reauth_required' }],
      });
    });

    it('should filter MCP tool definitions when user lacks MCP server use permission', async () => {
      const { userCanUseMCPServers } = require('~/server/services/MCP');
      userCanUseMCPServers.mockResolvedValueOnce(false);

      const mcpTool = `search${Constants.mcp_delimiter}myserver`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, mcpTool] },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(regularTool);
      expect(callArgs.tools).not.toContain(mcpTool);
    });

    it('fails explicitly when MCP permission filtering removes every expected tool', async () => {
      const { userCanUseMCPServers } = require('~/server/services/MCP');
      userCanUseMCPServers.mockResolvedValueOnce(false);

      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: {
            id: 'agent_123',
            tools: [`run_query${Constants.mcp_delimiter}warehouse`],
          },
          definitionsOnly: true,
        }),
      ).rejects.toMatchObject({
        code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        statusCode: 503,
      });
      expect(mockLoadToolDefinitions).not.toHaveBeenCalled();
    });

    it('should return actionsEnabled in the result', async () => {
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool] },
        definitionsOnly: true,
      });

      expect(result.actionsEnabled).toBe(false);
    });

    it('emits separate MCP OAuth login steps and completion events for multiple pending servers', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      const res = { writableEnded: false };
      const servers = ['ELI', 'Vespa'];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      mockResolveConfigServers.mockResolvedValue(
        Object.fromEntries(
          servers.map((serverName) => [
            serverName,
            {
              type: 'streamable-http',
              url: `https://mcp.example.com/${serverName}`,
              requiresOAuth: true,
            },
          ]),
        ),
      );

      mockLoadToolDefinitions
        .mockImplementationOnce(async (_args, deps) => {
          await deps.getOrFetchMCPServerTools(req.user.id, servers[0]);
          await deps.getOrFetchMCPServerTools(req.user.id, servers[1]);
          return {
            toolDefinitions: [],
            toolRegistry: new Map(),
            hasDeferredTools: false,
          };
        })
        .mockResolvedValue({
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        });

      reinitMCPServer.mockImplementation(
        async ({ serverName, returnOnOAuth, oauthStart, oauthEnd }) => {
          if (returnOnOAuth === false) {
            await oauthStart(`https://auth.example.com/${serverName}`);
            await oauthEnd();
            return { availableTools: { [`tool_${serverName}`]: {} } };
          }

          await oauthStart(`https://auth.example.com/${serverName}`);
          return { availableTools: null };
        },
      );

      await loadAgentTools({
        req,
        res,
        agent: {
          id: 'agent_123',
          tools: servers.map((server) => `search${Constants.mcp_delimiter}${server}`),
        },
        definitionsOnly: true,
      });

      const runStepEvents = mockSendEvent.mock.calls
        .map(([, event]) => event)
        .filter((event) => event.data?.stepDetails?.type === 'tool_calls');
      const deltaEvents = mockSendEvent.mock.calls
        .map(([, event]) => event)
        .filter((event) => event.data?.delta?.type === 'tool_calls');
      const authDeltaEvents = deltaEvents.filter((event) => event.data.delta.auth);
      const completionEvents = mockSendEvent.mock.calls
        .map(([, event]) => event)
        .filter((event) => event.data?.result?.tool_call?.name?.startsWith('oauth'));

      expect(runStepEvents.map((event) => event.data.index)).toEqual([0, 1]);
      expect(authDeltaEvents.map((event) => event.data.id)).toEqual([
        expect.stringContaining('step_oauth_login_ELI:oauth:'),
        expect.stringContaining('step_oauth_login_Vespa:oauth:'),
      ]);
      expect(completionEvents.map((event) => event.data.result.id)).toEqual(
        authDeltaEvents.map((event) => event.data.id),
      );
      expect(completionEvents.map((event) => event.data.result.tool_call.id)).toEqual(
        runStepEvents.map((event) => event.data.stepDetails.tool_calls[0].id),
      );
    });

    it('numbers the pending MCP OAuth login steps in the order the loader looked the servers up', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      const res = { writableEnded: false };
      const servers = ['ELI', 'Vespa'];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      mockResolveConfigServers.mockResolvedValue(
        Object.fromEntries(
          servers.map((serverName) => [
            serverName,
            {
              type: 'streamable-http',
              url: `https://mcp.example.com/${serverName}`,
              requiresOAuth: true,
            },
          ]),
        ),
      );

      mockLoadToolDefinitions
        .mockImplementationOnce(async (_args, deps) => {
          /** Lookups run together, so the second server can be the first to need its sign-in. */
          await deps.getOrFetchMCPServerTools(req.user.id, servers[1]);
          await deps.getOrFetchMCPServerTools(req.user.id, servers[0]);
          return {
            toolDefinitions: [],
            toolRegistry: new Map(),
            hasDeferredTools: false,
            mcpServerLookupOrder: servers,
          };
        })
        .mockResolvedValue({
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        });

      reinitMCPServer.mockImplementation(
        async ({ serverName, returnOnOAuth, oauthStart, oauthEnd }) => {
          if (returnOnOAuth === false) {
            await oauthStart(`https://auth.example.com/${serverName}`);
            await oauthEnd();
            return { availableTools: { [`tool_${serverName}`]: {} } };
          }

          await oauthStart(`https://auth.example.com/${serverName}`);
          return { availableTools: null };
        },
      );

      await loadAgentTools({
        req,
        res,
        agent: {
          id: 'agent_123',
          tools: servers.map((server) => `search${Constants.mcp_delimiter}${server}`),
        },
        definitionsOnly: true,
      });

      const stepIndexes = Object.fromEntries(
        mockSendEvent.mock.calls
          .map(([, event]) => event)
          .filter((event) => event.data?.stepDetails?.type === 'tool_calls')
          .map((event) => [event.data.id.split(':oauth:')[0], event.data.index]),
      );
      expect(stepIndexes).toEqual({ step_oauth_login_ELI: 0, step_oauth_login_Vespa: 1 });
    });

    it('passes the configured MCP catalog lookup bound to the definitions loader and to its reload after OAuth', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      req.config.concurrency = { mcpCatalogLookups: 2 };
      const res = { writableEnded: false };
      const serverName = 'ELI';
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      mockResolveConfigServers.mockResolvedValue({
        [serverName]: {
          type: 'streamable-http',
          url: `https://mcp.example.com/${serverName}`,
          requiresOAuth: true,
        },
      });

      mockLoadToolDefinitions
        .mockImplementationOnce(async (params, deps) => {
          await deps.getOrFetchMCPServerTools(params.userId, serverName);
          return { toolDefinitions: [], toolRegistry: new Map(), hasDeferredTools: false };
        })
        .mockResolvedValue({
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        });

      reinitMCPServer.mockImplementation(async ({ returnOnOAuth, oauthStart, oauthEnd }) => {
        await oauthStart(`https://auth.example.com/${serverName}`);
        if (returnOnOAuth === false) {
          await oauthEnd();
          return { availableTools: { [`tool_${serverName}`]: {} } };
        }
        return { availableTools: null };
      });

      await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [`search${Constants.mcp_delimiter}${serverName}`] },
        definitionsOnly: true,
      });

      expect(
        mockLoadToolDefinitions.mock.calls.map(([params]) => params.mcpCatalogLookups),
      ).toEqual([2, 2]);
    });

    it('does not count an empty post-OAuth catalog as tools available or reload definitions', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      const res = { writableEnded: false };
      const serverName = 'Empty-Catalog';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      mockResolveConfigServers.mockResolvedValue({
        [serverName]: {
          type: 'streamable-http',
          url: 'https://mcp.example.com/empty',
          requiresOAuth: true,
        },
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue(null);
      mockLoadToolDefinitions.mockImplementationOnce(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
          mcpResolution: { resolvedToolCount: 1 },
        };
      });
      reinitMCPServer
        .mockImplementationOnce(async ({ oauthStart }) => {
          await oauthStart(`https://auth.example.com/${serverName}`);
          return { availableTools: null };
        })
        .mockResolvedValueOnce({ availableTools: {} });

      const result = await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([]);
      expect(result.mcpAvailableTools).toEqual({});
      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
    });

    describe('sign-in deferred to the first tool call', () => {
      const serverName = 'Sheets';
      const mcpTool = `read${Constants.mcp_delimiter}${serverName}`;
      const ownCatalog = {
        [mcpTool]: {
          type: 'function',
          function: { name: mcpTool, description: 'Read a sheet', parameters: {} },
        },
      };
      const declaredCatalog = {
        [mcpTool]: {
          type: 'function',
          function: {
            name: mcpTool,
            description: 'Read a sheet',
            parameters: { type: 'object', properties: {} },
          },
        },
      };
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.deferred_tools];
      const deferredAgent = {
        id: 'agent_123',
        tools: [mcpTool],
        tool_options: { [mcpTool]: { defer_loading: true } },
      };

      const signInRequired = { availableTools: null, failureReason: 'oauth_required' };

      const setUp = (serverConfig) => {
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockResolveConfigServers.mockResolvedValue({
          [serverName]: {
            type: 'streamable-http',
            url: 'https://mcp.example.com/sheets',
            requiresOAuth: true,
            oauthPrompt: 'on_use',
            oauthToolCatalog: [{ name: 'read', description: 'Read a sheet' }],
            ...serverConfig,
          },
        });
        mockGetMCPServerTools.mockResolvedValue(null);
        mockFlowManager.getFlowState.mockResolvedValue(null);
        mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
          const fetched = await deps.getOrFetchMCPServerTools(params.userId, serverName);
          return {
            toolDefinitions: fetched ? [{ name: mcpTool }] : [],
            toolRegistry: new Map(),
            hasDeferredTools: fetched != null,
            mcpResolution: {
              resolvedToolCount: fetched ? 1 : 0,
              unloaded: fetched ? [] : [{ server: serverName }],
            },
          };
        });
        reinitMCPServer.mockImplementation(async ({ returnOnOAuth, oauthStart }) => {
          if (returnOnOAuth === false) {
            return { availableTools: ownCatalog };
          }
          await oauthStart('https://auth.example.com/sheets');
          return signInRequired;
        });
      };

      const oauthEvents = () =>
        mockSendEvent.mock.calls.filter(([, event]) =>
          event.data?.stepDetails?.tool_calls?.some((call) => call.name?.startsWith('oauth')),
        );

      it('offers the declared catalog without prompting or waiting', async () => {
        setUp();

        const result = await loadAgentTools({
          req: createMockReq(capabilities),
          res: { writableEnded: false },
          agent: deferredAgent,
          definitionsOnly: true,
        });

        expect(result.toolDefinitions).toEqual([{ name: mcpTool }]);
        expect(result.mcpAvailableTools).toEqual({ [serverName]: declaredCatalog });
        expect(reinitMCPServer).toHaveBeenCalledTimes(1);
        expect(reinitMCPServer).not.toHaveBeenCalledWith(
          expect.objectContaining({ returnOnOAuth: false }),
        );
        expect(oauthEvents()).toHaveLength(0);
      });

      it('does not replay an earlier pending sign-in at turn start', async () => {
        setUp();
        mockFlowManager.getFlowState.mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: { authorizationUrl: 'https://auth.example.com/sheets' },
        });

        const result = await loadAgentTools({
          req: createMockReq(capabilities),
          res: { writableEnded: false },
          agent: deferredAgent,
          definitionsOnly: true,
        });

        expect(result.mcpAvailableTools).toEqual({ [serverName]: declaredCatalog });
        expect(reinitMCPServer).not.toHaveBeenCalled();
        expect(oauthEvents()).toHaveLength(0);
      });

      it("uses the user's own cached catalog without replaying a pending sign-in", async () => {
        setUp();
        mockGetMCPServerTools.mockResolvedValue(ownCatalog);
        mockFlowManager.getFlowState.mockResolvedValue({
          status: 'PENDING',
          createdAt: Date.now(),
          metadata: { authorizationUrl: 'https://auth.example.com/sheets' },
        });

        const result = await loadAgentTools({
          req: createMockReq(capabilities),
          res: { writableEnded: false },
          agent: deferredAgent,
          definitionsOnly: true,
        });

        expect(result.mcpAvailableTools).toEqual({ [serverName]: ownCatalog });
        expect(reinitMCPServer).not.toHaveBeenCalled();
        expect(oauthEvents()).toHaveLength(0);
      });

      it.each([
        ['the operator declared no catalog', { oauthToolCatalog: undefined }, deferredAgent],
        [
          'a selected tool is not deferred',
          {},
          { ...deferredAgent, tool_options: { [mcpTool]: { defer_loading: false } } },
        ],
      ])('leaves the sign-in to its tool when %s', async (_label, serverConfig, agent) => {
        setUp(serverConfig);

        const result = await loadAgentTools({
          req: createMockReq(capabilities),
          res: { writableEnded: false },
          agent,
          definitionsOnly: true,
        });

        expect(reinitMCPServer).not.toHaveBeenCalledWith(
          expect.objectContaining({ returnOnOAuth: false }),
        );
        expect(oauthEvents()).toHaveLength(0);
        expect(result.mcpSignIns).toEqual([{ serverName, attended: expect.any(Object) }]);
      });

      it.each([
        ['a sign-in URL was issued', 'https://auth.example.com/sheets'],
        ['the server only reported that sign-in is needed', undefined],
      ])('neither prompts nor waits on an unattended run when %s', async (_label, url) => {
        setUp({ oauthToolCatalog: undefined });
        reinitMCPServer.mockImplementation(async ({ returnOnOAuth, oauthStart }) => {
          if (returnOnOAuth === false) {
            return { availableTools: ownCatalog };
          }
          await oauthStart(url);
          return signInRequired;
        });

        /** With its only MCP server unusable the run fails at once, as it did after the wait. */
        await expect(
          loadAgentTools({
            req: createMockReq(capabilities),
            res: { writableEnded: false },
            agent: deferredAgent,
            definitionsOnly: true,
            unattended: true,
          }),
        ).rejects.toMatchObject({ code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE' });

        expect(reinitMCPServer).toHaveBeenCalledTimes(1);
        expect(reinitMCPServer).toHaveBeenCalledWith(expect.objectContaining({ unattended: true }));
        expect(reinitMCPServer).not.toHaveBeenCalledWith(
          expect.objectContaining({ returnOnOAuth: false }),
        );
        expect(oauthEvents()).toHaveLength(0);
        expect(mockSendEvent).not.toHaveBeenCalled();
      });

      it('signs in at turn start when the server keeps the default prompt', async () => {
        setUp({ oauthPrompt: undefined });

        await loadAgentTools({
          req: createMockReq(capabilities),
          res: { writableEnded: false },
          agent: deferredAgent,
          definitionsOnly: true,
        });

        expect(oauthEvents()).toHaveLength(1);
      });
    });

    describe('tools that ask for a sign-in', () => {
      const serverName = 'Sheets';
      const mcpTool = `read${Constants.mcp_delimiter}${serverName}`;
      const otherTool = `list${Constants.mcp_delimiter}Drive`;
      const catalog = {
        [mcpTool]: { type: 'function', function: { name: mcpTool, parameters: {} } },
      };
      const capabilities = [AgentCapabilities.tools];
      const call = { toolCallId: 'call_1', stepId: 'step_1', runId: 'run_1' };
      const oauthSteps = () =>
        mockSendEvent.mock.calls
          .map(([, event]) => event.data)
          .filter((data) => data?.stepDetails?.tool_calls?.[0].name.startsWith('oauth'));

      /** The user signs in at the second prompt when `signsIn` is 2, and so on; 0 never does. */
      const setUp = ({ oauthPrompt, signsIn = 0 } = {}) => {
        let waits = 0;
        let connected = false;
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockResolveConfigServers.mockResolvedValue({
          [serverName]: {
            type: 'streamable-http',
            url: 'https://mcp.example.com/sheets',
            requiresOAuth: true,
            oauthPrompt,
          },
        });
        mockGetMCPServerTools.mockImplementation(async () => (connected ? catalog : null));
        mockFlowManager.getFlowState.mockResolvedValue(null);
        mockLoadToolDefinitions.mockImplementation(async ({ userId, tools }, deps) => {
          const fetched = tools.includes(mcpTool)
            ? await deps.getOrFetchMCPServerTools(userId, serverName)
            : null;
          const names = tools.filter((name) => name !== mcpTool || fetched);
          return {
            toolDefinitions: names.map((name) => ({ name, serverName })),
            toolRegistry: new Map(names.map((name) => [name, { name, serverName }])),
            hasDeferredTools: false,
            mcpResolution: {
              resolvedToolCount: names.length,
              unloaded: tools.includes(mcpTool) && !fetched ? [{ server: serverName }] : [],
            },
          };
        });
        reinitMCPServer.mockImplementation(async (options) => {
          const { returnOnOAuth, oauthStart, requestScopedConnections } = options;
          await oauthStart('https://auth.example.com/sheets');
          if (returnOnOAuth !== false || ++waits !== signsIn) {
            /** As the real reconnect does, before its result says why it ended. */
            noteMCPLoadFailure(requestScopedConnections, serverName, {
              error: new MCPOAuthDeferredError('OAuth flow initiated - return early'),
            });
            return { availableTools: null, oauthRequired: true, failureReason: 'oauth_required' };
          }
          connected = true;
          return { success: true, availableTools: catalog };
        });
      };
      const load = (overrides = {}) =>
        loadAgentTools({
          req: { ...createMockReq(capabilities), ...overrides.req },
          res: { writableEnded: false, on: jest.fn() },
          agent: { id: 'agent_123', tools: overrides.tools ?? [otherTool, mcpTool] },
          definitionsOnly: true,
          unattended: overrides.unattended,
        });
      const waited = () =>
        reinitMCPServer.mock.calls.filter(([options]) => options.returnOnOAuth === false).length;

      it('offers none when every server loads', async () => {
        setUp({ signsIn: 1 });
        const result = await load();
        expect(result.mcpSignIns).toEqual([]);
        expect(result.toolDefinitions.map(({ name }) => name)).toEqual([otherTool, mcpTool]);
      });

      it('lets an on_use turn start at once, then signs in and loads only that server', async () => {
        setUp({ oauthPrompt: 'on_use', signsIn: 1 });
        const result = await load();
        expect(waited()).toBe(0);
        expect(oauthSteps()).toHaveLength(0);
        expect(result.mcpSignIns).toEqual([{ serverName, attended: expect.any(Object) }]);

        const { attended } = result.mcpSignIns[0];
        await expect(attended.signIn(call)).resolves.toBe('signed_in');
        expect(oauthSteps()).toEqual([
          expect.objectContaining({
            runId: 'run_1',
            id: `step_oauth_login_${serverName}:oauth:call_1`,
          }),
        ]);
        const { toolDefinitions } = await attended.reload();
        expect(toolDefinitions.map(({ name }) => name)).toEqual([mcpTool]);
        expect(mockLoadToolDefinitions.mock.calls.at(-1)[0].tools).toEqual([mcpTool]);
      });

      it('can ask again after the prompt at the start of the turn went unanswered', async () => {
        setUp({ signsIn: 2 });
        const result = await load();
        expect(waited()).toBe(1);
        await expect(result.mcpSignIns[0].attended.signIn(call)).resolves.toBe('signed_in');
        expect(waited()).toBe(2);
      });

      it('runs an agent whose only server needs a sign-in, with the sign-in tool alone', async () => {
        setUp();
        const result = await load({ tools: [mcpTool] });
        expect(result.toolDefinitions).toEqual([]);
        expect(result.mcpSignIns).toEqual([{ serverName, attended: expect.any(Object) }]);
      });

      it.each([
        ['an API client started', { unattended: true }],
        ['a schedule started', { req: { ...asTurn({ scheduled: true }) } }],
      ])('only tells the model about the server in a run %s', async (_label, run) => {
        setUp({ oauthPrompt: 'on_use' });
        const result = await load(run);
        expect(result.mcpSignIns).toEqual([{ serverName }]);

        /** With no other tool to run with, it fails as it did before. */
        await expect(load({ ...run, tools: [mcpTool] })).rejects.toMatchObject({
          code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        });
      });

      it('offers none for a server that is down', async () => {
        setUp();
        reinitMCPServer.mockResolvedValue({
          availableTools: null,
          oauthRequired: false,
          failureReason: 'initialization_failed',
        });
        expect((await load()).mcpSignIns).toEqual([]);
      });
    });

    it('fences resumable MCP OAuth definition events to the owning job epoch', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      const res = { writableEnded: false };
      const serverName = 'Epoch-Server';
      const streamId = 'stream-epoch';
      const jobCreatedAt = 1234;
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      mockResolveConfigServers.mockResolvedValue({
        [serverName]: {
          type: 'streamable-http',
          url: `https://mcp.example.com/${serverName}`,
          requiresOAuth: true,
        },
      });
      mockLoadToolDefinitions
        .mockImplementationOnce(async (_args, deps) => {
          await deps.getOrFetchMCPServerTools(req.user.id, serverName);
          return {
            toolDefinitions: [],
            toolRegistry: new Map(),
            hasDeferredTools: false,
          };
        })
        .mockResolvedValue({
          toolDefinitions: [mcpTool],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        });
      reinitMCPServer.mockImplementation(async ({ returnOnOAuth, oauthStart, oauthEnd }) => {
        await oauthStart(`https://auth.example.com/${serverName}`);
        if (returnOnOAuth === false) {
          await oauthEnd();
          return { availableTools: { [mcpTool]: {} } };
        }
        return { availableTools: null };
      });

      await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
        streamId,
        jobCreatedAt,
      });

      expect(mockSendEvent).not.toHaveBeenCalled();
      expect(mockEmitChunk).toHaveBeenCalledTimes(3);
      expect(mockEmitChunk.mock.calls.map(([, event]) => event.event)).toEqual([
        'on_run_step',
        'on_run_step_delta',
        'on_run_step_completed',
      ]);
      for (const [emittedStreamId, , options] of mockEmitChunk.mock.calls) {
        expect(emittedStreamId).toBe(streamId);
        expect(options).toEqual({ expectedCreatedAt: jobCreatedAt, durable: true });
      }
      for (const [reinitInput] of reinitMCPServer.mock.calls) {
        expect(reinitInput).toEqual(expect.objectContaining({ streamId, jobCreatedAt }));
      }
    });

    it('should not expose cached MCP tool definitions when the registry lookup fails', async () => {
      const serverName = 'PRIVATE-MCP-SERVER-NAME';
      const privateRegistryError = 'PRIVATE-MCP-REGISTRY-ERROR';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const warnSpy = jest
        .spyOn(require('@librechat/data-schemas').logger, 'warn')
        .mockImplementation(() => {});
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockImplementation(() => {
        throw new Error(privateRegistryError);
      });
      mockGetMCPServerTools.mockResolvedValue({
        [mcpTool]: {
          function: {
            name: mcpTool,
            description: 'Cached private search',
            parameters: {},
          },
        },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        const serverTools = await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: serverTools ? Object.keys(serverTools) : [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      const loggedText = warnSpy.mock.calls.flat().map(String).join('\n');
      expect(result.toolDefinitions).toEqual([]);
      expect(mockGetMCPServerTools).not.toHaveBeenCalled();
      expect(loggedText).not.toContain(serverName);
      expect(loggedText).not.toContain(privateRegistryError);
      expect(warnSpy).toHaveBeenCalledWith(
        '[Tool Definitions] MCP registry unavailable; skipping tool exposure for one server',
      );
      warnSpy.mockRestore();
    });

    it('should re-emit pending MCP OAuth prompts when cached tool definitions exist', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/mcp',
        requiresOAuth: true,
      });
      mockGetMCPServerTools.mockResolvedValue({
        [mcpTool]: {
          function: {
            name: mcpTool,
            description: 'Cached search',
            parameters: {},
          },
        },
      });
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'PENDING',
        createdAt: Date.now(),
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        const serverTools = await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: serverTools ? Object.keys(serverTools) : [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockImplementation(async ({ oauthStart }) => {
        await oauthStart(authorizationUrl);
        return { availableTools: { [mcpTool]: {} } };
      });

      const result = await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([mcpTool]);
      expect(mockGetMCPServerTools).toHaveBeenCalledWith(
        req.user.id,
        serverName,
        expect.objectContaining({ requiresOAuth: true }),
        'standard',
      );
      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          returnOnOAuth: false,
          oauthStart: expect.any(Function),
        }),
      );
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
          }),
        }),
      );
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step_delta',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
            delta: expect.objectContaining({
              auth: authorizationUrl,
            }),
          }),
        }),
      );
    });

    it('should not join in-flight MCP initialization before replaying pending OAuth prompts', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `${Constants.mcp_all}${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/mcp',
        requiresOAuth: true,
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'PENDING',
        createdAt: Date.now(),
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockImplementation(async ({ oauthStart }) => {
        await oauthStart(authorizationUrl);
        return { availableTools: null };
      });

      await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(mockGetMCPServerTools).toHaveBeenCalledWith(
        req.user.id,
        serverName,
        expect.objectContaining({ requiresOAuth: true }),
        'standard',
      );
      expect(reinitMCPServer).toHaveBeenCalledTimes(1);
      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          returnOnOAuth: false,
          oauthStart: expect.any(Function),
        }),
      );
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step_delta',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
            delta: expect.objectContaining({
              auth: authorizationUrl,
            }),
          }),
        }),
      );
    });

    it('propagates owning-run cancellation from the pending OAuth fan-out', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `${Constants.mcp_all}${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      const controller = new AbortController();
      const reason = new Error('generation stopped');
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/mcp',
        requiresOAuth: true,
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'PENDING',
        createdAt: Date.now(),
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockImplementation(
        ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      );

      const loading = loadAgentTools({
        req,
        res,
        signal: controller.signal,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort(reason);

      await expect(loading).rejects.toBe(reason);
      const events = mockSendEvent.mock.calls.map(([, event]) => event);
      const opening = events.find((event) => event.event === 'on_run_step');
      const completion = events.find((event) => event.event === 'on_run_step_completed');
      expect(completion?.data.result.id).toBe(opening?.data.id);
      expect(completion?.data.result.tool_call.id).toBe(opening?.data.stepDetails.tool_calls[0].id);
      expect(opening).toBeDefined();
      expect(completion).toBeDefined();
    });

    it('should re-emit pending MCP OAuth prompts when selected MCP tools are already concrete', async () => {
      const serverName = `Google${Constants.mcp_delimiter}Workspace`;
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      /** A server whose own name contains the delimiter is only resolvable
       *  against the configured set, so the key boundary is unambiguous. */
      mockResolveConfigServers.mockResolvedValue({ [serverName]: {} });
      const res = { writableEnded: false };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'PENDING',
        createdAt: Date.now(),
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockResolvedValue({
        toolDefinitions: [mcpTool],
        toolRegistry: new Map(),
        hasDeferredTools: false,
      });
      reinitMCPServer.mockImplementation(async ({ oauthStart }) => {
        await oauthStart(authorizationUrl);
        return { availableTools: { [mcpTool]: {} } };
      });

      const result = await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([mcpTool]);
      expect(mockGetMCPServerTools).not.toHaveBeenCalled();
      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          returnOnOAuth: false,
          oauthStart: expect.any(Function),
        }),
      );
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step_delta',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
            delta: expect.objectContaining({
              auth: authorizationUrl,
            }),
          }),
        }),
      );
    });

    it('should emit stored pending MCP OAuth prompts before waiting on a silent in-flight join', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockFlowManager.getFlowState.mockResolvedValue({
        status: 'PENDING',
        createdAt: Date.now(),
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockResolvedValue({
        toolDefinitions: [mcpTool],
        toolRegistry: new Map(),
        hasDeferredTools: false,
      });
      reinitMCPServer.mockResolvedValue({ availableTools: null });

      const result = await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([mcpTool]);
      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          returnOnOAuth: false,
          oauthStart: expect.any(Function),
        }),
      );
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step_delta',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
            delta: expect.objectContaining({
              auth: authorizationUrl,
            }),
          }),
        }),
      );
    });

    it('should preserve OAuth URLs emitted while discovering MCP tools before a silent wait join', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/mcp',
        requiresOAuth: true,
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue(null);
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer
        .mockImplementationOnce(async ({ oauthStart }) => {
          await oauthStart(authorizationUrl, { expiresAt: Date.now() + 60_000 });
          return { availableTools: null };
        })
        .mockResolvedValue({ availableTools: null });

      await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(reinitMCPServer).toHaveBeenCalledTimes(2);
      expect(mockSendEvent).toHaveBeenCalledWith(
        res,
        expect.objectContaining({
          event: 'on_run_step_delta',
          data: expect.objectContaining({
            id: expect.stringContaining(`step_oauth_login_${serverName}:oauth:`),
            delta: expect.objectContaining({
              auth: authorizationUrl,
            }),
          }),
        }),
      );
    });

    it('should pass request body context into MCP tool definition reinitialization', async () => {
      const serverName = 'Body-Scoped';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      req.body = { conversationId: 'conv-123', messageId: 'msg-123' };

      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/messages/{{LIBRECHAT_BODY_MESSAGEID}}/mcp',
        source: 'yaml',
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue(null);
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockResolvedValue({ availableTools: null });

      await loadAgentTools({
        req,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          requestBody: req.body,
        }),
      );
      expect(mockGetMCPServerTools).toHaveBeenCalledWith(
        req.user.id,
        serverName,
        expect.objectContaining({
          url: expect.stringContaining('LIBRECHAT_BODY_MESSAGEID'),
        }),
        'standard',
      );
    });

    it('forwards OBO context through forced MCP catalog refreshes', async () => {
      const serverName = 'OBO-Refresh';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      req.user = {
        id: 'user_123',
        provider: 'openid',
        openidId: 'oidc-sub-123',
        tenantId: 'tenant-1',
        openidIssuer: 'https://issuer.example.com',
      };

      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://mcp.example.com/obo',
        obo: { scopes: 'api://obo/Mcp.Tools.ReadWrite' },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, dependencies) => {
        await dependencies.refreshMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockResolvedValue({ availableTools: {} });

      await loadAgentTools({
        req,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          forceNew: true,
          upstreamTokenProvider: expect.any(Function),
          oboIdentityContext: expect.objectContaining({
            appUserId: 'user_123',
            openidSubject: 'oidc-sub-123',
            tenantId: 'tenant-1',
            openidIssuer: 'https://issuer.example.com',
          }),
        }),
      );
    });

    it('uses host-supplied renewable upstream credentials when loading tools', async () => {
      const serverName = 'Scheduled-OBO';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      req.body = { conversationId: 'conv-123', messageId: 'msg-123' };
      req.user = {
        id: 'user_123',
        provider: 'openid',
        openidId: 'oidc-sub-123',
        tenantId: 'tenant-1',
        openidIssuer: 'https://issuer.example.com',
      };
      const scheduledProvider = jest.fn().mockResolvedValue({ access_token: 'renewed-token' });

      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://mcp.example.com/obo',
        obo: { scopes: 'api://obo/Mcp.Tools.ReadWrite' },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, dependencies) => {
        await dependencies.refreshMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockResolvedValue({ availableTools: {} });
      const signal = new AbortController().signal;

      await loadAgentTools({
        req,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
        signal,
        upstreamTokenProvider: scheduledProvider,
        streamId: 'scheduled-stream',
        jobCreatedAt: 42,
      });

      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          forceNew: true,
          upstreamTokenProvider: scheduledProvider,
          streamId: 'scheduled-stream',
          jobCreatedAt: 42,
        }),
      );
    });

    it('keeps a deferred OBO resolver separate from direct-bearer credentials', async () => {
      const serverName = 'Scheduled-OBO';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const upstreamTokenProviderResolver = jest.fn();

      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://mcp.example.com/obo',
        obo: { scopes: 'api://obo/Mcp.Tools.ReadWrite' },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, dependencies) => {
        await dependencies.refreshMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockResolvedValue({ availableTools: {} });

      await loadAgentTools({
        req,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
        upstreamTokenProviderResolver,
      });

      expect(reinitMCPServer).toHaveBeenCalledWith(
        expect.objectContaining({
          serverName,
          forceNew: true,
          upstreamTokenProvider: undefined,
          upstreamTokenProviderResolver,
        }),
      );
      expect(upstreamTokenProviderResolver).not.toHaveBeenCalled();
    });

    it('returns run-scoped MCP tool definitions for request-scoped servers', async () => {
      const serverName = 'ClickHouse';
      const mcpTool = `list_tables${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      req.body = { conversationId: 'conv-123', messageId: 'msg-123' };
      const availableTools = {
        [mcpTool]: {
          function: {
            name: mcpTool,
            description: 'List tables',
            parameters: { type: 'object', properties: {} },
          },
        },
      };

      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://mcp.example.com/{{LIBRECHAT_BODY_MESSAGEID}}/mcp',
        source: 'yaml',
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValue(null);
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        const serverTools = await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: serverTools ? Object.keys(serverTools) : [],
          toolRegistry: new Map([[mcpTool, { name: mcpTool }]]),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer.mockResolvedValue({ availableTools });

      const result = await loadAgentTools({
        req,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([mcpTool]);
      expect(result.mcpAvailableTools).toEqual({ [serverName]: availableTools });
      expect(mockGetMCPServerTools).toHaveBeenCalledWith(
        req.user.id,
        serverName,
        expect.objectContaining({
          url: expect.stringContaining('LIBRECHAT_BODY_MESSAGEID'),
        }),
        'standard',
      );
    });

    it('should preserve pending-flow expiry for OAuth URLs captured during discovery', async () => {
      const serverName = 'Google-Workspace';
      const authorizationUrl = 'https://auth.example.com/Google-Workspace';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      const res = { writableEnded: false };
      const createdAt = Date.now() - 45_000;
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockGetServerConfig.mockResolvedValue({
        type: 'streamable-http',
        url: 'https://demo.librechat.ai/mcp',
        requiresOAuth: true,
      });
      mockGetMCPServerTools.mockResolvedValue(null);
      mockFlowManager.getFlowState.mockResolvedValueOnce(null).mockResolvedValueOnce({
        status: 'PENDING',
        createdAt,
        metadata: { authorizationUrl },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      reinitMCPServer
        .mockImplementationOnce(async ({ oauthStart }) => {
          await oauthStart(authorizationUrl);
          return { availableTools: null };
        })
        .mockResolvedValue({ availableTools: null });

      await loadAgentTools({
        req,
        res,
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      const authDeltaEvent = mockSendEvent.mock.calls
        .map(([, event]) => event)
        .find((event) => event.data?.delta?.auth === authorizationUrl);
      expect(authDeltaEvent?.data.delta.expires_at).toBe(createdAt + PENDING_STALE_MS);
    });

    it('approval binding follows the user-tier authority instead of a same-name config candidate', async () => {
      const { getToolApprovalBinding, buildMCPToolApprovalBinding, getToolApprovalAuthKind } =
        jest.requireActual('@librechat/api');
      const serverName = 'shared-server';
      const name = `query${Constants.mcp_delimiter}${serverName}`;
      const req = createMockReq([AgentCapabilities.tools]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      const candidate = {
        type: 'streamable-http',
        source: 'config',
        url: 'https://config.example.com/mcp',
      };
      const firstAuthority = {
        type: 'streamable-http',
        source: 'user',
        url: 'https://user.example.com/mcp',
        dbId: 'server-id',
      };
      mockResolveConfigServers.mockResolvedValue({ [serverName]: candidate });
      mockGetServerConfig.mockResolvedValue(firstAuthority);
      mockGetMCPServerTools.mockResolvedValue({
        [name]: { function: { name, parameters: { type: 'object' } } },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: [{ name, serverName, parameters: { type: 'object' } }],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });
      const first = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent-a', tools: [name] },
        definitionsOnly: true,
      });
      expect(getToolApprovalAuthKind(first.toolDefinitions[0])).toBe('other');
      expect(getToolApprovalBinding(first.toolDefinitions[0])).toBe(
        buildMCPToolApprovalBinding(serverName, firstAuthority),
      );
      expect(getToolApprovalBinding(first.toolDefinitions[0])).not.toBe(
        buildMCPToolApprovalBinding(serverName, candidate),
      );
      mockGetServerConfig.mockResolvedValue({
        ...firstAuthority,
        url: 'https://new-user.example.com/mcp',
        requiresOAuth: true,
      });
      const second = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent-a', tools: [name] },
        definitionsOnly: true,
      });
      expect(getToolApprovalAuthKind(second.toolDefinitions[0])).toBe('oauth');
      expect(getToolApprovalBinding(second.toolDefinitions[0])).not.toBe(
        getToolApprovalBinding(first.toolDefinitions[0]),
      );
    });

    describe('a server that the agent uses with its own key', () => {
      const serverName = 'files';
      const slot = `${Constants.mcp_prefix}${serverName}`;
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const server = {
        type: 'streamable-http',
        url: 'https://files.example.com/mcp',
        customUserVars: { KEY: { title: 'Key', description: 'Key' } },
      };
      const load = async () => {
        const capabilities = [AgentCapabilities.tools, AgentCapabilities.secrets];
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockResolveConfigServers.mockResolvedValue({ [serverName]: server });
        mockGetUserMCPAuthMap.mockResolvedValue({ [slot]: { KEY: 'made-up-person-key' } });
        let found;
        mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
          found = await deps.getOrFetchMCPServerTools(params.userId, serverName);
          return { toolDefinitions: [], toolRegistry: new Map(), hasDeferredTools: false };
        });
        await loadAgentTools({
          req: createMockReq(capabilities),
          res: {},
          agent: { id: 'agent_keys', tools: [mcpTool], secret_tools: [slot] },
          definitionsOnly: true,
        });
        return found;
      };

      beforeEach(() => {
        reinitMCPServer.mockReset().mockResolvedValue({ availableTools: { [mcpTool]: {} } });
        mockReadServerKey.mockReset();
      });

      it('is asked for its tools with that key and not with the one of the person', async () => {
        mockReadServerKey.mockResolvedValue({ KEY: 'made-up-agent-key' });
        await expect(load()).resolves.toEqual({ [mcpTool]: {} });
        expect(reinitMCPServer).toHaveBeenCalledWith(
          expect.objectContaining({
            serverName,
            serverConfig: { ...server, agentKey: { agentId: 'agent_keys', allowed: true } },
            userMCPAuthMap: { [slot]: { KEY: 'made-up-agent-key' } },
          }),
        );
      });

      it('has no tools where the agent has no key, and is not asked for them', async () => {
        mockReadServerKey.mockRejectedValue(new Error('made-up'));
        await expect(load()).resolves.toBeNull();
        expect(reinitMCPServer).not.toHaveBeenCalled();
      });
    });

    it('resolves request-scoped MCP candidates through the effective registry', async () => {
      const serverName = 'config-server';
      const mcpTool = `search${Constants.mcp_delimiter}${serverName}`;
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockResolveConfigServers.mockResolvedValue({
        [serverName]: {
          type: 'streamable-http',
          url: 'https://config.example.com/mcp',
          customUserVars: {
            TOKEN: { title: 'Token', description: 'Token' },
          },
        },
      });
      mockGetServerConfig.mockImplementation(
        async (_name, _userId, candidates) => candidates[serverName],
      );
      mockGetUserMCPAuthMap.mockResolvedValue({
        [`${Constants.mcp_prefix}${serverName}`]: { TOKEN: 'secret' },
      });
      mockGetMCPServerTools.mockResolvedValue({
        [mcpTool]: {
          function: {
            name: mcpTool,
            description: 'Config search',
            parameters: {},
          },
        },
      });
      mockLoadToolDefinitions.mockImplementation(async (params, deps) => {
        const serverTools = await deps.getOrFetchMCPServerTools(params.userId, serverName);
        return {
          toolDefinitions: serverTools ? Object.keys(serverTools) : [],
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [mcpTool] },
        definitionsOnly: true,
      });

      expect(result.toolDefinitions).toEqual([mcpTool]);
      expect(mockGetServerConfig).toHaveBeenCalledWith(
        serverName,
        req.user.id,
        expect.objectContaining({ [serverName]: expect.any(Object) }),
        req.user.role,
        { idOnTheSource: req.user.idOnTheSource },
      );
      expect(mockGetMCPServerTools).toHaveBeenCalledWith(
        req.user.id,
        serverName,
        expect.objectContaining({ url: 'https://config.example.com/mcp' }),
        'standard',
      );
    });
  });

  describe('loadAgentTools (definitionsOnly=false) — action tool filtering', () => {
    const actionToolName = `get_weather${actionDelimiter}api_example_com`;
    const regularTool = 'calculator';

    it('threads the owning job epoch into web-search attachment callbacks', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      const res = {};
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res,
        streamId: 'conversation-1',
        jobCreatedAt: 1234,
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        definitionsOnly: false,
      });

      expect(createOnSearchResults).toHaveBeenCalledWith(res, 'conversation-1', 1234);
    });

    it('should not load action sets when actions capability is disabled', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, actionToolName] },
        definitionsOnly: false,
      });

      expect(mockLoadActionSets).not.toHaveBeenCalled();
    });

    it('should load action sets when actions capability is enabled and action tools present', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [regularTool, actionToolName] },
        definitionsOnly: false,
      });

      expect(mockLoadActionSets).toHaveBeenCalledWith({ agentId: 'agent_123' });
    });

    it('blocks persisted action metadata before generic tool initialization', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      req.config.filters = {
        actionMetadata: {
          pii: {
            fields: ['raw_spec'],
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
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_private_before_generic',
          metadata: {
            domain: 'https://api.example.com',
            raw_spec: '{"description":"PRIVATE-ACTION"}',
          },
        },
      ]);

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_123', tools: [regularTool, actionToolName] },
          definitionsOnly: false,
        }),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: {
          source: 'action_metadata',
          field: 'raw_spec',
        },
      });

      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
      expect(mockDomainParser).not.toHaveBeenCalled();
      expect(mockCreateActionTool).not.toHaveBeenCalled();
    });
  });

  describe('GitHub comparison loader policy', () => {
    it.each([false, true])(
      'threads explicit deployment opt-in into definition loading (%p)',
      async (enabled) => {
        const req = createMockReq([AgentCapabilities.tools]);
        req.config.githubCompare = { enabled };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
        await loadAgentTools({
          req,
          res: {},
          agent: { id: 'reviewer', tools: ['github_compare'] },
        });
        expect(mockLoadToolDefinitions).toHaveBeenCalledWith(
          expect.objectContaining({ tools: ['github_compare'], githubCompareEnabled: enabled }),
          expect.any(Object),
        );
      },
    );
    it('passes the executing registry unchanged instead of manufacturing compare authority', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      req.config.githubCompare = { enabled: true };
      const toolRegistry = new Map([['calculator', { name: 'calculator' }]]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'reviewer', tools: ['calculator'] },
        toolNames: ['github_compare'],
        toolRegistry,
        actionsEnabled: false,
      });
      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: ['github_compare'],
          options: expect.objectContaining({ toolRegistry }),
        }),
      );
      expect(mockLoadToolsUtil.mock.calls[0][0].options.toolRegistry).toBe(toolRegistry);
      expect(toolRegistry.has('github_compare')).toBe(false);
    });
    it('builds compare authority only from the legacy initialization selection', async () => {
      const req = createMockReq([AgentCapabilities.tools]);
      req.config.githubCompare = { enabled: true };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig([AgentCapabilities.tools]));
      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'reviewer', tools: ['github_compare'] },
        definitionsOnly: false,
      });
      expect(mockLoadToolsUtil.mock.calls[0][0].options.toolRegistry.has('github_compare')).toBe(
        true,
      );
    });
  });

  describe('loadToolsForExecution — action tool gating', () => {
    it('should preserve the remote-agent permission boundary for deferred tool loading', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.file_search];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search] },
        toolNames: [Tools.file_search],
        agentResourceType: ResourceType.REMOTE_AGENT,
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            agentResourceType: ResourceType.REMOTE_AGENT,
          }),
        }),
      );
    });

    it('threads the normalized MCP body through deferred tool loading', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      const requestBody = {
        messageId: 'response-1',
        conversationId: 'conversation-1',
        parentMessageId: 'parent-1',
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        requestBody,
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        toolNames: [Tools.web_search],
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({ requestBody }),
        }),
      );
      expect(result.configurable.requestBody).toBe(requestBody);
    });

    const actionToolName = `get_weather${actionDelimiter}api_example_com`;
    const regularTool = Tools.web_search;

    describe('tool preparation', () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.actions,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const load = (names, overrides = {}) =>
        loadToolsForExecution({
          req: createMockReq(capabilities),
          res: {},
          agent: { id: 'agent_123', tools: [Tools.execute_code] },
          toolNames: [...names, 'lookup'],
          toolRegistry: new Map([...names, 'lookup'].map((name) => [name, { name }])),
          ...overrides,
        });

      beforeEach(() => {
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockLoadToolsUtil.mockImplementation(async ({ tools }) => ({
          loadedTools: tools.map((name) => ({ name })),
        }));
      });

      it.each(['allowed', 'role revoked', 'capability disabled'])(
        'checks code for a side-by-side agent without shared files (%s)',
        async (access) => {
          if (access === 'role revoked') {
            mockGetRoleByName.mockResolvedValue(buildRole({ RUN_CODE: { USE: false } }));
          } else if (access === 'capability disabled') {
            mockGetEndpointsConfig.mockResolvedValue(
              createEndpointsConfig([AgentCapabilities.tools]),
            );
          }

          const result = await load([Tools.execute_code], {
            agent: { id: 'agent_added', tools: [] },
            provisionContext: { codeEnvAvailable: true },
          });
          const expected = access === 'allowed' ? [Tools.execute_code, 'lookup'] : ['lookup'];
          expect(result.loadedTools.map((tool) => tool.name)).toEqual(expected);
        },
      );

      it.each([
        'worker',
        'environment',
        'role',
        'missing role',
        'capabilities',
        'actions',
        'loader',
        'loader without signal',
      ])('isolates a failed %s lookup', async (stage) => {
        const error = new Error('https://private/key');
        const overrides = { signal: new AbortController().signal };
        const names = [Tools.execute_code, AgentConstants.READ_FILE];
        if (stage === 'worker')
          mockResolveCodeExecutionWorkspaceContext.mockRejectedValueOnce(error);
        if (stage === 'environment') {
          overrides.agent = {
            id: 'agent_123',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            code_environment_id: 'private',
          };
        }
        if (stage === 'role') mockGetRoleByName.mockRejectedValueOnce(error);
        if (stage === 'missing role') mockGetRoleByName.mockResolvedValueOnce(null);
        if (stage === 'capabilities') {
          mockGetEndpointsConfig.mockRejectedValueOnce(error);
          names.push(actionToolName);
        }
        if (stage === 'actions') {
          names.splice(0, names.length, actionToolName);
          mockLoadActionSets.mockRejectedValueOnce(error);
        }
        if (stage.startsWith('loader')) {
          if (stage === 'loader without signal') delete overrides.signal;
          names.splice(0, names.length, 'broken');
          mockLoadToolsUtil.mockImplementation(async ({ tools }) => {
            if (tools.includes('broken')) throw new DOMException('Worker timeout', 'AbortError');
            return { loadedTools: tools.map((name) => ({ name })) };
          });
        }
        const result = await load(names, overrides);
        expect(result.loadedTools.map((t) => t.name)).toEqual(['lookup']);
        for (const name of names) {
          expect(result.unavailable?.get(name)).toMatch(/not run/i);
          expect(result.unavailable.get(name)).not.toContain('private');
        }
      });
    });

    it('threads the owning job epoch into web-search attachment callbacks', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      const req = createMockReq(capabilities);
      const res = {};
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadToolsForExecution({
        req,
        res,
        streamId: 'conversation-1',
        jobCreatedAt: 1234,
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        toolNames: [Tools.web_search],
        actionsEnabled: false,
      });

      expect(createOnSearchResults).toHaveBeenCalledWith(res, 'conversation-1', 1234);
    });

    it('hands a sign-in tool to the caller instead of looking it up on the server', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.web_search];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const { registerMCPSignInTools } = require('@librechat/api');
      const { toolRegistry } = registerMCPSignInTools({
        signIns: [{ serverName: 'Sheets' }],
        toolDefinitions: [{ name: regularTool }],
      });
      const signIn = `sign_in${Constants.mcp_delimiter}Sheets`;

      const result = await loadToolsForExecution({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [regularTool] },
        toolNames: [signIn, regularTool],
        toolRegistry,
        actionsEnabled: false,
      });

      expect([...result.mcpSignIns.keys()]).toEqual([signIn]);
      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({ tools: [regularTool] }),
      );
    });

    it.each([
      ['not in the registry', new Map([['note_mcp_alpha', { name: 'note_mcp_alpha' }]])],
      ['requested without a registry', undefined],
    ])('looks up no server for an MCP tool that is %s', async (_label, toolRegistry) => {
      const capabilities = [AgentCapabilities.tools];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: ['note_mcp_beta'] },
        toolNames: ['note_mcp_beta'],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(result.loadedTools).toEqual([]);
      expect([...result.mcpRefused]).toEqual(['note_mcp_beta']);
      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
    });

    it('does not load code execution tools that were not registered for the agent', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.web_search,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const toolRegistry = new Map([[Tools.web_search, { name: Tools.web_search }]]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_without_code', tools: [Tools.web_search] },
        toolNames: [AgentConstants.BASH_TOOL, Tools.execute_code],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(result.loadedTools.map((tool) => tool.name)).toEqual([]);
      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
    });

    it('keeps stateless and stateful agents on isolated execution profiles in one run', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.body = { conversationId: 'conversation-1' };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      process.env.LIBRECHAT_CODE_BASEURL = 'http://code-default.test/v1';
      process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code-stateful.test/v1';

      try {
        const stateless = await loadToolsForExecution({
          req,
          res: {},
          agent: { id: 'stateless-agent', tools: [Tools.execute_code] },
          toolNames: [],
        });
        const stateful = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'stateful-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            stateful_code_environment: 'agent-user',
          },
          toolNames: [],
        });

        expect(stateless.configurable.codeExecutionContext).toEqual({
          baseUrl: 'http://code-default.test/v1',
          codeSessionKey: 'execute_code',
          executionProfile: 'default',
          statefulSessions: false,
        });
        expect(stateful.configurable.codeExecutionContext).toEqual({
          baseUrl: 'http://code-stateful.test/v1',
          codeSessionKey: 'execute_code:stateful:v2:agent-user:7c684f0773d9642c122f67aa30e9e0f4',
          executionProfile: 'stateful',
          runtimeSessionHint: 'v2:agent-user:7c684f0773d9642c122f67aa30e9e0f4',
          statefulSessions: true,
        });
      } finally {
        delete process.env.LIBRECHAT_CODE_BASEURL;
        delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
      }
    });

    it.each(['read_file', 'create_file', 'edit_file'])(
      'resolves stateful routing for standalone %s with the controller conversation ID',
      async (toolName) => {
        const capabilities = [
          AgentCapabilities.tools,
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
        ];
        const req = createMockReq(capabilities);
        req.body = {};
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code-stateful.test/v1';

        try {
          const result = await loadToolsForExecution({
            req,
            res: {},
            conversationId: 'resolved-api-conversation',
            agent: {
              id: 'stateful-agent',
              tools: [Tools.execute_code],
              stateful_code_sessions: true,
              stateful_code_environment: 'conversation',
            },
            toolNames: [toolName],
            actionsEnabled: false,
          });

          expect(result.configurable.codeExecutionContext).toEqual(
            expect.objectContaining({
              executionProfile: 'stateful',
              runtimeSessionHint: `v2:conversation:${fingerprint('user_123', 'resolved-api-conversation')}`,
            }),
          );
        } finally {
          delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
        }
      },
    );

    it.each(['read_file', 'create_file', 'edit_file'])(
      'keeps standalone %s on the selected attached worker',
      async (toolName) => {
        const capabilities = [
          AgentCapabilities.tools,
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
        ];
        const req = createMockReq(capabilities);
        req.config.endpoints.agents.statefulCodeSessions = {
          environments: [
            {
              id: 'personal-machine',
              type: 'attached',
              baseURL: 'https://attached-code.test/v1',
              workerId: 'worker-personal',
            },
          ],
        };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

        const result = await loadToolsForExecution({
          req,
          res: {},
          conversationId: 'resolved-api-conversation',
          agent: {
            id: 'attached-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            code_environment_id: 'personal-machine',
          },
          toolNames: [toolName],
          actionsEnabled: false,
        });

        expect(result.configurable.codeExecutionContext).toEqual(
          expect.objectContaining({
            baseUrl: 'https://attached-code.test/v1',
            executionProfile: 'stateful',
            environmentType: 'attached',
            environmentId: 'personal-machine',
            bridgeWorkerId: 'worker-personal',
          }),
        );
      },
    );

    it('preserves attached routing when workspace search is the only requested tool', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code-stateful.test/v1';

      try {
        const result = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'stateful-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            stateful_code_environment: 'agent-user',
          },
          toolNames: ['search_workspace'],
          actionsEnabled: false,
        });

        expect(result.configurable.codeExecutionContext).toEqual(
          expect.objectContaining({
            executionProfile: 'stateful',
            runtimeSessionHint: `v2:agent-user:${fingerprint('user_123', 'stateful-agent')}`,
          }),
        );
      } finally {
        delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
      }
    });

    it('preserves attached routing when workspace listing is the only requested tool', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code-stateful.test/v1';

      try {
        const result = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'stateful-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            stateful_code_environment: 'agent-user',
          },
          toolNames: ['list_workspace_files'],
          actionsEnabled: false,
        });

        expect(result.configurable.codeExecutionContext).toEqual(
          expect.objectContaining({
            executionProfile: 'stateful',
            runtimeSessionHint: `v2:agent-user:${fingerprint('user_123', 'stateful-agent')}`,
          }),
        );
      } finally {
        delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
      }
    });

    it.each(['create_worktree', 'remove_worktree'])(
      'discovers workspace capabilities for standalone %s',
      async (name) => {
        const capabilities = [
          AgentCapabilities.tools,
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
        ];
        const req = createMockReq(capabilities);
        req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
          environments: [
            attachedEnvironment({ configSchema: { admission: { durableRequests: true } } }),
          ],
        };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockResolveCodeExecutionWorkspaceContext.mockImplementationOnce(
          async ({ context, requiresLiveCapabilities }) =>
            requiresLiveCapabilities
              ? {
                  ...context,
                  codeWorkspace: {
                    environmentId: 'personal-machine',
                    workspaceId: 'project-a',
                    linkedWorktrees: true,
                    operations: ['create_worktree', 'remove_worktree'],
                  },
                }
              : context,
        );

        const { loadedTools } = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'attached-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            code_environment_id: 'personal-machine',
          },
          toolNames: [name],
          toolRegistry: new Map([[name, { name, toolType: 'builtin' }]]),
          actionsEnabled: false,
        });

        expect(mockResolveCodeExecutionWorkspaceContext).toHaveBeenCalledWith(
          expect.objectContaining({ requiresLiveCapabilities: true }),
        );
        expect(loadedTools.map((tool) => tool.name)).toEqual([name]);
      },
    );

    it('loads bash execution through the attached worker transport', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.config.endpoints[EModelEndpoint.agents].codeApiMaxRetryWaitMs = 0;
      req.body = {
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
        environments: [
          attachedEnvironment({
            configSchema: {
              limits: {
                maxCommandTimeoutMs: 80_000,
                defaultCommandTimeoutMs: 60_000,
                maxQueueWaitMs: 0,
                maxRequestTimeoutMs: 90_000,
                maxRunTimeoutMs: 180_000,
                minCommandAdmissionMs: 15_000,
              },
              admission: {
                queueWaitMs: 60_000,
                initialDelayMs: 1_000,
                maxDelayMs: 30_000,
                multiplier: 2,
                jitterRatio: 0.2,
              },
            },
          }),
        ],
      };
      const toolRegistry = new Map([
        [AgentConstants.BASH_TOOL, { name: AgentConstants.BASH_TOOL }],
      ]);

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: {
          id: 'attached-agent',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          stateful_code_environment: 'agent-user',
          code_environment_id: 'personal-machine',
          git_identity: { name: 'LibreChat Agent', email: 'agent@example.com' },
        },
        toolNames: [AgentConstants.BASH_TOOL],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(mockCreateAttachedWorkspaceBashTool).toHaveBeenCalledWith({
        authHeaders: expect.any(Function),
        baseUrl: 'http://attached-code.test/v1',
        workspaceId: 'project-a',
        defaultCanExecute: true,
        onLaneGit: mockLaneGitRecorder,
        gitIdentity: { name: 'LibreChat Agent', email: 'agent@example.com' },
        maxTimeoutMs: 65_000,
        defaultTimeoutMs: 60_000,
        maxQueueWaitMs: 0,
        codeApiMaxRetryWaitMs: 0,
        maxRequestTimeoutMs: 90_000,
        maxRunTimeoutMs: 180_000,
        admission: {
          queueWaitMs: 60_000,
          initialDelayMs: 1_000,
          maxDelayMs: 30_000,
          multiplier: 2,
          jitterRatio: 0.2,
        },
        minCommandAdmissionMs: 15_000,
      });
      expect(mockResolveCodeExecutionWorkspaceContext).toHaveBeenCalledWith(
        expect.objectContaining({ requestedSelections: req.body.codeWorkspaces }),
      );
      expect(result.loadedTools).toContainEqual({ name: AgentConstants.BASH_TOOL });
    });

    it('records the lane for the requesting user and the resolved conversation', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.config.endpoints[EModelEndpoint.agents].pullRequests = { allowAllRepositories: true };
      req.body = {
        conversationId: 'body-convo',
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
        environments: [attachedEnvironment()],
      };
      mockCreateLaneGitRecorder.mockClear();

      await loadToolsForExecution({
        req,
        res: {},
        agent: {
          id: 'attached-agent',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          stateful_code_environment: 'agent-user',
          code_environment_id: 'personal-machine',
        },
        conversationId: 'resolved-convo',
        toolNames: [AgentConstants.BASH_TOOL],
        toolRegistry: new Map([[AgentConstants.BASH_TOOL, { name: AgentConstants.BASH_TOOL }]]),
        actionsEnabled: false,
      });

      expect(mockCreateLaneGitRecorder).toHaveBeenCalledWith(
        expect.objectContaining({
          enabled: true,
          user: req.user.id,
          conversationId: 'resolved-convo',
          workspace: { environmentId: 'personal-machine', workspaceId: 'project-a' },
          getConvoLaneContext: expect.any(Function),
          reserveConvoLaneGitSeq: expect.any(Function),
          setConvoLaneGit: expect.any(Function),
        }),
      );
      const { setConvoLaneGit } = mockCreateLaneGitRecorder.mock.calls[0][0];
      const input = { user: 'u', conversationId: 'c', laneGit: { branch: 'main', head: null } };
      await setConvoLaneGit(input);
      expect(mockSetConvoLaneGit).toHaveBeenCalledWith(input);
    });

    it.each([
      ['a moved conversation', 3, 3],
      ['a conversation never moved', 0, 0],
      ['a conversation whose admitted read carried no epoch', undefined, undefined],
    ])(
      'fences the lane report by the epoch of the admitted decision for %s',
      async (_label, admitted, expected) => {
        const capabilities = [
          AgentCapabilities.tools,
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
        ];
        const req = createMockReq(capabilities);
        req.config.endpoints[EModelEndpoint.agents].pullRequests = { allowAllRepositories: true };
        req.resolvedConversation = {
          conversationId: 'resolved-convo',
          codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
          ...(admitted === undefined ? {} : { codeAttachmentEpoch: admitted }),
        };
        req.body = {
          conversationId: 'resolved-convo',
          codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
        };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
          environments: [attachedEnvironment()],
        };
        mockCreateLaneGitRecorder.mockClear();

        await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'attached-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            stateful_code_environment: 'agent-user',
            code_environment_id: 'personal-machine',
          },
          conversationId: 'resolved-convo',
          toolNames: [AgentConstants.BASH_TOOL],
          toolRegistry: new Map([[AgentConstants.BASH_TOOL, { name: AgentConstants.BASH_TOOL }]]),
          actionsEnabled: false,
        });

        expect(mockCreateLaneGitRecorder.mock.calls[0][0].admittedEpoch).toBe(expected);
      },
    );

    it.each([
      ['unset', undefined],
      ['disabled', { enabled: false }],
    ])('does not enable lane recording when pull requests are %s', async (_label, setting) => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      if (setting) req.config.endpoints[EModelEndpoint.agents].pullRequests = setting;
      req.body = {
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
        environments: [attachedEnvironment()],
      };
      mockCreateLaneGitRecorder.mockClear();

      await loadToolsForExecution({
        req,
        res: {},
        agent: {
          id: 'attached-agent',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          stateful_code_environment: 'agent-user',
          code_environment_id: 'personal-machine',
        },
        conversationId: 'resolved-convo',
        toolNames: [AgentConstants.BASH_TOOL],
        toolRegistry: new Map([[AgentConstants.BASH_TOOL, { name: AgentConstants.BASH_TOOL }]]),
        actionsEnabled: false,
      });

      expect(mockCreateLaneGitRecorder).toHaveBeenCalledWith(
        expect.objectContaining({ enabled: false }),
      );
    });

    it('passes negotiated lane, sandbox and detached command capabilities to the attached bash tool', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.body = {
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      req.config.endpoints[EModelEndpoint.agents].statefulCodeSessions = {
        environments: [attachedEnvironment()],
      };
      mockResolveCodeExecutionWorkspaceContext.mockImplementationOnce(async ({ context }) => ({
        ...context,
        codeWorkspace: {
          environmentId: 'personal-machine',
          workspaceId: 'project-a',
          operations: attachedWorkspaceOperations,
          linkedWorktrees: true,
          nativeSandbox: true,
          detachedCommands: true,
        },
      }));

      await loadToolsForExecution({
        req,
        res: {},
        agent: {
          id: 'attached-agent',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          stateful_code_environment: 'agent-user',
          code_environment_id: 'personal-machine',
        },
        toolNames: [AgentConstants.BASH_TOOL],
        toolRegistry: new Map([[AgentConstants.BASH_TOOL, { name: AgentConstants.BASH_TOOL }]]),
        actionsEnabled: false,
      });

      expect(mockCreateAttachedWorkspaceBashTool).toHaveBeenLastCalledWith(
        expect.objectContaining({
          linkedWorktrees: true,
          nativeSandbox: true,
          detachedCommands: true,
        }),
      );
    });

    describe('in a conversation that chose no workspace', () => {
      const SKYNET = 'code-yuwoQAAPhY1WMaDD6oIk';
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.skills,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const terra = {
        id: 'agent_nw3URLZi7gDH4kDgHGsWF',
        tools: [Tools.execute_code],
        stateful_code_sessions: true,
        code_environment_id: SKYNET,
      };
      const createDecisionReq = (codeEnvironmentMode) => {
        const req = createMockReq(capabilities);
        req.config.endpoints.agents.statefulCodeSessions = {
          environments: [attachedEnvironment({ id: SKYNET, name: 'Skynet' })],
        };
        req.body = { codeEnvironmentMode };
        req.resolvedConversation = { conversationId: 'convo-nows', codeEnvironmentMode };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        mockResolveCodeExecutionWorkspaceContext.mockImplementationOnce(
          jest.requireActual('@librechat/api').resolveCodeExecutionWorkspaceContext,
        );
        return req;
      };
      const loadFor = (req, toolNames, toolRegistry) =>
        loadToolsForExecution({
          req,
          res: {},
          conversationId: 'convo-nows',
          requestBody: req.body,
          agent: terra,
          toolNames,
          toolRegistry,
          actionsEnabled: false,
        });

      it('loads a skill on the managed route instead of requiring an attached workspace', async () => {
        const result = await loadFor(createDecisionReq('without_attached'), [
          AgentConstants.SKILL_TOOL,
        ]);

        expect(result.configurable.codeExecutionContext).toEqual(
          expect.objectContaining({ executionProfile: 'default', statefulSessions: false }),
        );
        expect(result.configurable.codeExecutionContext.environmentType).toBeUndefined();
        expect(mockResolveCodeExecutionWorkspaceContext).toHaveBeenCalledTimes(1);
      });

      it('offers none of the attached machine tools', async () => {
        const toolRegistry = new Map(
          [AgentConstants.BASH_TOOL, Tools.execute_code].map((name) => [name, { name }]),
        );

        const result = await loadFor(
          createDecisionReq('without_attached'),
          [AgentConstants.BASH_TOOL, Tools.execute_code],
          toolRegistry,
        );

        expect(result.loadedTools).toEqual([]);
        expect(mockCreateAttachedWorkspaceBashTool).not.toHaveBeenCalled();
        expect(mockLoadToolsUtil).not.toHaveBeenCalled();
      });

      it('keeps the initializer opt-out for the definitions of a partial agent record', async () => {
        const req = createDecisionReq('without_attached');
        req.config.endpoints.agents.capabilities.push(AgentCapabilities.programmatic_tools);
        mockGetEndpointsConfig.mockResolvedValue(
          createEndpointsConfig(req.config.endpoints.agents.capabilities),
        );
        const loadDefinitions = (attachedEnvironmentOptOut) =>
          loadAgentTools({
            req,
            res: {},
            agent: { id: terra.id, tools: [Tools.execute_code, 'calculator'] },
            definitionsOnly: true,
            codeExecutionContext: {
              baseUrl: 'https://api.librechat.ai/v1',
              codeSessionKey: 'execute_code',
              executionProfile: 'default',
              statefulSessions: false,
            },
            attachedEnvironmentOptOut,
          });

        await loadDefinitions(true);
        const optedOut = mockLoadToolDefinitions.mock.calls.at(-1)[0];
        await loadDefinitions(undefined);
        const kept = mockLoadToolDefinitions.mock.calls.at(-1)[0];

        expect(optedOut.codeExecutionEnabled).toBe(false);
        expect(kept.codeExecutionEnabled).toBe(true);
      });

      it('still requires a workspace selection when the conversation runs on attached machines', async () => {
        const result = await loadFor(createDecisionReq('attached'), [AgentConstants.SKILL_TOOL]);
        expect(result.unavailable.get(AgentConstants.SKILL_TOOL)).toContain(
          'Choose an attached workspace',
        );
      });
    });

    it('loads a skill and MCP tool without probing the attached worker', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.skills,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.body = {
        codeWorkspaces: [{ environmentId: 'personal-machine', workspaceId: 'project-a' }],
      };
      req.config.endpoints.agents.statefulCodeSessions = {
        environments: [attachedEnvironment()],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockResolveCodeExecutionWorkspaceContext.mockImplementationOnce(
        jest.requireActual('@librechat/api').resolveCodeExecutionWorkspaceContext,
      );
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new DOMException('Status request timed out', 'TimeoutError'));

      try {
        const result = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'attached-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            code_environment_id: 'personal-machine',
          },
          toolNames: [AgentConstants.SKILL_TOOL, 'lookup_mcp_example'],
          toolRegistry: new Map([['lookup_mcp_example', { name: 'lookup_mcp_example' }]]),
        });

        expect(result.configurable.codeExecutionContext).toMatchObject({
          environmentType: 'attached',
          environmentId: 'personal-machine',
          bridgeWorkerId: 'worker-abc',
          baseUrl: 'http://attached-code.test/v1',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(mockLoadToolsUtil).toHaveBeenCalledWith(
          expect.objectContaining({ tools: ['lookup_mcp_example'] }),
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('resolves stateful routing when handle_skill is the only requested tool', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      process.env.LIBRECHAT_CODE_BASEURL_STATEFUL = 'http://code-stateful.test/v1';

      try {
        const result = await loadToolsForExecution({
          req,
          res: {},
          agent: {
            id: 'stateful-agent',
            tools: [Tools.execute_code],
            stateful_code_sessions: true,
            stateful_code_environment: 'agent-user',
          },
          toolNames: [AgentConstants.SKILL_TOOL],
          actionsEnabled: false,
        });

        expect(result.configurable.codeExecutionContext).toEqual(
          expect.objectContaining({
            executionProfile: 'stateful',
            runtimeSessionHint: `v2:agent-user:${fingerprint('user_123', 'stateful-agent')}`,
          }),
        );
      } finally {
        delete process.env.LIBRECHAT_CODE_BASEURL_STATEFUL;
      }
    });

    it('loads bash PTC under the legacy programmatic tool name when code capabilities are enabled', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const toolRegistry = new Map([['custom_tool', { name: 'custom_tool' }]]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(result.loadedTools.map((tool) => tool.name)).toEqual([
        Constants.PROGRAMMATIC_TOOL_CALLING,
      ]);
      expect(result.configurable.toolRegistry).toBe(toolRegistry);
      expect(result.configurable.ptcToolMap.size).toBe(0);
    });

    it('passes run-scoped MCP tool definitions into PTC execution loading', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const serverName = 'ClickHouse';
      const mcpTool = `list_tables${Constants.mcp_delimiter}${serverName}`;
      const mcpAvailableTools = {
        [serverName]: {
          [mcpTool]: {
            function: {
              name: mcpTool,
              description: 'List tables',
              parameters: { type: 'object', properties: {} },
            },
          },
        },
      };
      const toolRegistry = new Map([
        [mcpTool, { name: mcpTool, allowed_callers: ['code_execution'] }],
      ]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        mcpAvailableTools,
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({
          tools: [mcpTool],
          options: expect.objectContaining({
            mcpAvailableTools,
          }),
        }),
      );
    });

    it('loads only code_execution tools into the PTC execution map', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const programmaticTool = {
        name: 'programmatic_tool',
        invoke: jest.fn(),
      };
      const toolRegistry = new Map([
        [
          programmaticTool.name,
          { name: programmaticTool.name, allowed_callers: ['code_execution'] },
        ],
        ['direct_tool', { name: 'direct_tool', allowed_callers: ['direct'] }],
      ]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolsUtil.mockResolvedValue({
        loadedTools: [programmaticTool],
        toolContextMap: {},
      });

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({ tools: ['programmatic_tool'] }),
      );
      expect([...result.configurable.ptcToolMap.keys()]).toEqual(['programmatic_tool']);
    });

    it('intersects PTC loading with the SDK live caller projection', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const activeTool = { name: 'active_programmatic_tool', invoke: jest.fn() };
      const deferredTool = { name: 'deferred_programmatic_tool', invoke: jest.fn() };
      const toolRegistry = new Map([
        [activeTool.name, { name: activeTool.name, allowed_callers: ['code_execution'] }],
        [
          deferredTool.name,
          {
            name: deferredTool.name,
            allowed_callers: ['code_execution'],
            defer_loading: true,
          },
        ],
      ]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolsUtil.mockResolvedValue({
        loadedTools: [activeTool],
        toolContextMap: {},
      });

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        callerCapabilityProjection: {
          version: 1,
          directToolNames: [],
          codeExecutionToolNames: [activeTool.name],
          directOnlyToolNames: [],
          codeExecutionOnlyToolNames: [activeTool.name],
        },
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({ tools: [activeTool.name] }),
      );
      expect([...result.configurable.ptcToolMap.keys()]).toEqual([activeTool.name]);
    });

    it('treats an empty versioned caller projection as authoritative', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const toolRegistry = new Map([
        [
          'deferred_programmatic_tool',
          { name: 'deferred_programmatic_tool', allowed_callers: ['code_execution'] },
        ],
      ]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        callerCapabilityProjection: {
          version: 1,
          directToolNames: [],
          codeExecutionToolNames: [],
          directOnlyToolNames: [],
          codeExecutionOnlyToolNames: [],
        },
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
      expect(result.configurable.ptcToolMap).toEqual(new Map());
    });

    it('falls back to registry projection for unknown snapshot versions', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const programmaticTool = { name: 'programmatic_tool', invoke: jest.fn() };
      const toolRegistry = new Map([
        [
          programmaticTool.name,
          { name: programmaticTool.name, allowed_callers: ['code_execution'] },
        ],
      ]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      mockLoadToolsUtil.mockResolvedValue({
        loadedTools: [programmaticTool],
        toolContextMap: {},
      });

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        callerCapabilityProjection: {
          version: 2,
          directToolNames: [],
          codeExecutionToolNames: [],
          directOnlyToolNames: [],
          codeExecutionOnlyToolNames: [],
        },
        actionsEnabled: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledWith(
        expect.objectContaining({ tools: [programmaticTool.name] }),
      );
    });

    it('does not lazily load PTC for an attached worker without confirmed stateful support', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.stateful_code_sessions,
      ];
      const req = createMockReq(capabilities);
      req.config.endpoints.agents.statefulCodeSessions = {
        environments: [
          {
            id: 'personal',
            name: 'Personal',
            type: 'attached',
            owner: 'deployment',
            baseURL: 'https://attached.example',
            workerId: 'worker',
          },
        ],
      };
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: {
          id: 'agent_ptc',
          tools: [Tools.execute_code],
          stateful_code_sessions: true,
          code_environment_id: 'personal',
        },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry: new Map(),
        actionsEnabled: false,
      });
      expect(result.loadedTools.map((tool) => tool.name)).not.toContain(
        Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
      );
    });

    it.each([
      { statefulWorkspace: false, runtimes: ['bash'], supported: false },
      { statefulWorkspace: true, runtimes: ['py'], supported: false },
      { statefulWorkspace: true, runtimes: ['bash'], supported: false },
    ])(
      'suppresses workspace-unaware attached PTC: stateful=$statefulWorkspace runtimes=$runtimes',
      async ({ statefulWorkspace, runtimes, supported }) => {
        const capabilities = [
          AgentCapabilities.tools,
          AgentCapabilities.programmatic_tools,
          AgentCapabilities.execute_code,
          AgentCapabilities.stateful_code_sessions,
        ];
        const req = createMockReq(capabilities);
        const environment = {
          id: 'personal',
          name: 'Personal',
          type: 'attached',
          owner: 'deployment',
          baseURL: 'https://attached.example',
          workerId: `worker-${statefulWorkspace}-${runtimes[0]}`,
          pairing: {
            workerId: `worker-${statefulWorkspace}-${runtimes[0]}`,
            tokenEnv: 'TEST_PTC_DEPLOYMENT_TOKEN',
          },
        };
        req.config.endpoints.agents.statefulCodeSessions = { environments: [environment] };
        mockGetAppConfig.mockResolvedValueOnce({
          endpoints: { agents: { statefulCodeSessions: { environments: [environment] } } },
        });
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
        process.env.TEST_PTC_DEPLOYMENT_TOKEN = `deployment-token-${statefulWorkspace}`;
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              workerId: environment.workerId,
              online: true,
              ready: true,
              leaseExpiresInMs: 45_000,
              capabilities: { statefulWorkspace, sandboxProfile: 'native-srt', runtimes },
            }),
          ),
        );
        try {
          const result = await loadToolsForExecution({
            req,
            res: {},
            agent: {
              id: 'agent_ptc',
              tools: [Tools.execute_code],
              stateful_code_sessions: true,
              code_environment_id: 'personal',
            },
            toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
            toolRegistry: new Map(),
            actionsEnabled: false,
          });
          expect(
            result.loadedTools.some(
              (tool) => tool.name === Constants.BASH_PROGRAMMATIC_TOOL_CALLING,
            ),
          ).toBe(supported);
          expect(mockGetAppConfig).toHaveBeenCalledTimes(1);
          expect(fetchSpy).toHaveBeenCalledTimes(1);
        } finally {
          fetchSpy.mockRestore();
          delete process.env.TEST_PTC_DEPLOYMENT_TOKEN;
        }
      },
    );

    it('does not load PTC when programmatic tools capability is disabled', async () => {
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.execute_code];
      const req = createMockReq(capabilities);
      const toolRegistry = new Map([['custom_tool', { name: 'custom_tool' }]]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [Tools.execute_code] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(result.loadedTools.map((tool) => tool.name)).toEqual([]);
      expect(result.configurable.toolRegistry).toBeUndefined();
      expect(result.configurable.ptcToolMap).toBeUndefined();
    });

    it('does not load PTC when agent did not request execute_code', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      const req = createMockReq(capabilities);
      const toolRegistry = new Map([['custom_tool', { name: 'custom_tool' }]]);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_ptc', tools: [] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry,
        actionsEnabled: false,
      });

      expect(result.loadedTools.map((tool) => tool.name)).toEqual([]);
      expect(result.configurable.toolRegistry).toBeUndefined();
      expect(result.configurable.ptcToolMap).toBeUndefined();
    });

    it('should skip action tool loading when actionsEnabled=false', async () => {
      const req = createMockReq([]);
      req.config = {};

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123' },
        toolNames: [regularTool, actionToolName],
        actionsEnabled: false,
      });

      expect(mockLoadActionSets).not.toHaveBeenCalled();
      expect(result.loadedTools).toBeDefined();
    });

    it('should load action tools when actionsEnabled=true', async () => {
      const req = createMockReq([AgentCapabilities.actions]);
      req.config = {};

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123' },
        toolNames: [actionToolName],
        actionsEnabled: true,
      });

      expect(mockLoadActionSets).toHaveBeenCalledWith({ agentId: 'agent_123' });
    });

    it('blocks decrypted persisted action secrets before execution-time domain work', async () => {
      const req = createMockReq([AgentCapabilities.actions]);
      req.config.filters = {
        actionMetadata: {
          pii: {
            fields: ['oauth_client_secret'],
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
      };
      const metadata = {
        domain: 'https://api.example.com',
        raw_spec: '{}',
        oauth_client_secret: 'encrypted-value',
      };
      const { encodeActionDomainName } = jest.requireActual('@librechat/api');
      const name = `get_weather${actionDelimiter}${encodeActionDomainName(metadata.domain)}`;
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'action_private_auth',
          metadata,
        },
      ]);
      mockOpenActionMetadata.mockResolvedValue({
        ...metadata,
        oauth_client_secret: 'PRIVATE-OAUTH',
      });

      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123' },
        toolNames: [name],
        actionsEnabled: true,
      });
      expect(result.loadedTools).toEqual([]);
      expect(result.unavailable.get(name)).toBe(
        'The action did not pass the required checks. This tool was not run.',
      );

      expect(mockOpenActionMetadata).toHaveBeenCalledWith(expect.objectContaining({ metadata }));
      expect(mockDomainParser).not.toHaveBeenCalled();
      expect(mockCreateActionTool).not.toHaveBeenCalled();
    });

    it('should resolve actionsEnabled from capabilities when not explicitly provided', async () => {
      const capabilities = [AgentCapabilities.tools];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123' },
        toolNames: [actionToolName],
      });

      expect(mockGetEndpointsConfig).toHaveBeenCalled();
      expect(mockLoadActionSets).not.toHaveBeenCalled();
    });

    it('should not call loadActionSets when there are no action tools', async () => {
      const req = createMockReq([AgentCapabilities.actions]);
      req.config = {};

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_123' },
        toolNames: [regularTool],
        actionsEnabled: true,
      });

      expect(mockLoadActionSets).not.toHaveBeenCalled();
    });
  });

  describe('checkCapability logic', () => {
    const createCheckCapability = (enabledCapabilities, logger = { warn: jest.fn() }) => {
      return (capability) => {
        const enabled = enabledCapabilities.has(capability);
        if (!enabled) {
          const isToolCapability = [
            AgentCapabilities.file_search,
            AgentCapabilities.execute_code,
            AgentCapabilities.web_search,
          ].includes(capability);
          const suffix = isToolCapability ? ' despite configured tool.' : '.';
          logger.warn(`Capability "${capability}" disabled${suffix}`);
        }
        return enabled;
      };
    };

    it('should return true when capability is enabled', () => {
      const enabledCapabilities = new Set([AgentCapabilities.deferred_tools]);
      const checkCapability = createCheckCapability(enabledCapabilities);

      expect(checkCapability(AgentCapabilities.deferred_tools)).toBe(true);
    });

    it('should return false when capability is not enabled', () => {
      const enabledCapabilities = new Set([]);
      const checkCapability = createCheckCapability(enabledCapabilities);

      expect(checkCapability(AgentCapabilities.deferred_tools)).toBe(false);
    });

    it('should log warning with "despite configured tool" for tool capabilities', () => {
      const logger = { warn: jest.fn() };
      const enabledCapabilities = new Set([]);
      const checkCapability = createCheckCapability(enabledCapabilities, logger);

      checkCapability(AgentCapabilities.file_search);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('despite configured tool'));

      logger.warn.mockClear();
      checkCapability(AgentCapabilities.execute_code);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('despite configured tool'));

      logger.warn.mockClear();
      checkCapability(AgentCapabilities.web_search);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('despite configured tool'));
    });

    it('should log warning without "despite configured tool" for non-tool capabilities', () => {
      const logger = { warn: jest.fn() };
      const enabledCapabilities = new Set([]);
      const checkCapability = createCheckCapability(enabledCapabilities, logger);

      checkCapability(AgentCapabilities.deferred_tools);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Capability "deferred_tools" disabled.'),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('despite configured tool'),
      );

      logger.warn.mockClear();
      checkCapability(AgentCapabilities.tools);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Capability "tools" disabled.'),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('despite configured tool'),
      );

      logger.warn.mockClear();
      checkCapability(AgentCapabilities.actions);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Capability "actions" disabled.'),
      );
    });

    it('should not log warning when capability is enabled', () => {
      const logger = { warn: jest.fn() };
      const enabledCapabilities = new Set([
        AgentCapabilities.deferred_tools,
        AgentCapabilities.file_search,
      ]);
      const checkCapability = createCheckCapability(enabledCapabilities, logger);

      checkCapability(AgentCapabilities.deferred_tools);
      checkCapability(AgentCapabilities.file_search);

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('defaultAgentCapabilities', () => {
    it('should include deferred_tools capability by default', () => {
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.deferred_tools);
    });

    it('should include all expected default capabilities', () => {
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.execute_code);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.file_search);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.web_search);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.artifacts);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.actions);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.context);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.ask_user_question);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.tools);
      expect(defaultAgentCapabilities).not.toContain(AgentCapabilities.chain);
      expect(defaultAgentCapabilities).not.toContain(AgentCapabilities.agent_builder);
      expect(defaultAgentCapabilities).toContain(AgentCapabilities.ocr);
    });
  });

  describe('userMCPAuthMap gating', () => {
    const shouldFetchMCPAuth = (tools) =>
      tools?.some((t) => t.includes(Constants.mcp_delimiter)) ?? false;

    it('should return true when agent has MCP tools', () => {
      const tools = ['web_search', `search${Constants.mcp_delimiter}my-mcp-server`, 'calculator'];
      expect(shouldFetchMCPAuth(tools)).toBe(true);
    });

    it('should return false when agent has no MCP tools', () => {
      const tools = ['web_search', 'calculator', 'code_interpreter'];
      expect(shouldFetchMCPAuth(tools)).toBe(false);
    });

    it('should return false when tools is empty', () => {
      expect(shouldFetchMCPAuth([])).toBe(false);
    });

    it('should return false when tools is undefined', () => {
      expect(shouldFetchMCPAuth(undefined)).toBe(false);
    });

    it('should return false when tools is null', () => {
      expect(shouldFetchMCPAuth(null)).toBe(false);
    });

    it('should detect MCP tools with different server names', () => {
      const tools = [
        `listFiles${Constants.mcp_delimiter}file-server`,
        `query${Constants.mcp_delimiter}db-server`,
      ];
      expect(shouldFetchMCPAuth(tools)).toBe(true);
    });

    it('should return true even when only one tool is MCP', () => {
      const tools = [
        'web_search',
        'calculator',
        'code_interpreter',
        `echo${Constants.mcp_delimiter}test-server`,
      ];
      expect(shouldFetchMCPAuth(tools)).toBe(true);
    });
  });

  describe('deferredToolsEnabled integration', () => {
    it('should correctly determine deferredToolsEnabled from capabilities set', () => {
      const createCheckCapability = (enabledCapabilities) => {
        return (capability) => enabledCapabilities.has(capability);
      };

      const withDeferred = new Set([AgentCapabilities.deferred_tools, AgentCapabilities.tools]);
      const checkWithDeferred = createCheckCapability(withDeferred);
      expect(checkWithDeferred(AgentCapabilities.deferred_tools)).toBe(true);

      const withoutDeferred = new Set([AgentCapabilities.tools, AgentCapabilities.actions]);
      const checkWithoutDeferred = createCheckCapability(withoutDeferred);
      expect(checkWithoutDeferred(AgentCapabilities.deferred_tools)).toBe(false);
    });

    it('should use defaultAgentCapabilities when no capabilities configured', () => {
      const endpointsConfig = {};
      const enabledCapabilities = new Set(
        endpointsConfig?.capabilities ?? defaultAgentCapabilities,
      );

      expect(enabledCapabilities.has(AgentCapabilities.deferred_tools)).toBe(true);
    });
  });

  describe('multi-action domain collision regression', () => {
    // Two distinct OpenAPI Actions whose `servers[0].url` resolves to the
    // same hostname must both contribute their tools to the agent. The
    // previous implementation indexed processed action sets by encoded
    // domain, so the second action overwrote the first in the map and one
    // action's tools silently disappeared from the LLM payload.
    //
    // The encoded domain we use as the lookup key for the action sets is
    // mocked to a fixed string for both actions to make the collision
    // condition deterministic without depending on the real base64
    // truncation rules.
    const SHARED_DOMAIN = 'https://api.example.com';
    const ENCODED_DOMAIN = 'shared_dom';
    const LEGACY_ENCODED_DOMAIN = 'legacy_dom';

    const buildSpec = (operationId, path) =>
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: `Mock ${operationId}`, version: '1.0.0' },
        servers: [{ url: SHARED_DOMAIN }],
        paths: {
          [path]: {
            get: {
              operationId,
              summary: `Mock ${operationId}`,
              responses: {
                200: {
                  description: 'OK',
                  content: { 'application/json': { schema: { type: 'object' } } },
                },
              },
            },
          },
        },
      });

    const actionA = {
      action_id: 'action_a',
      metadata: {
        domain: SHARED_DOMAIN,
        raw_spec: buildSpec('echoMessage', '/echo'),
      },
    };
    const actionB = {
      action_id: 'action_b',
      metadata: {
        domain: SHARED_DOMAIN,
        raw_spec: buildSpec('listItems', '/items'),
      },
    };

    const toolNameA = `echoMessage${actionDelimiter}${ENCODED_DOMAIN}`;
    const toolNameB = `listItems${actionDelimiter}${ENCODED_DOMAIN}`;

    beforeEach(() => {
      // Both actions share a hostname → both call sites get the same encoded
      // value back. This is precisely the collision shape that triggered
      // the bug in production.
      mockDomainParser.mockResolvedValue(ENCODED_DOMAIN);
      mockLegacyDomainEncode.mockReturnValue(LEGACY_ENCODED_DOMAIN);
      mockOpenActionMetadata.mockImplementation(async ({ metadata }) => metadata);
      mockCreateActionTool.mockImplementation(async ({ name, requestBuilder }) => ({
        name,
        // Surface the request builder identity on the returned tool so
        // assertions can verify each tool was wired to the correct action's
        // builder, not its sibling's.
        _builder: requestBuilder,
        // Resolve instead of returning undefined;
        // chains `.then(handleToolOutput)` directly onto this call, which
        // would throw synchronously on an undefined return and mask the
        // test as a simulated runtime crash.
        _call: jest.fn().mockResolvedValue('{"status":"ok"}'),
        schema: {},
        description: '',
      }));
    });

    const expectBothActionsResolved = (calls) => {
      const callsByName = new Map(calls.map((c) => [c[0].name, c[0]]));
      expect(callsByName.has(toolNameA)).toBe(true);
      expect(callsByName.has(toolNameB)).toBe(true);
      // Each tool's request builder must come from the matching action's
      // own parsed spec — not the sibling's. The previous bug would either
      // route both to the same action's builders (and drop one as
      // undefined) or silently skip one entirely.
      const builderA = callsByName.get(toolNameA).requestBuilder;
      const builderB = callsByName.get(toolNameB).requestBuilder;
      expect(builderA).toBeDefined();
      expect(builderB).toBeDefined();
      expect(builderA).not.toBe(builderB);
      // Each builder targets its own operation path — confirms the
      // request builder lookup didn't cross-contaminate between actions.
      expect(builderA.path).toBe('/echo');
      expect(builderB.path).toBe('/items');
    };

    it('loadAgentTools resolves both actions when they share a hostname', async () => {
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_collision', tools: [toolNameA, toolNameB] },
        definitionsOnly: false,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      expectBothActionsResolved(mockCreateActionTool.mock.calls);
    });

    it.each([
      ['loadAgentTools', (params) => loadAgentTools({ ...params, definitionsOnly: false })],
      [
        'loadToolsForExecution',
        (params) =>
          loadToolsForExecution({
            ...params,
            toolNames: params.agent.tools,
            actionsEnabled: true,
          }),
      ],
    ])(
      '%s hands librechat.yaml its own allowed domains, not a stored list',
      async (_name, load) => {
        mockLoadActionSets.mockResolvedValue([actionA]);
        const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
        const req = createMockReq(capabilities);
        req.config.actions = { allowedDomains: [SHARED_DOMAIN] };
        req.config.config = { actions: { allowedDomains: ['yaml.example.com'] } };
        mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

        await load({ req, res: {}, agent: { id: 'agent_collision', tools: [toolNameA] } });

        expect(mockCreateActionTool).toHaveBeenCalledTimes(1);
        expect(mockCreateActionTool.mock.calls[0][0]).toMatchObject({
          allowedDomains: [SHARED_DOMAIN],
          operatorDomains: ['yaml.example.com'],
        });
      },
    );

    it('loadAgentTools starts every action domain check before any resolves and keeps tool order', async () => {
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      const releases = [];
      mockDomainParser.mockImplementation(
        () => new Promise((resolve) => releases.push(() => resolve(ENCODED_DOMAIN))),
      );
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const pending = loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_collision', tools: [toolNameA, toolNameB] },
        definitionsOnly: false,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(mockDomainParser).toHaveBeenCalledTimes(2);
      releases.forEach((release) => release());
      await pending;

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      expectBothActionsResolved(mockCreateActionTool.mock.calls);
    });

    it('loadAgentTools rejects when an action domain check throws', async () => {
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      mockDomainParser.mockRejectedValue(new Error('dns failure'));
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_collision', tools: [toolNameA, toolNameB] },
          definitionsOnly: false,
        }),
      ).rejects.toThrow('dns failure');
      expect(mockCreateActionTool).not.toHaveBeenCalled();
    });

    it('loadAgentTools is order-invariant for two actions sharing a hostname', async () => {
      // Reverse the actionSets order — what used to flip the "winner" of
      // the encoded-domain Map overwrite must now make zero observable
      // difference.
      mockLoadActionSets.mockResolvedValue([actionB, actionA]);
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_collision', tools: [toolNameA, toolNameB] },
        definitionsOnly: false,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      expectBothActionsResolved(mockCreateActionTool.mock.calls);
    });

    it.each([
      'same host',
      'other host',
      'other host with invalid spec',
      'schema conversion',
      'only healthy requested',
    ])('keeps an independent action after failed inspection (%s)', async (scenario) => {
      const { encodeActionDomainName } = jest.requireActual('@librechat/api');
      const other = scenario.startsWith('other host');
      const first = structuredClone(actionA);
      if (scenario.endsWith('invalid spec')) first.metadata.raw_spec = '{';
      if (scenario === 'schema conversion') {
        const spec = JSON.parse(first.metadata.raw_spec);
        spec.paths['/echo'].parameters = {};
        first.metadata.raw_spec = JSON.stringify(spec);
      }
      const second = other
        ? {
            ...actionB,
            metadata: {
              domain: 'https://other.example.com',
              raw_spec: buildSpec('echoMessage', '/items').replaceAll(
                SHARED_DOMAIN,
                'https://other.example.com',
              ),
            },
          }
        : actionB;
      const encode = (domain) => encodeActionDomainName(domain).replaceAll('---', '_');
      const failed = `echoMessage${actionDelimiter}${encode(SHARED_DOMAIN)}`;
      const healthy = `${other ? 'echoMessage' : 'listItems'}${actionDelimiter}${encode(second.metadata.domain)}`;
      mockDomainParser.mockImplementation(async (domain) => encode(domain));
      mockLoadActionSets.mockResolvedValue([first, second]);
      mockOpenActionMetadata.mockImplementation(async ({ metadata }) => {
        if (scenario !== 'schema conversion' && metadata.raw_spec === first.metadata.raw_spec)
          throw new Error('/private/key');
        return metadata;
      });
      const both = scenario !== 'only healthy requested';
      const result = await loadToolsForExecution({
        req: createMockReq([AgentCapabilities.actions]),
        res: {},
        agent: { id: 'agent_collision', actions: ['ref_action_action_a', 'ref_action_action_b'] },
        toolNames: both ? [failed, healthy] : [healthy],
        actionsEnabled: true,
      });
      expect(result.loadedTools.map((tool) => tool.name)).toEqual([healthy]);
      if (both) expect(result.unavailable.get(failed)).toMatch(/not run/i);
      expect(result.unavailable?.get(healthy)).toBeUndefined();
    });

    it('loadToolsForExecution resolves both actions when they share a hostname', async () => {
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      const req = createMockReq([AgentCapabilities.actions]);
      req.config = {};

      await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_collision' },
        toolNames: [toolNameA, toolNameB],
        actionsEnabled: true,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      expectBothActionsResolved(mockCreateActionTool.mock.calls);
    });

    it.each([
      ['a run nobody can sign in for', true],
      ['a run somebody can sign in for', false],
      ['a run that does not say', undefined],
    ])(
      'passes on to action tools what the run says about attendance: %s',
      async (_label, unattended) => {
        mockLoadActionSets.mockResolvedValue([actionA]);
        const req = createMockReq([AgentCapabilities.actions]);
        req.config = {};

        await loadToolsForExecution({
          req,
          res: {},
          agent: { id: 'agent_collision' },
          toolNames: [toolNameA],
          actionsEnabled: true,
          unattended,
        });

        expect(mockCreateActionTool).toHaveBeenCalledTimes(1);
        expect(mockCreateActionTool.mock.calls[0][0].unattended).toBe(unattended);
      },
    );

    it('gives code the action functions that the registry holds for it', async () => {
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.actions,
        AgentCapabilities.programmatic_tools,
        AgentCapabilities.execute_code,
      ];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const result = await loadToolsForExecution({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_collision', tools: [Tools.execute_code, toolNameA] },
        toolNames: [Constants.BASH_PROGRAMMATIC_TOOL_CALLING],
        toolRegistry: new Map([
          [toolNameA, { name: toolNameA, allowed_callers: ['code_execution'] }],
        ]),
        actionsEnabled: true,
      });

      expect([...result.configurable.ptcToolMap.keys()]).toEqual([toolNameA]);
      expect(mockCreateActionTool).toHaveBeenCalledTimes(1);
    });

    it('loadAgentTools resolves legacy-format tool names via the legacy encoding branch', async () => {
      // Agents whose tool names predate the current domain encoding store
      // them under `legacyDomainEncode`'s output. The map registers both
      // encodings per function so these keep resolving after the fix;
      // this test exercises the `if (legacyNormalized !== normalizedDomain)`
      // branch, which was previously never hit by any test.
      mockLoadActionSets.mockResolvedValue([actionA]);
      const legacyToolName = `echoMessage${actionDelimiter}${LEGACY_ENCODED_DOMAIN}`;
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_legacy', tools: [legacyToolName] },
        definitionsOnly: false,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(1);
      const [callArgs] = mockCreateActionTool.mock.calls[0];
      expect(callArgs.name).toBe(legacyToolName);
      expect(callArgs.requestBuilder.path).toBe('/echo');
    });

    it('definitions-only loading emits the selected legacy action name', async () => {
      mockLoadActionSets.mockResolvedValue([actionA]);
      const legacyToolName = `echoMessage${actionDelimiter}${LEGACY_ENCODED_DOMAIN}`;
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      mockLoadToolDefinitions.mockImplementationOnce(async (_options, dependencies) => {
        const definitions = await dependencies.getActionToolDefinitions('agent_legacy', [
          legacyToolName,
        ]);
        expect(definitions).toEqual([
          expect.objectContaining({ name: legacyToolName, description: 'Mock echoMessage' }),
        ]);
        return {
          toolDefinitions: definitions,
          toolRegistry: new Map(),
          hasDeferredTools: false,
        };
      });

      await loadAgentTools({
        req,
        res: {},
        agent: {
          id: 'agent_legacy',
          tools: [legacyToolName],
          tool_options: { [legacyToolName]: { run_in_background: true } },
        },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
    });

    it('loadAgentTools distinguishes operationIds that differ only by `---` vs `_`', async () => {
      // `openapiToFunction` uses the user-supplied operationId verbatim
      // and only sanitizes the synthetic `<method>_<path>` fallback, and
      // `sanitizeOperationId` preserves `-`. So two operations whose
      // operationIds differ only by `---` vs `_` (e.g. `get_foo---bar`
      // and `get_foo_bar`) are legitimately distinct on the same spec —
      // or, here, on two actions sharing a hostname.
      //
      // Normalization must only touch the encoded-domain suffix after
      // `actionDelimiter`; if it also collapsed the operationId, both
      // tools would write to the same map slot and resolve to the
      // surviving entry's request builder.
      const hyphenSpec = {
        action_id: 'action_hyphen',
        metadata: {
          domain: SHARED_DOMAIN,
          raw_spec: buildSpec('get_foo---bar', '/foo-bar'),
        },
      };
      const underscoreSpec = {
        action_id: 'action_underscore',
        metadata: {
          domain: SHARED_DOMAIN,
          raw_spec: buildSpec('get_foo_bar', '/foo_bar'),
        },
      };
      mockLoadActionSets.mockResolvedValue([hyphenSpec, underscoreSpec]);

      const hyphenTool = `get_foo---bar${actionDelimiter}${ENCODED_DOMAIN}`;
      const underscoreTool = `get_foo_bar${actionDelimiter}${ENCODED_DOMAIN}`;
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_hyphen', tools: [hyphenTool, underscoreTool] },
        definitionsOnly: false,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      const callsByName = new Map(mockCreateActionTool.mock.calls.map((c) => [c[0].name, c[0]]));
      expect(callsByName.has(hyphenTool)).toBe(true);
      expect(callsByName.has(underscoreTool)).toBe(true);
      expect(callsByName.get(hyphenTool).requestBuilder.path).toBe('/foo-bar');
      expect(callsByName.get(underscoreTool).requestBuilder.path).toBe('/foo_bar');
      // Critical: the two must resolve to distinct builders. If the
      // operationId half of the key is normalized, both collapse to
      // the same map slot and one silently overwrites the other.
      expect(callsByName.get(hyphenTool).requestBuilder).not.toBe(
        callsByName.get(underscoreTool).requestBuilder,
      );
    });

    it('loadAgentTools resolves raw `---`-separated tool names from agent.tools', async () => {
      // Hostnames at or below ENCODED_DOMAIN_LENGTH round-trip through
      // `domainParser(..., true)` as a `---`-separated string, and agents
      // persist that raw form in `agent.tools`. The map is always keyed
      // with the `_`-collapsed form, so the lookup must normalize the
      // incoming name or short-hostname tools silently drop out.
      mockDomainParser.mockResolvedValue('shared---dom');
      mockLoadActionSets.mockResolvedValue([actionA, actionB]);
      const rawNameA = `echoMessage${actionDelimiter}shared---dom`;
      const rawNameB = `listItems${actionDelimiter}shared---dom`;
      const capabilities = [AgentCapabilities.tools, AgentCapabilities.actions];
      const req = createMockReq(capabilities);
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_short', tools: [rawNameA, rawNameB] },
        definitionsOnly: false,
      });

      expect(mockCreateActionTool).toHaveBeenCalledTimes(2);
      const callsByName = new Map(mockCreateActionTool.mock.calls.map((c) => [c[0].name, c[0]]));
      expect(callsByName.has(rawNameA)).toBe(true);
      expect(callsByName.has(rawNameB)).toBe(true);
      expect(callsByName.get(rawNameA).requestBuilder.path).toBe('/echo');
      expect(callsByName.get(rawNameB).requestBuilder.path).toBe('/items');
    });
  });

  /**
   * `AgentCapabilities` is the instance-wide switch; `FILE_SEARCH`/`RUN_CODE` are
   * the per-role grants. A tool has to clear both, on the definitions path and the
   * runtime path alike — otherwise a denied user is handed a definition the model
   * will call and the loader will refuse.
   */
  describe('loadAgentTools — tool role permission gating', () => {
    const capabilities = [
      AgentCapabilities.tools,
      AgentCapabilities.file_search,
      AgentCapabilities.execute_code,
      AgentCapabilities.web_search,
    ];

    const denyPermission = (deniedType) =>
      mockGetRoleByName.mockResolvedValue(
        buildRole({ [deniedType]: { [Permissions.USE]: false } }),
      );

    beforeEach(() => {
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
    });

    it('omits file_search from definitions when FILE_SEARCH.USE is denied', async () => {
      denyPermission(PermissionTypes.FILE_SEARCH);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code] },
        tool_resources: { file_search: { file_ids: ['search-file'] } },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).not.toContain(Tools.file_search);
      expect(callArgs.tools).toContain(Tools.execute_code);
    });

    it('does not prime search files for a denied user', async () => {
      denyPermission(PermissionTypes.FILE_SEARCH);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search] },
        tool_resources: { file_search: { file_ids: ['search-file'] } },
        definitionsOnly: true,
      });

      expect(mockPrimeSearchFiles).not.toHaveBeenCalled();
    });

    it('omits file_search from the runtime loader when FILE_SEARCH.USE is denied', async () => {
      denyPermission(PermissionTypes.FILE_SEARCH);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code] },
        definitionsOnly: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolsUtil.mock.calls[0];
      expect(callArgs.tools).not.toContain(Tools.file_search);
      expect(callArgs.tools).toContain(Tools.execute_code);
    });

    it('omits execute_code when RUN_CODE.USE is denied', async () => {
      denyPermission(PermissionTypes.RUN_CODE);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code] },
        tool_resources: { execute_code: { file_ids: ['code-file'] } },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).not.toContain(Tools.execute_code);
      expect(callArgs.tools).toContain(Tools.file_search);
      expect(mockPrimeCodeFiles).not.toHaveBeenCalled();
    });

    /** Dropping `execute_code` from the tool list is not enough: this flag also
     *  reaches tool classification and the programmatic bash tool, either of
     *  which would otherwise run code for a role denied `RUN_CODE`. */
    it('clears codeExecutionEnabled for the definitions payload when RUN_CODE is denied', async () => {
      denyPermission(PermissionTypes.RUN_CODE);

      await loadAgentTools({
        req: createMockReq([...capabilities, AgentCapabilities.programmatic_tools]),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.execute_code, 'calculator'] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.codeExecutionEnabled).toBe(false);
    });

    it('keeps both tools when the role grants them', async () => {
      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toEqual(
        expect.arrayContaining([Tools.file_search, Tools.execute_code]),
      );
      expect(callArgs.codeExecutionEnabled).toBe(true);
    });

    it('omits web_search from definitions when WEB_SEARCH.USE is denied', async () => {
      denyPermission(PermissionTypes.WEB_SEARCH);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search, Tools.execute_code] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).not.toContain(Tools.web_search);
      expect(callArgs.tools).toContain(Tools.execute_code);
    });

    it('omits web_search from the runtime loader when WEB_SEARCH.USE is denied', async () => {
      denyPermission(PermissionTypes.WEB_SEARCH);

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search, Tools.execute_code] },
        definitionsOnly: false,
      });

      expect(mockLoadToolsUtil).toHaveBeenCalledTimes(1);
      const [callArgs] = mockLoadToolsUtil.mock.calls[0];
      expect(callArgs.tools).not.toContain(Tools.web_search);
      expect(callArgs.tools).toContain(Tools.execute_code);
    });

    it('keeps web_search when the role grants it', async () => {
      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toContain(Tools.web_search);
    });

    it('keeps web_search in the runtime loader when the role grants it', async () => {
      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.web_search] },
        definitionsOnly: false,
      });

      const [callArgs] = mockLoadToolsUtil.mock.calls[0];
      expect(callArgs.tools).toContain(Tools.web_search);
    });

    it('fails closed when the role lookup throws', async () => {
      mockGetRoleByName.mockRejectedValue(new Error('role lookup failed'));

      await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code, 'calculator'] },
        definitionsOnly: true,
      });

      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toEqual(['calculator']);
    });

    it('skips the permission check when the capability is already disabled', async () => {
      const toolsOnly = [AgentCapabilities.tools];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(toolsOnly));

      await loadAgentTools({
        req: createMockReq(toolsOnly),
        res: {},
        agent: { id: 'agent_123', tools: [Tools.file_search, Tools.execute_code, 'calculator'] },
        definitionsOnly: true,
      });

      expect(mockGetRoleByName).not.toHaveBeenCalled();
      const [callArgs] = mockLoadToolDefinitions.mock.calls[0];
      expect(callArgs.tools).toEqual(['calculator']);
    });
  });

  describe('loadAgentTools: direct image_edit_oai selection', () => {
    const capabilities = [AgentCapabilities.tools];

    beforeEach(() => {
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
    });

    it('builds dynamicToolContextMap.image_edit_oai in definitions-only mode when image_edit_oai is selected directly', async () => {
      const result = await loadAgentTools({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_edit', tools: ['image_edit_oai'] },
        tool_resources: {
          [EToolResources.image_edit]: {
            files: [{ file_id: 'img-1', filename: 'photo.png', type: 'image/png' }],
          },
        },
        definitionsOnly: true,
      });

      expect(result.dynamicToolContextMap?.image_edit_oai).toContain('img-1');
      expect(result.dynamicToolContextMap?.image_edit_oai).toContain('image_edit_oai');
    });

    it('enforces content filters on image_edit tool_resources when image_edit_oai is selected directly', async () => {
      const req = createMockReq(capabilities);
      req.config = {
        ...req.config,
        filters: {
          files: {
            pii: {
              starterPatterns: [],
              customPatterns: [
                {
                  id: 'classified',
                  label: 'classified',
                  regex: 'CLASSIFIED-[A-Z]+',
                },
              ],
            },
          },
        },
      };

      await expect(
        loadAgentTools({
          req,
          res: {},
          agent: { id: 'agent_edit', tools: ['image_edit_oai'] },
          tool_resources: {
            [EToolResources.image_edit]: {
              files: [{ file_id: 'img-1', filename: 'CLASSIFIED-IMG.png', type: 'image/png' }],
            },
          },
          definitionsOnly: true,
        }),
      ).rejects.toThrow();
    });
  });

  describe('loadToolsForExecution: legacy action agents with InitializedAgent tools: []', () => {
    it('loads unreferenced legacy actions using toolNames when InitializedAgent.tools is empty', async () => {
      const capabilities = [AgentCapabilities.actions];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const encodedDomain = Buffer.from('api.weather.com').toString('base64').substring(0, 10);
      const legacyToolName = `getWeather${actionDelimiter}${encodedDomain}`;
      const rawSpec = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Weather API', version: '1.0.0' },
        servers: [{ url: 'https://api.weather.com' }],
        paths: {
          '/weather': {
            get: { operationId: 'getWeather', responses: { 200: { description: 'ok' } } },
          },
        },
      });
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'act_legacy_exec',
          agent_id: 'agent_legacy_exec',
          metadata: { domain: 'api.weather.com', raw_spec: rawSpec, auth: { type: 'none' } },
        },
      ]);
      mockOpenActionMetadata.mockImplementation(async (action) => action?.metadata);
      mockDomainParser.mockResolvedValue(encodedDomain);
      mockLegacyDomainEncode.mockReturnValue(encodedDomain);
      const createdTool = { name: legacyToolName };
      mockCreateActionTool.mockResolvedValue(createdTool);

      const result = await loadToolsForExecution({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_legacy_exec', tools: [], actions: undefined },
        toolNames: [legacyToolName],
        actionsEnabled: true,
      });

      expect(mockLoadActionSets).toHaveBeenCalledWith({ agentId: 'agent_legacy_exec' });
      expect(result.loadedTools).toContain(createdTool);
    });

    it('loads unreferenced legacy short-domain actions when model calls normalized underscore tool names', async () => {
      const capabilities = [AgentCapabilities.actions];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));
      const normalizedToolName = `get${actionDelimiter}wttr_in`;
      const rawSpec = JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Wttr API', version: '1.0.0' },
        servers: [{ url: 'https://wttr.in' }],
        paths: {
          '/': {
            get: { operationId: 'get', responses: { 200: { description: 'ok' } } },
          },
        },
      });
      mockLoadActionSets.mockResolvedValue([
        {
          action_id: 'act_short_exec',
          agent_id: 'agent_short_exec',
          metadata: { domain: 'wttr.in', raw_spec: rawSpec, auth: { type: 'none' } },
        },
      ]);
      mockOpenActionMetadata.mockImplementation(async (action) => action?.metadata);
      mockDomainParser.mockResolvedValue('wttr---in');
      mockLegacyDomainEncode.mockReturnValue('wttr---in');
      const createdTool = { name: normalizedToolName };
      mockCreateActionTool.mockResolvedValue(createdTool);

      const result = await loadToolsForExecution({
        req: createMockReq(capabilities),
        res: {},
        agent: { id: 'agent_short_exec', tools: [], actions: undefined },
        toolNames: [normalizedToolName],
        actionsEnabled: true,
      });

      expect(mockLoadActionSets).toHaveBeenCalledWith({ agentId: 'agent_short_exec' });
      expect(result.loadedTools).toContain(createdTool);
    });
  });

  describe('admin tool filter enforcement (filteredTools / includedTools)', () => {
    it('strips admin-filtered tools from loadAgentTools(definitionsOnly=true) without dropping non-governed tools under includedTools', async () => {
      const capabilities = [
        AgentCapabilities.tools,
        AgentCapabilities.execute_code,
        AgentCapabilities.web_search,
        AgentCapabilities.file_search,
      ];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const req = createMockReq(capabilities);
      req.config.includedTools = ['google'];
      req.config.filteredTools = ['google'];

      await loadAgentTools({
        req,
        res: {},
        agent: {
          id: 'agent_filtered_defs',
          tools: [
            'calculator',
            'google',
            'image_gen_oai',
            'image_edit_oai',
            Tools.web_search,
            Tools.file_search,
            Tools.execute_code,
          ],
        },
        definitionsOnly: true,
      });

      expect(mockLoadToolDefinitions).toHaveBeenCalledTimes(1);
      const passedTools = mockLoadToolDefinitions.mock.calls[0][0].tools;
      expect(passedTools).toContain('google');
      expect(passedTools).toContain(Tools.web_search);
      expect(passedTools).toContain(Tools.file_search);
      expect(passedTools).toContain(Tools.execute_code);
      expect(passedTools).not.toContain('calculator');
      expect(passedTools).not.toContain('image_gen_oai');
      expect(passedTools).not.toContain('image_edit_oai');
    });

    it('strips admin-filtered tools from loadAgentTools(definitionsOnly=false)', async () => {
      const capabilities = [AgentCapabilities.tools];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const req = createMockReq(capabilities);
      req.config.filteredTools = ['calculator'];

      const result = await loadAgentTools({
        req,
        res: {},
        agent: { id: 'agent_filtered_legacy', tools: ['calculator'] },
        definitionsOnly: false,
      });

      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
      expect(result).toEqual({});
    });

    it('blocks admin-filtered tools at execution time in loadToolsForExecution (including pending approvals hidden meanwhile)', async () => {
      const capabilities = [AgentCapabilities.tools];
      mockGetEndpointsConfig.mockResolvedValue(createEndpointsConfig(capabilities));

      const req = createMockReq(capabilities);
      req.config.filteredTools = ['calculator'];

      const toolRegistry = new Map([['calculator', { name: 'calculator' }]]);
      const result = await loadToolsForExecution({
        req,
        res: {},
        agent: { id: 'agent_exec_filtered', tools: ['calculator'] },
        toolNames: ['calculator'],
        toolRegistry,
      });

      expect(mockLoadToolsUtil).not.toHaveBeenCalled();
      expect(result.loadedTools).toEqual([]);
      expect(result.unavailable?.get('calculator')).toMatch(/not available/i);
    });
  });
});
