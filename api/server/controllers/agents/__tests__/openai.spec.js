/**
 * Unit tests for OpenAI-compatible API controller
 * Tests that recordCollectedUsage is called correctly for token spending
 */

const { ErrorTypes, ResourceType } = require('librechat-data-provider');

const mockProcessStream = jest.fn().mockResolvedValue(undefined);
const mockSpendTokens = jest.fn().mockResolvedValue({});
const mockSpendStructuredTokens = jest.fn().mockResolvedValue({});
const mockRecordCollectedUsage = jest
  .fn()
  .mockResolvedValue({ input_tokens: 100, output_tokens: 50 });
const mockGetBalanceConfig = jest.fn().mockReturnValue({ enabled: true });
const mockGetTransactionsConfig = jest.fn().mockReturnValue({ enabled: true });
const mockResolveMemoryAvailability = jest.fn().mockResolvedValue(true);
const mockBuildAgentScopedContext = jest.fn().mockResolvedValue(new Map());
const mockBuildAgentContextAttachmentsByAgentId = jest.fn().mockReturnValue(new Map());
const mockBuildInlineMemoryContext = jest.fn().mockResolvedValue('');
const mockApplyContextToAgent = jest.fn().mockResolvedValue(undefined);
const mockCompletionUsage = {
  prompt_tokens: 125,
  completion_tokens: 50,
  total_tokens: 175,
  primary: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
  subagent: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
};
const mockBuildCompletionUsage = jest.fn().mockReturnValue(mockCompletionUsage);
const mockEnrollAgentExecution = jest.fn();
let mockExecution;

function resetMockExecution() {
  const controller = new AbortController();
  mockExecution = {
    signal: controller.signal,
    abort: jest.fn((reason) => controller.abort(reason)),
    track: jest.fn((promise) => promise),
    beginProviderExecution: jest.fn(async () => {
      if (controller.signal.aborted) {
        throw Object.assign(new Error('request disconnected'), {
          code: 'RUN_REPLACED',
          status: 409,
        });
      }
    }),
    settle: jest.fn().mockResolvedValue(undefined),
  };
  mockEnrollAgentExecution.mockResolvedValue(mockExecution);
}
const mockInitialSessions = new Map([['execute_code', { session_id: 'seeded' }]]);
const mockGetSafeErrorMetadata = jest.fn((error) => {
  const status = error?.status ?? error?.statusCode ?? error?.response?.status;
  return {
    type: error instanceof Error ? 'Error' : 'UnknownError',
    ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }),
  };
});
const mockHasActivePiiPatterns = (config) =>
  config != null &&
  (config.starterPatterns == null ||
    config.starterPatterns.length > 0 ||
    (config.customPatterns?.length ?? 0) > 0);
const mockHasModelBoundContentProtection = (filters, legacyPii) => {
  const sourcePolicies = [
    legacyPii,
    filters?.messages?.pii,
    filters?.agentInstructions?.pii,
    filters?.conversationStarters?.pii,
    filters?.skills?.pii,
    filters?.memories?.pii,
    filters?.files?.pii,
    filters?.toolArguments?.pii,
    filters?.modelParameters?.pii,
    filters?.actionMetadata?.pii,
  ];
  if (sourcePolicies.some(mockHasActivePiiPatterns)) {
    return true;
  }
  const filePolicy = filters?.files?.pii;
  return (
    filePolicy?.uninspectable === 'block' &&
    (filePolicy.fields == null ||
      filePolicy.fields.some((field) =>
        ['content', 'extracted_text', 'transcript'].includes(field),
      ))
  );
};
class MockAgentRunEnvelopeError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'AgentRunEnvelopeError';
  }
}
const mockCreateAgentRunEnvelope = jest.fn(
  ({ protocol, requestId, receivedAt, principal, payload }) => ({
    version: 1,
    protocol,
    requestId,
    receivedAt,
    principal: {
      userId: principal.id,
      ...(principal.role != null && { role: principal.role }),
      ...(principal.tenantId != null && { tenantId: principal.tenantId }),
    },
    payload: JSON.parse(JSON.stringify(payload)),
  }),
);
const mockBuildSkillPrimedIdsByName = jest.fn((manualSkillPrimes, alwaysApplySkillPrimes) => {
  const primed = {};
  for (const skill of alwaysApplySkillPrimes ?? []) {
    primed[skill.name] = skill._id.toString();
  }
  for (const skill of manualSkillPrimes ?? []) {
    primed[skill.name] = skill._id.toString();
  }
  return Object.keys(primed).length > 0 ? primed : undefined;
});
const mockEnrichWithSkillConfigurable = jest.fn((result) => result);
const mockBuildAgentToolContext = jest.fn(({ agent, config }) => ({
  agent,
  endpointTokenConfig: config.endpointTokenConfig,
  toolRegistry: config.toolRegistry,
  userMCPAuthMap: config.userMCPAuthMap,
  tool_resources: config.tool_resources,
  actionsEnabled: config.actionsEnabled,
  accessibleSkillIds: config.accessibleSkillIds,
  activeSkillNames: config.activeSkillNames,
  codeEnvAvailable: config.codeEnvAvailable,
  skillAuthoringAvailable: config.skillAuthoringAvailable,
  fileAuthoringToolNames: config.fileAuthoringToolNames,
  skillPrimedIdsByName:
    mockBuildSkillPrimedIdsByName(config.manualSkillPrimes, config.alwaysApplySkillPrimes) ?? {},
}));
const mockEnrichLoadedToolsWithAgentContext = jest.fn(({ result, req, ctx }) =>
  mockEnrichWithSkillConfigurable({
    result,
    context: {
      req,
      accessibleSkillIds: ctx.accessibleSkillIds,
      codeEnvAvailable: ctx.codeEnvAvailable === true,
      skillPrimedIdsByName: ctx.skillPrimedIdsByName,
      activeSkillNames: ctx.activeSkillNames,
      skillAuthoringAvailable: ctx.skillAuthoringAvailable === true,
      fileAuthoringToolNames: ctx.fileAuthoringToolNames,
    },
  }),
);
const mockCanAuthorSkillFiles = jest.fn(
  ({ scopedEditableSkillIds = [], skillCreateAllowed }) =>
    scopedEditableSkillIds.length > 0 || skillCreateAllowed === true,
);
const mockGetSkillToolDeps = jest.fn(() => ({}));

jest.mock('nanoid', () => ({
  nanoid: jest.fn(() => 'mock-nanoid-123'),
}));

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  Callback: { TOOL_ERROR: 'TOOL_ERROR' },
  ToolEndHandler: jest.fn(),
  formatAgentMessages: jest.fn().mockReturnValue({
    messages: [],
    indexTokenCountMap: {},
  }),
}));

const mockPrepareKeyGrant = jest.fn(async () => undefined);
const mockIsGranted = jest.fn(() => false);
jest.mock('~/server/services/ApiKeys/grants', () => ({
  prepare: (...args) => mockPrepareKeyGrant(...args),
}));

jest.mock('~/server/services/Config', () => ({ getAppConfig: jest.fn() }));

jest.mock('@librechat/api', () => ({
  createRemoteAgentPorts: (wiring) =>
    jest.requireActual('@librechat/api').createRemoteAgentPorts(wiring, require('@librechat/api')),
  createRemoteAgentExecutor: (deps) =>
    jest.requireActual('@librechat/api').createRemoteAgentExecutor(deps, require('@librechat/api')),
  admitRemoteAgentRun: (...args) =>
    jest.requireActual('@librechat/api').admitRemoteAgentRun(...args, require('@librechat/api')),
  createRemoteRun: (...args) =>
    jest.requireActual('@librechat/api').createRemoteRun(...args, require('@librechat/api')),
  createCachedTokenCounter: jest.fn(async () => () => 1),
  createRemoteToolOptions: (...args) =>
    jest.requireActual('@librechat/api').createRemoteToolOptions(...args),
  createRemoteUsageSettlement: (...args) =>
    jest
      .requireActual('@librechat/api')
      .createRemoteUsageSettlement(...args, require('@librechat/api')),
  setUpRemoteAgentRun: (...args) =>
    jest.requireActual('@librechat/api').setUpRemoteAgentRun(...args, {
      ...require('@librechat/api'),
      canAuthorSkillFiles: mockCanAuthorSkillFiles,
      isFatalAgentInitializationError: require('~/server/services/ToolService')
        .isFatalAgentInitializationError,
    }),
  discoverRemoteRunAgents: (params, deps) => {
    const {
      discoverConnectedAgents,
      resolveSubagentGraphs,
      createRemoteSubagentHooks,
    } = require('@librechat/api');
    return jest.requireActual('@librechat/api').discoverRemoteRunAgents(params, deps, {
      discoverConnectedAgents,
      resolveSubagentGraphs,
      createRemoteSubagentHooks,
    });
  },
  createRemoteSubagentHooks: (params) =>
    jest.requireActual('@librechat/api').createRemoteSubagentHooks(params, {
      buildAgentContextAttachmentsByAgentId: (...args) =>
        mockBuildAgentContextAttachmentsByAgentId(...args),
      buildAgentScopedContext: (...args) => mockBuildAgentScopedContext(...args),
      buildInlineMemoryContext: (...args) => mockBuildInlineMemoryContext(...args),
      applyContextToAgent: (...args) => mockApplyContextToAgent(...args),
    }),
  createMarketplaceAwareAgentLoader: (...args) =>
    jest.requireActual('@librechat/api').createMarketplaceAwareAgentLoader(...args),
  isGranted: (...args) => mockIsGranted(...args),
  createKeyRunRecorder: jest.requireActual('@librechat/api').createKeyRunRecorder,
  collectModelBoundAgentFiles: (...args) =>
    jest.requireActual('@librechat/api').collectModelBoundAgentFiles(...args),
  projectsAccessFor: () => async () => true,
  projectReaderFor: () => async () => null,
  createChatCompletionOutput: (...args) =>
    jest.requireActual('@librechat/api').createChatCompletionOutput(...args),
  resolveChatConversationId: (...args) =>
    jest.requireActual('@librechat/api').resolveChatConversationId(...args),
  handleChatStorageError: (...args) =>
    jest.requireActual('@librechat/api').handleChatStorageError(...args),
  getModelEndUsage: (...args) => jest.requireActual('@librechat/api').getModelEndUsage(...args),
  createApiModelCallbacks: (...args) =>
    jest.requireActual('@librechat/api').createApiModelCallbacks(...args),
  prepareRemoteChatPrompt: (...args) =>
    jest.requireActual('@librechat/api').prepareRemoteChatPrompt(...args),
  createFileProvisionRecovery: () =>
    jest.requireActual('@librechat/api').createFileProvisionRecovery(),
  createGeneratedFileQueue: (...args) =>
    jest.requireActual('@librechat/api').createGeneratedFileQueue(...args),
  getAgentErrorMetadata: (...args) =>
    jest.requireActual('@librechat/api').getAgentErrorMetadata(...args),
  loadSkillAccess: (...args) => jest.requireActual('@librechat/api').loadSkillAccess(...args),
  isTemporaryTurn: (...args) => jest.requireActual('@librechat/api').isTemporaryTurn(...args),
  /* Provisioning moved into this package; the controllers build the callback from it. */
  createProvisionFilesCallback: () => async () => {},
  createAgentExecutionContext: (context) => context,
  resolveApiConversationProject: jest.fn((...args) =>
    jest.requireActual('@librechat/api').resolveApiConversationProject(...args),
  ),
  /** Grants both by default; the capability set is what these specs vary. */
  resolveToolRoleGrants: jest.fn(async () => ({
    runCode: true,
    fileSearch: true,
    webSearch: true,
  })),
  collectReachableAgents: (roots) => {
    const agents = [];
    const pending = [...roots];
    const visited = new Set();
    for (let index = 0; index < pending.length; index++) {
      const agent = pending[index];
      if (!agent || visited.has(agent)) {
        continue;
      }
      visited.add(agent);
      agents.push(agent);
      pending.push(...(agent.subagentAgentConfigs ?? []));
    }
    return agents;
  },
  /** Pass-through: the controller strips UI-only activity-label parts
   *  before SDK formatting; the mock must expose it like any other used
   *  export or the call throws before the assertions run. */
  stripActivityLabelParts: jest.fn((payload) => payload),
  writeSSE: jest.fn(),
  setupStreamingResponse: (...args) =>
    jest.requireActual('@librechat/api').setupStreamingResponse(...args),
  createOwnedToolEndHandler: jest.fn(
    (...args) => new (require('@librechat/agents').ToolEndHandler)(...args),
  ),
  createRun: jest.fn().mockResolvedValue({
    processStream: mockProcessStream,
  }),
  createTerminalRunErrorObserver: (...args) =>
    jest.requireActual('@librechat/api').createTerminalRunErrorObserver(...args),
  applyContextToAgent: (...args) => mockApplyContextToAgent(...args),
  buildAgentScopedContext: (...args) => mockBuildAgentScopedContext(...args),
  buildInlineMemoryContext: (...args) => mockBuildInlineMemoryContext(...args),
  buildAgentContextAttachmentsByAgentId: (...args) =>
    mockBuildAgentContextAttachmentsByAgentId(...args),
  createChunk: jest.fn().mockReturnValue({}),
  completeOpenAIToolCalls: jest.requireActual('@librechat/api').completeOpenAIToolCalls,
  buildRunToolSet: jest.fn().mockReturnValue(new Set()),
  convertMessages: jest.fn((...args) =>
    jest.requireActual('@librechat/api').convertMessages(...args),
  ),
  buildInitialToolSessions: jest.fn().mockReturnValue(mockInitialSessions),
  AgentRunEnvelopeError: MockAgentRunEnvelopeError,
  createAgentRunEnvelope: (...args) => mockCreateAgentRunEnvelope(...args),
  createRemoteExecutionContext: jest.fn((...args) =>
    jest.requireActual('@librechat/api').createRemoteExecutionContext(...args),
  ),
  getRemoteRunKeyId: (...args) => jest.requireActual('@librechat/api').getRemoteRunKeyId(...args),
  resolveAdmittedCodeEnvironmentDecision: (...args) =>
    jest.requireActual('@librechat/api').resolveAdmittedCodeEnvironmentDecision(...args),
  createMCPRuntimeRequestBody: ({
    messageId,
    conversationId,
    parentMessageId,
    codeEnvironmentMode,
    codeWorkspaces,
  }) => ({
    messageId,
    conversationId,
    ...(codeEnvironmentMode !== undefined && { codeEnvironmentMode }),
    ...(codeWorkspaces !== undefined && { codeWorkspaces }),
    ...(parentMessageId !== undefined && {
      parentMessageId: parentMessageId ?? '00000000-0000-0000-0000-000000000000',
    }),
  }),
  scopeSkillIds: jest.fn().mockImplementation((ids) => ids),
  resolveAgentScopedSkillIds: jest
    .fn()
    .mockImplementation(({ accessibleSkillIds }) => accessibleSkillIds),
  loadSkillStates: jest.fn().mockResolvedValue({ skillStates: {}, defaultActiveOnShare: false }),
  sendFinalChunk: jest.fn(),
  buildCompletionUsage: mockBuildCompletionUsage,
  createSafeUser: jest.fn(jest.requireActual('@librechat/api').createSafeUser),
  validateRequest: jest
    .fn()
    .mockReturnValue({ request: { model: 'agent-123', messages: [], stream: false } }),
  assertAgentModelAllowed: jest.fn().mockResolvedValue(undefined),
  initializeAgent: jest.fn().mockResolvedValue({
    id: 'agent-123',
    model: 'gpt-4',
    model_parameters: {},
    toolRegistry: {},
    edges: [],
  }),
  getBalanceConfig: mockGetBalanceConfig,
  createErrorResponse: jest.fn(),
  resolveMCPStrict: (...args) => jest.requireActual('@librechat/api').resolveMCPStrict(...args),
  checkMCPLoad: (...args) => jest.requireActual('@librechat/api').checkMCPLoad(...args),
  withRefusedMCP: (...args) => jest.requireActual('@librechat/api').withRefusedMCP(...args),
  createFirstChunk: jest.fn((context) => {
    const { createChunk } = require('@librechat/api');
    return createChunk(context, { role: 'assistant' });
  }),
  withChatCompletionOutputAdmission: (...args) =>
    jest.requireActual('@librechat/api').withChatCompletionOutputAdmission(...args),
  getTransactionsConfig: mockGetTransactionsConfig,
  recordCollectedUsage: mockRecordCollectedUsage,
  createSubagentUsageSink: jest.fn().mockReturnValue(jest.fn()),
  createAgentTokenConfigResolver: jest.fn(async ({ agentToolContexts, fallback }) => ({
    resolveEndpointTokenConfig: (usage) =>
      usage?.agentId != null && agentToolContexts?.has(usage.agentId)
        ? agentToolContexts.get(usage.agentId)?.endpointTokenConfig
        : fallback,
  })),
  extractManualSkills: jest.fn().mockReturnValue(undefined),
  injectSkillPrimes: jest.fn().mockReturnValue({
    initialMessages: [],
    indexTokenCountMap: {},
    inserted: 0,
    insertIdx: -1,
    alwaysApplyDropped: 0,
    alwaysApplyDedupedFromManual: 0,
  }),
  resolveRecursionLimit: jest.fn().mockReturnValue(50),
  createToolExecuteHandler: jest.fn().mockReturnValue({ handle: jest.fn() }),
  isChatCompletionValidationFailure: jest.fn().mockReturnValue(false),
  inspectContent: jest.fn().mockReturnValue(null),
  extractMessageContent: jest.fn().mockReturnValue([]),
  extractModelParameterContent: jest.fn().mockReturnValue([]),
  extractSkillContent: jest.fn().mockReturnValue([]),
  getBlockedOpaqueFileField: jest.fn().mockReturnValue(null),
  getContentTraversalFragments: jest.fn().mockReturnValue([]),
  isContentTraversalProtected: jest.fn().mockReturnValue(true),
  isContentTraversalLimitError: jest.fn((error) => error?.code === 'content_filter_uninspectable'),
  assertModelBoundContent: jest.fn(),
  hasModelBoundContentProtection: mockHasModelBoundContentProtection,
  isContentFilterError: jest.fn((error) => error?.code === 'content_filter_block'),
  getSafeErrorMetadata: mockGetSafeErrorMetadata,
  /** Mirrors the real helper's contract: generic copy under content protection, otherwise the
   *  provider's own message. Stripping of LangChain's docs URL is covered in its own unit test. */
  getUserFacingProviderError: (error, protectionEnabled) => {
    const { AgentModelPolicyError, AgentRunBalanceError, PreflightError, MCP_NOT_READY_MESSAGE } =
      jest.requireActual('@librechat/api');
    if (error instanceof AgentModelPolicyError || error instanceof AgentRunBalanceError) {
      return error.message;
    }
    if (error instanceof PreflightError) {
      return MCP_NOT_READY_MESSAGE;
    }
    if (protectionEnabled) {
      return 'An error occurred while processing the request';
    }
    return error instanceof Error ? error.message : 'An error occurred';
  },
  contentFilterBlockResponse: jest.fn().mockReturnValue({
    error: 'content_filter_block',
    message: 'Submitted content was blocked.',
  }),
  contentFilterUninspectableResponse: jest.fn().mockReturnValue({
    error: 'content_filter_uninspectable',
    message: 'Submitted file content could not be inspected before processing.',
    source: 'file',
    field: 'content',
  }),
  discoverConnectedAgents: jest.fn().mockResolvedValue({
    agentConfigs: new Map(),
    edges: [],
    skippedAgentIds: new Set(),
    userMCPAuthMap: undefined,
  }),
  resolveSubagentGraphs: jest.fn().mockResolvedValue(undefined),
  executeAgentRun: async ({
    envelope,
    runId,
    conversationId,
    connection,
    isPrincipalActive,
    execute,
    balance,
    handleExecutionError,
    beforeSettle,
  }) => {
    // As the real host does: holds the run's balance admission until it settles.
    const holds = jest.requireActual('@librechat/api').createBalanceReservations();
    const scope = {
      admitBalance: async (admission) => {
        if (balance) await holds.track(balance.admit(admission));
      },
    };
    let execution;
    let executionError;
    let closed = connection?.isClosed() ?? false;
    const removeCloseListener =
      connection?.onClose(() => {
        closed = true;
        execution?.abort();
      }) ?? (() => undefined);
    try {
      execution = await mockEnrollAgentExecution({
        runId,
        userId: envelope.principal.userId,
        conversationId,
        agentId: envelope.payload.model,
        protocol: envelope.protocol,
        isPrincipalActive,
      });
      if (closed || connection?.isClosed() === true) execution.abort();
      await execution.beginProviderExecution();
      return await execute(execution, scope);
    } catch (error) {
      executionError = error;
      if (handleExecutionError) return await handleExecutionError(error, execution?.signal);
      throw error;
    } finally {
      removeCloseListener();
      if (execution) {
        await beforeSettle?.(execution, executionError);
        await execution.settle(executionError);
      }
      await holds.release();
    }
  },
  waitForAgentExecutionWrites: async (writes) => {
    const results = await Promise.allSettled(writes);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  },
}));

jest.mock('~/server/controllers/ModelController', () => ({
  getEndpointModelsConfig: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/server/services/MCP', () => ({
  resolveConfigServers: jest.fn().mockResolvedValue({}),
}));

jest.mock('~/config', () => ({
  getMCPManager: jest.fn().mockReturnValue({}),
}));

jest.mock('~/server/services/Files/permissions', () => ({
  filterFilesByAgentAccess: jest.fn(),
}));

jest.mock('~/server/services/Endpoints/agents/skillDeps', () => ({
  getSkillToolDeps: mockGetSkillToolDeps,
  getSkillDbMethods: jest.fn(() => ({})),
  canAuthorSkillFiles: mockCanAuthorSkillFiles,
  withDeploymentSkillIds: jest.fn((ids = []) => ids),
  buildAgentToolContext: mockBuildAgentToolContext,
  resolveMemoryAvailability: mockResolveMemoryAvailability,
  enrichLoadedToolsWithAgentContext: mockEnrichLoadedToolsWithAgentContext,
}));

const mockResolveLinkedInstructions = jest.fn();
jest.mock('~/server/services/Endpoints/agents/linkedInstructions', () => ({
  getLinkedInstructionsResolver: jest.fn(() => mockResolveLinkedInstructions),
}));

jest.mock('~/cache', () => ({
  logViolation: jest.fn(),
  getLogStores: jest.fn(),
}));

jest.mock('~/server/services/ToolService', () => ({
  loadAgentTools: jest.fn().mockResolvedValue([]),
  loadToolsForExecution: jest.fn().mockResolvedValue([]),
  isFatalAgentInitializationError: jest.fn((...args) =>
    jest.requireActual('@librechat/api').isFatalAgentInitializationError(...args),
  ),
}));

const mockGetMultiplier = jest.fn().mockReturnValue(1);
const mockGetCacheMultiplier = jest.fn().mockReturnValue(null);

jest.mock('~/server/controllers/agents/callbacks', () => ({
  createToolEndCallback: jest.fn().mockReturnValue(jest.fn()),
  buildSummarizationHandlers: jest.fn().mockReturnValue({}),
  contextualizeModelUsage: jest.fn().mockImplementation((usage) => usage),
  agentLogHandlerObj: { handle: jest.fn() },
}));

jest.mock('~/server/services/PermissionService', () => ({
  findAccessibleResources: jest.fn().mockResolvedValue([]),
  checkPermission: jest.fn().mockResolvedValue(true),
}));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn().mockReturnValue({}),
}));

jest.mock('~/server/services/Files/Code/crud', () => ({
  batchUploadCodeEnvFiles: jest.fn().mockResolvedValue({ session_id: '', files: [] }),
}));

jest.mock('~/server/services/Files/Code/process', () => ({
  getSessionInfo: jest.fn().mockResolvedValue(null),
  checkIfActive: jest.fn().mockReturnValue(false),
}));

const mockUpdateBalance = jest.fn().mockResolvedValue({});
const mockBulkInsertTransactions = jest.fn().mockResolvedValue(undefined);

jest.mock('~/server/services/Agents/balance', () => ({
  admit: jest.fn().mockResolvedValue(undefined),
  admitBackground: jest.fn(),
}));

jest.mock('~/models', () => ({
  getAgentWithVersionCount: jest.fn(),
  getAgent: jest.fn().mockResolvedValue({ id: 'agent-123', name: 'Test Agent' }),
  getProjectFiles: jest.fn(),
  getFiles: jest.fn(),
  getOwnedFiles: jest.fn(),
  getMessages: jest.fn(),
  recordFilesUsage: jest.fn(),
  getUserKeyValues: jest.fn(),
  getUserCodeFiles: jest.fn(),
  getToolFilesByIds: jest.fn(),
  getCodeGeneratedFiles: jest.fn(),
  updateBalance: mockUpdateBalance,
  bulkInsertTransactions: mockBulkInsertTransactions,
  spendTokens: mockSpendTokens,
  spendStructuredTokens: mockSpendStructuredTokens,
  getMultiplier: mockGetMultiplier,
  getCacheMultiplier: mockGetCacheMultiplier,
  getConvoFiles: jest.fn().mockResolvedValue([]),
  getFormattedMemories: jest.fn().mockResolvedValue({ withKeys: '', withoutKeys: '' }),
  getConvo: jest.fn().mockResolvedValue(null),
  readAdmittedConvoCodeEnvironmentDecision: jest.fn().mockResolvedValue(null),
  isSubagentOwnerAdmissible: jest.fn().mockResolvedValue(true),
}));

describe('OpenAIChatCompletionController', () => {
  let OpenAIChatCompletionController;
  let req, res;

  beforeEach(() => {
    jest.clearAllMocks();
    resetMockExecution();

    const controller = require('../openai');
    OpenAIChatCompletionController = controller.OpenAIChatCompletionController;

    req = {
      body: {
        model: 'agent-123',
        messages: [{ role: 'user', content: 'Hello' }],
        stream: false,
      },
      user: { id: 'user-123' },
      config: {
        endpoints: {
          agents: { allowedProviders: ['openAI'] },
        },
      },
      once: jest.fn(),
      off: jest.fn(),
    };

    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      end: jest.fn(),
      write: jest.fn(),
      once: jest.fn(),
      off: jest.fn(),
    };
  });

  it.each([false, true])(
    'passes the authenticated user to model header resolution (stream=%s)',
    async (stream) => {
      const api = require('@librechat/api');
      const actual = jest.requireActual('@librechat/api');
      req.user.email = 'principal@example.org';
      req.user.federatedTokens = { access_token: 'private-token-canary' };
      req.body.user = 'caller@example.org';
      req.body.stream = stream;
      api.validateRequest.mockImplementationOnce(actual.validateRequest);
      mockCreateAgentRunEnvelope.mockImplementationOnce(actual.createAgentRunEnvelope);

      await OpenAIChatCompletionController(req, res);

      const [run] = api.createRun.mock.calls[0];
      expect(
        actual.resolveModelHeaders({
          headers: { 'X-User-Email': '{{LIBRECHAT_USER_EMAIL}}' },
          user: run.user,
        }),
      ).toEqual({ 'X-User-Email': req.user.email });
      const envelope = mockCreateAgentRunEnvelope.mock.results[0].value;
      expect(envelope.principal).toEqual({ userId: req.user.id });
      const serialized = JSON.stringify(envelope);
      expect(serialized).not.toContain(req.user.email);
      expect(serialized).not.toContain(req.user.federatedTokens.access_token);
    },
  );

  it.each([
    [true, true],
    [false, true],
    [true, false],
    [false, false],
  ])(
    'enforces the primary agent model policy before execution (stream=%s, protection=%s)',
    async (stream, protection) => {
      const api = require('@librechat/api');
      const db = require('~/models');
      const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
      api.assertAgentModelAllowed.mockImplementationOnce(
        jest.requireActual('@librechat/api').assertAgentModelAllowed,
      );
      db.getAgent.mockResolvedValueOnce({
        id: 'agent-123',
        provider: 'openAI',
        model: 'unavailable-model',
      });
      getEndpointModelsConfig.mockResolvedValueOnce({ openAI: ['available-model'] });
      req.body.stream = stream;
      if (protection) req.config.filters = { messages: { pii: {} } };
      api.validateRequest.mockImplementationOnce(
        jest.requireActual('@librechat/api').validateRequest,
      );

      await OpenAIChatCompletionController(req, res);

      expect(mockCreateAgentRunEnvelope.mock.results[0].value.payload.stream).toBe(stream);
      expect(getEndpointModelsConfig).toHaveBeenCalledWith(req, 'openAI');
      expect(res.status).toHaveBeenCalledWith(403);
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'The configured agent model is unavailable for this request.',
        'invalid_request_error',
        'model_not_allowed',
      );
      expect(require('~/cache').logViolation).not.toHaveBeenCalled();
      expect(api.initializeAgent).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'refuses an exhausted balance with 429 insufficient_quota before any model call (stream=%s)',
    async (stream) => {
      const api = require('@librechat/api');
      const balance = require('~/server/services/Agents/balance');
      const { AgentRunBalanceError } = jest.requireActual('@librechat/api');
      balance.admit.mockRejectedValueOnce(new AgentRunBalanceError());
      req.body.stream = stream;

      await OpenAIChatCompletionController(req, res);

      expect(balance.admit).toHaveBeenCalledWith(
        expect.objectContaining({
          req,
          res,
          user: 'user-123',
          appConfig: req.config,
          prompt: [],
        }),
      );
      expect(res.status).toHaveBeenCalledWith(429);
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Insufficient token balance for this request.',
        'insufficient_quota',
        'insufficient_quota',
      );
      expect(api.createRun).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
    },
  );

  /* The shared executor must keep this route's own order: where a run is refused decides what has
   * been read and whether the caller already holds an open stream. */
  describe('order of the steps before the model call', () => {
    let steps;
    const step =
      (name, value) =>
      async (...args) => {
        steps.push(name);
        return typeof value === 'function' ? value(...args) : value;
      };

    beforeEach(() => {
      const api = require('@librechat/api');
      steps = [];
      req.body.stream = true;
      api.validateRequest.mockImplementationOnce(
        jest.requireActual('@librechat/api').validateRequest,
      );
      api.initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: {},
        edges: [],
        memoryToolsRegistered: true,
      });
      mockBuildAgentScopedContext.mockImplementationOnce(step('files', new Map()));
      mockBuildInlineMemoryContext.mockImplementationOnce(
        jest.requireActual('@librechat/api').buildInlineMemoryContext,
      );
      require('~/models').getFormattedMemories.mockImplementationOnce(
        step('memories', { withKeys: 'likes blue', withoutKeys: 'likes blue' }),
      );
      require('~/server/services/Agents/balance').admit.mockImplementationOnce(step('balance'));
      res.flushHeaders.mockImplementationOnce(() => {
        steps.push('stream');
        res.headersSent = true;
      });
      api.createRun.mockImplementationOnce(step('model', { processStream: mockProcessStream }));
    });

    /** One-time steps a refused run never reached must not answer the next test. */
    afterEach(() => {
      const api = require('@librechat/api');
      const admit = require('~/server/services/Agents/balance').admit;
      const { getFormattedMemories } = require('~/models');
      for (const [mock, value] of [
        [mockBuildAgentScopedContext, new Map()],
        [mockBuildInlineMemoryContext, ''],
        [mockApplyContextToAgent, undefined],
        [getFormattedMemories, { withKeys: '', withoutKeys: '' }],
        [api.createRun, { processStream: mockProcessStream }],
        [admit, undefined],
      ]) {
        mock.mockReset().mockResolvedValue(value);
      }
    });

    it('checks the balance and opens the stream before it reads files and memories', async () => {
      mockApplyContextToAgent.mockImplementationOnce(step('instructions'));

      await OpenAIChatCompletionController(req, res);

      expect(steps).toEqual(['balance', 'stream', 'files', 'memories', 'instructions', 'model']);
    });

    it('has read nothing when the balance refuses the run', async () => {
      const { AgentRunBalanceError } = jest.requireActual('@librechat/api');
      const refuse = () => {
        throw new AgentRunBalanceError();
      };
      require('~/server/services/Agents/balance')
        .admit.mockReset()
        .mockImplementationOnce(step('balance', refuse));

      await OpenAIChatCompletionController(req, res);

      expect(steps).toEqual(['balance']);
      expect(res.status).toHaveBeenCalledWith(429);
    });

    it('runs without memories when they cannot be read', async () => {
      const fail = () => {
        throw new Error('memories unavailable');
      };
      require('~/models')
        .getFormattedMemories.mockReset()
        .mockImplementationOnce(step('memories', fail));

      await OpenAIChatCompletionController(req, res);

      expect(steps).toEqual(['balance', 'stream', 'files', 'memories', 'model']);
      expect(mockApplyContextToAgent).toHaveBeenCalledWith(
        expect.objectContaining({ sharedRunContext: '' }),
      );
      expect(res.status).not.toHaveBeenCalled();
    });

    it('reports a context that cannot be built inside the open stream', async () => {
      const fail = () => {
        throw new Error('instructions unavailable');
      };
      mockApplyContextToAgent.mockImplementationOnce(step('instructions', fail));

      await OpenAIChatCompletionController(req, res);

      expect(steps).toEqual(['balance', 'stream', 'files', 'memories', 'instructions']);
      expect(res.status).not.toHaveBeenCalled();
      expect(res.end).toHaveBeenCalled();
    });
  });

  it('admits the run against its owner and primary agent through the run host', async () => {
    const balance = require('~/server/services/Agents/balance');

    await OpenAIChatCompletionController(req, res);

    expect(balance.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        req,
        res,
        user: req.user.id,
        prompt: [],
        agent: expect.objectContaining({ id: 'agent-123' }),
      }),
    );
    expect(require('@librechat/api').createRun).toHaveBeenCalled();
  });

  it('withholds a provider error that uses the local model-policy code', async () => {
    const api = require('@librechat/api');
    req.config.filters = { messages: { pii: {} } };
    api.initializeAgent.mockRejectedValueOnce(
      Object.assign(new Error('private provider text'), { status: 403, code: 'model_not_allowed' }),
    );

    await OpenAIChatCompletionController(req, res);

    expect(api.createErrorResponse).toHaveBeenCalledWith(
      'An error occurred while processing the request. (Response id: chatcmpl-mock-nanoid-123)',
      'invalid_request_error',
      null,
    );
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'enforces native input policy through the remote bridge: stream=%s blocked=%s',
    async (stream, blocked) => {
      const { createRemotePolicyFixture } = require('~/test/helpers/remotePolicy');
      const fixture = await createRemotePolicyFixture({
        blocked,
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      });
      const api = require('@librechat/api');
      const actual = jest.requireActual('@librechat/api');
      const names = [
        'createRun',
        'recordCollectedUsage',
        'createSafeUser',
        'createChunk',
        'writeSSE',
        'sendFinalChunk',
      ];
      const originals = names.map((name) => [name, api[name].getMockImplementation()]);
      for (const name of names) api[name].mockImplementation(actual[name]);
      fixture.configure(req);
      req.body.stream = stream;
      api.validateRequest.mockReturnValueOnce({ request: req.body });
      api.initializeAgent.mockResolvedValueOnce(fixture.agent);
      require('@librechat/agents').formatAgentMessages.mockImplementationOnce(
        jest.requireActual('@librechat/agents').formatAgentMessages,
      );
      try {
        await OpenAIChatCompletionController(req, res);
        // The controller tracks accounting asynchronously; observe completed writes,
        // including any recorder invoked during execution settlement.
        await Promise.all(mockRecordCollectedUsage.mock.results.map(({ value }) => value));
        expect(fixture.factory).toHaveBeenCalledTimes(1);
        expect(fixture.provider).toHaveBeenCalledTimes(blocked ? 0 : 1);
        if (blocked) {
          // Calling the real recorder with empty usage is also a valid no-charge path.
          for (const [, { collectedUsage }] of mockRecordCollectedUsage.mock.calls) {
            expect(collectedUsage).toEqual([]);
          }
          expect(mockSpendTokens).not.toHaveBeenCalled();
          expect(mockSpendStructuredTokens).not.toHaveBeenCalled();
          expect(mockUpdateBalance).not.toHaveBeenCalled();
          expect(mockBulkInsertTransactions).not.toHaveBeenCalled();
          expect(JSON.stringify([res.json.mock.calls, res.write.mock.calls])).not.toContain(
            'RUNTIME-PRIVATE-CANARY',
          );
        } else {
          expect(fixture.errors.map((error) => error.stack)).toEqual([]);
          expect(res.status).not.toHaveBeenCalled();
          // Positive control: real provider usage must reach the real recorder and
          // debit these same storage spies, so the blocked assertions are not vacuous.
          expect(mockRecordCollectedUsage).toHaveBeenCalled();
          expect(mockBulkInsertTransactions).toHaveBeenCalledTimes(1);
          expect(mockBulkInsertTransactions).toHaveBeenCalledWith([
            expect.objectContaining({ user: 'user-123', tokenType: 'prompt', rawAmount: -100 }),
            expect.objectContaining({ user: 'user-123', tokenType: 'completion', rawAmount: -50 }),
          ]);
          expect(mockUpdateBalance).toHaveBeenCalledTimes(1);
          expect(mockUpdateBalance).toHaveBeenCalledWith({
            user: 'user-123',
            incrementValue: -150,
            balanceConfig: { enabled: true },
          });
        }
        expect(fixture.sdkModelHost.snapshot().calls).toBe(0);
      } finally {
        for (const [name, implementation] of originals)
          api[name].mockImplementation(implementation);
        await fixture.close();
      }
    },
  );

  it.each([true, false])(
    'keeps SDK- and provider-executed calls out of the mounted endpoint (stream=%s)',
    async (streaming) => {
      const api = require('@librechat/api');
      const actual = jest.requireActual('@librechat/api');
      const names = ['createChunk', 'writeSSE', 'sendFinalChunk'];
      const originals = names.map((name) => [name, api[name].getMockImplementation()]);
      for (const name of names) api[name].mockImplementation(actual[name]);
      req.body.stream = streaming;
      api.validateRequest.mockReturnValueOnce({ request: req.body });
      mockProcessStream.mockImplementationOnce(async () => {
        const { customHandlers: handlers, eagerToolExecution } = api.createRun.mock.calls.at(-1)[0];
        expect(eagerToolExecution).toBe(
          req.body.include?.includes('server_tool_results') ? false : undefined,
        );
        const call = { id: 'internal', name: 'get_time', args: '{"city":"Madrid"}' };
        await handlers.on_run_step.handle('on_run_step', {
          id: 'step-1',
          index: 0,
          stepDetails: { type: 'tool_calls', tool_calls: [{ ...call, args: '' }] },
        });
        await handlers.on_run_step_delta.handle('on_run_step_delta', {
          id: 'step-1',
          delta: { type: 'tool_calls', tool_calls: [{ index: 0, args: call.args }] },
        });
        await handlers.on_run_step_completed.handle('on_run_step_completed', {
          result: { id: 'step-1', index: 0, type: 'tool_call', tool_call: call },
        });
        await handlers.on_model_response.handle('on_model_response', {
          type: 'model_response',
          id: 'accepted-internal',
          agentId: 'agent-123',
          toolCalls: [
            { id: 'internal', name: 'get_time', args: { city: 'Madrid' } },
            { id: 'provider', name: 'web_search', args: { query: 'weather' } },
          ],
          toolCallDispositions: ['sdk', 'provider'],
          invalidToolCalls: [],
        });
        await handlers.on_message_delta.handle('on_message_delta', {
          delta: { content: [{ type: 'text', text: 'Both tools completed.' }] },
        });
      });
      try {
        await OpenAIChatCompletionController(req, res);
        if (streaming) {
          const frames = res.write.mock.calls
            .map(([frame]) => frame)
            .filter((frame) => frame !== 'data: [DONE]\n\n')
            .map((frame) => JSON.parse(frame.slice(6)));
          expect(frames.flatMap((frame) => frame.choices[0].delta.tool_calls ?? [])).toEqual([]);
          expect(
            frames.some((frame) => frame.choices[0].delta.content === 'Both tools completed.'),
          ).toBe(true);
          expect(frames.at(-1).choices[0].finish_reason).toBe('stop');
        } else {
          const choice = res.json.mock.calls[0][0].choices[0];
          expect(choice.message.content).toBe('Both tools completed.');
          expect(choice.message.tool_calls).toBeUndefined();
          expect(choice.finish_reason).toBe('stop');
        }
      } finally {
        for (const [name, implementation] of originals)
          api[name].mockImplementation(implementation);
      }
    },
  );

  it.each([true, false])(
    'includes completed server results without advertising execution requests (stream=%s)',
    async (streaming) => {
      const api = require('@librechat/api');
      const actual = jest.requireActual('@librechat/api');
      const names = ['createChunk', 'writeSSE', 'sendFinalChunk'];
      const originals = names.map((name) => [name, api[name].getMockImplementation()]);
      for (const name of names) api[name].mockImplementation(actual[name]);
      req.body.stream = streaming;
      req.body.include = ['server_tool_results'];
      let completion;
      api.validateRequest.mockReturnValueOnce({ request: req.body });
      mockProcessStream.mockImplementationOnce(async () => {
        const { customHandlers: handlers, eagerToolExecution } = api.createRun.mock.calls.at(-1)[0];
        expect(eagerToolExecution).toBe(
          req.body.include?.includes('server_tool_results') ? false : undefined,
        );
        await handlers.on_model_response.handle('on_model_response', {
          type: 'model_response',
          id: 'accepted-server',
          agentId: 'agent-123',
          toolCalls: [{ id: 'lookup-1', name: 'lookup', args: { city: 'Madrid' } }],
          toolCallDispositions: ['sdk'],
          invalidToolCalls: [],
        });
        completion = handlers.on_run_step_completed;
        await completion?.handle(
          'on_run_step_completed',
          {
            result: {
              id: 'step-1',
              type: 'tool_call',
              tool_call: {
                id: 'lookup-1',
                name: 'lookup',
                args: '{"city":"Madrid"}',
                output: 'Sunny',
              },
            },
          },
          { agentId: 'agent-123' },
        );
        await handlers.on_message_delta.handle('on_message_delta', {
          delta: { content: [{ type: 'text', text: 'It is sunny.' }] },
        });
      });
      try {
        await OpenAIChatCompletionController(req, res);
        expect(completion).toBeDefined();
        const expected = {
          call_id: 'lookup-1',
          name: 'lookup',
          arguments: '{"city":"Madrid"}',
          output: 'Sunny',
        };
        if (streaming) {
          const frames = res.write.mock.calls
            .map(([frame]) => frame)
            .filter((frame) => frame !== 'data: [DONE]\n\n')
            .map((frame) => JSON.parse(frame.slice(6)));
          expect(frames.flatMap((frame) => frame.choices[0].delta.tool_results ?? [])).toEqual([
            { index: 0, ...expected },
          ]);
          expect(frames.flatMap((frame) => frame.choices[0].delta.tool_calls ?? [])).toEqual([]);
          expect(frames.at(-1).choices[0].finish_reason).toBe('stop');
        } else {
          const choice = res.json.mock.calls[0][0].choices[0];
          expect(choice.message.tool_results).toEqual([expected]);
          expect(choice.message.tool_calls).toBeUndefined();
          expect(choice.finish_reason).toBe('stop');
        }
      } finally {
        for (const [name, implementation] of originals)
          api[name].mockImplementation(implementation);
      }
    },
  );

  it.each([true, false])(
    'publishes accepted client calls after text and a model claim (stream=%s)',
    async (streaming) => {
      const api = require('@librechat/api');
      const actual = jest.requireActual('@librechat/api');
      const names = ['createChunk', 'writeSSE', 'sendFinalChunk'];
      const originals = names.map((name) => [name, api[name].getMockImplementation()]);
      for (const name of names) api[name].mockImplementation(actual[name]);
      req.body.stream = streaming;
      api.validateRequest.mockReturnValueOnce({ request: req.body });
      mockProcessStream.mockImplementationOnce(async () => {
        const { customHandlers: handlers, eagerToolExecution } = api.createRun.mock.calls.at(-1)[0];
        expect(eagerToolExecution).toBe(
          req.body.include?.includes('server_tool_results') ? false : undefined,
        );
        await handlers.on_model_response.handle('on_model_response', {
          type: 'model_response',
          id: 'discarded',
          agentId: 'agent-123',
          messageId: 'claimed-message',
          toolCalls: [{ id: 'stale', name: 'stale_tool', args: { secret: 'DO_NOT_SEND' } }],
          toolCallDispositions: ['client'],
          invalidToolCalls: [],
        });
        await handlers.on_model_tools_claimed.handle('on_model_tools_claimed', {
          type: 'model_tools_claimed',
          agentId: 'agent-123',
          messageId: 'claimed-message',
        });
        await handlers.on_message_delta.handle('on_message_delta', {
          delta: { content: [{ type: 'text', text: 'Checking the weather.' }] },
        });
        await handlers.on_model_response.handle('on_model_response', {
          type: 'model_response',
          id: 'accepted-client',
          agentId: 'agent-123',
          toolCalls: [
            { id: 'a', name: 'get_time', args: { city: 'Madrid' } },
            { id: 'a', name: 'get_time', args: { city: 'Paris' } },
          ],
          toolCallDispositions: ['client', 'client'],
          invalidToolCalls: [],
        });
      });
      try {
        await OpenAIChatCompletionController(req, res);
        if (streaming) {
          const frames = res.write.mock.calls
            .map(([frame]) => frame)
            .filter((frame) => frame !== 'data: [DONE]\n\n')
            .map((frame) => JSON.parse(frame.slice(6)));
          expect(
            frames.some((frame) => frame.choices[0].delta.content === 'Checking the weather.'),
          ).toBe(true);
          const calls = frames.flatMap((frame) => frame.choices[0].delta.tool_calls ?? []);
          expect(calls).toEqual([
            { index: 0, id: 'a', type: 'function', function: { name: 'get_time', arguments: '' } },
            { index: 0, function: { arguments: '{"city":"Madrid"}' } },
            {
              index: 1,
              id: 'call_0',
              type: 'function',
              function: { name: 'get_time', arguments: '' },
            },
            { index: 1, function: { arguments: '{"city":"Paris"}' } },
          ]);
          expect(frames.at(-1).choices[0].finish_reason).toBe('tool_calls');
        } else {
          const choice = res.json.mock.calls[0][0].choices[0];
          expect(choice.message.content).toBe('Checking the weather.');
          expect(choice.message.tool_calls).toEqual([
            {
              id: 'a',
              type: 'function',
              function: { name: 'get_time', arguments: '{"city":"Madrid"}' },
            },
            {
              id: 'call_0',
              type: 'function',
              function: { name: 'get_time', arguments: '{"city":"Paris"}' },
            },
          ]);
          expect(choice.finish_reason).toBe('tool_calls');
        }
        expect(JSON.stringify(res.write.mock.calls)).not.toContain('DO_NOT_SEND');
        expect(JSON.stringify(res.json.mock.calls)).not.toContain('DO_NOT_SEND');
      } finally {
        for (const [name, implementation] of originals)
          api[name].mockImplementation(implementation);
      }
    },
  );

  it('discards client delegation on failure and ignores late accepted responses', async () => {
    const api = require('@librechat/api');
    api.validateRequest.mockReturnValueOnce({ request: req.body });
    mockProcessStream.mockImplementationOnce(async () => {
      const { customHandlers: handlers } = api.createRun.mock.calls.at(-1)[0];
      await handlers.on_model_response.handle('on_model_response', {
        type: 'model_response',
        id: 'before-failure',
        agentId: 'agent-123',
        toolCalls: [{ id: 'a', name: 'get_time', args: { secret: 'DO_NOT_SEND' } }],
        toolCallDispositions: ['client'],
        invalidToolCalls: [],
      });
      throw new Error('provider failed');
    });
    await OpenAIChatCompletionController(req, res);
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('DO_NOT_SEND');
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ object: 'chat.completion' }),
    );
    const { customHandlers: handlers } = api.createRun.mock.calls.at(-1)[0];
    await handlers.on_model_response.handle('on_model_response', {
      type: 'model_response',
      id: 'too-late',
      agentId: 'agent-123',
      toolCalls: [{ id: 'late', name: 'get_time', args: { city: 'Late' } }],
      toolCallDispositions: ['client'],
      invalidToolCalls: [],
    });
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('Late');
  });

  it('fails closed on an invalid accepted client call without returning its arguments', async () => {
    const api = require('@librechat/api');
    api.validateRequest.mockReturnValueOnce({ request: req.body });
    mockProcessStream.mockImplementationOnce(async () => {
      const { customHandlers: handlers } = api.createRun.mock.calls.at(-1)[0];
      await handlers.on_model_response.handle('on_model_response', {
        type: 'model_response',
        id: 'invalid-client',
        agentId: 'agent-123',
        toolCalls: [{ id: 'a', name: '', args: { secret: 'PRIVATE_ARGUMENTS' } }],
        toolCallDispositions: ['client'],
        invalidToolCalls: [],
      });
    });
    await OpenAIChatCompletionController(req, res);
    expect(mockExecution.settle).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Accepted tool call is missing its name' }),
    );
    expect(res.json).not.toHaveBeenCalledWith(
      expect.objectContaining({ object: 'chat.completion' }),
    );
    expect(JSON.stringify(res.json.mock.calls)).not.toContain('PRIVATE_ARGUMENTS');
  });

  it('enrolls, starts, and settles the remote execution lifecycle', async () => {
    await OpenAIChatCompletionController(req, res);

    expect(mockEnrollAgentExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: 'chatcmpl-mock-nanoid-123',
        userId: 'user-123',
        agentId: 'agent-123',
        protocol: 'chat.completions',
      }),
    );
    expect(mockExecution.beginProviderExecution).toHaveBeenCalledTimes(1);
    expect(mockExecution.beginProviderExecution.mock.invocationCallOrder[0]).toBeLessThan(
      require('@librechat/api').initializeAgent.mock.invocationCallOrder[0],
    );
    expect(mockExecution.beginProviderExecution.mock.invocationCallOrder[0]).toBeLessThan(
      mockProcessStream.mock.invocationCallOrder[0],
    );
    expect(mockExecution.settle).toHaveBeenCalledWith(undefined);
    expect(res.once).toHaveBeenCalledWith('close', expect.any(Function));
    expect(res.off).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('hands generated images to the code queue of the agent that produced them', async () => {
    const { createToolEndCallback } = require('~/server/controllers/agents/callbacks');

    await OpenAIChatCompletionController(req, res);

    expect(createToolEndCallback).toHaveBeenCalledWith(
      expect.objectContaining({ queueGeneratedFile: expect.any(Function) }),
    );
  });

  it('covers artifact writes when provider execution fails', async () => {
    const providerError = new Error('provider aborted');
    const artifactWrite = Promise.resolve(null);
    const { createToolEndCallback } = require('~/server/controllers/agents/callbacks');
    createToolEndCallback.mockImplementationOnce(({ artifactPromises }) => {
      artifactPromises.push(artifactWrite);
      return jest.fn();
    });
    mockProcessStream.mockRejectedValueOnce(providerError);

    await OpenAIChatCompletionController(req, res);

    expect(mockExecution.track).toHaveBeenCalledWith(expect.any(Promise));
    expect(mockExecution.track.mock.invocationCallOrder[0]).toBeLessThan(
      mockExecution.settle.mock.invocationCallOrder[0],
    );
    expect(mockExecution.settle).toHaveBeenCalledWith(providerError);
  });

  it('does not initialize a provider after disconnecting during enrollment', async () => {
    let finishEnrollment;
    mockEnrollAgentExecution.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishEnrollment = resolve;
        }),
    );

    const request = OpenAIChatCompletionController(req, res);
    await Promise.resolve();
    res.once.mock.calls[0][1]();
    finishEnrollment(mockExecution);
    await request;

    expect(mockExecution.abort).toHaveBeenCalledTimes(1);
    expect(mockExecution.beginProviderExecution).toHaveBeenCalledTimes(1);
    expect(require('@librechat/api').initializeAgent).not.toHaveBeenCalled();
    expect(mockExecution.settle).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'RUN_REPLACED' }),
    );
  });

  it('does not treat a consumed request stream as a response disconnect', async () => {
    req.destroyed = true;

    await OpenAIChatCompletionController(req, res);

    expect(mockExecution.abort).not.toHaveBeenCalled();
    expect(mockExecution.beginProviderExecution).toHaveBeenCalledTimes(1);
  });

  it('includes persistent-memory guidance in an inline agent with no saved memories', async () => {
    const api = require('@librechat/api');
    const { memoryInstructions, buildInlineMemoryContext } = jest.requireActual('@librechat/api');
    const agent = {
      id: 'agent-123',
      model: 'gpt-4',
      model_parameters: {},
      toolRegistry: {},
      edges: [],
      memoryToolsRegistered: true,
    };
    api.initializeAgent.mockResolvedValueOnce(agent);
    mockBuildInlineMemoryContext.mockImplementationOnce(buildInlineMemoryContext);

    await OpenAIChatCompletionController(req, res);

    expect(mockApplyContextToAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agent,
        sharedRunContext: expect.stringContaining(memoryInstructions),
      }),
    );
    expect(require('~/models').getFormattedMemories).toHaveBeenCalledWith({
      userId: 'user-123',
      agentId: undefined,
    });
  });

  /** A run keeps its key's record, MCP connections, grants and more per request object. */
  it.each([false, true])(
    'gives every helper the request object the route received (stream=%s)',
    async (stream) => {
      const api = require('@librechat/api');
      const modules = {
        ...api,
        ...require('~/server/services/ToolService'),
        ...require('~/server/controllers/agents/callbacks'),
        ...require('~/server/services/Agents/balance'),
        prepareGrant: mockPrepareKeyGrant,
        ...require('~/server/services/MCP'),
        buildScopedContext: mockBuildAgentScopedContext,
        buildMemory: mockBuildInlineMemoryContext,
        isGranted: mockIsGranted,
      };
      req.body.stream = stream;
      api.validateRequest.mockImplementationOnce(
        jest.requireActual('@librechat/api').validateRequest,
      );
      api.initializeAgent.mockImplementationOnce(async (params) => {
        await params.loadTools({ tools: [], model: 'gpt-4', agentId: 'agent-123' });
        return {
          id: 'agent-123',
          model: 'gpt-4',
          model_parameters: {},
          toolRegistry: {},
          edges: [{ from: 'agent-123', to: 'agent-child' }],
        };
      });

      await OpenAIChatCompletionController(req, res);

      const isRequest = (value) =>
        value != null && typeof value === 'object' && 'config' in value && 'body' in value;
      const given = new Set();
      for (const [name, helper] of Object.entries(modules)) {
        for (const args of helper?.mock?.calls ?? []) {
          for (const arg of args) {
            const received = isRequest(arg) ? arg : arg?.req;
            if (received == null) continue;
            expect(received).toBe(req);
            given.add(name);
          }
        }
      }
      expect([...given]).toEqual(
        expect.arrayContaining([
          'admit',
          'prepareGrant',
          'isGranted',
          'loadAgentTools',
          'buildScopedContext',
          'discoverConnectedAgents',
          'resolveConfigServers',
          'createToolEndCallback',
        ]),
      );
    },
  );

  it('refuses a run of a disabled marketplace copy', async () => {
    const api = require('@librechat/api');
    const copy = { id: 'agent-123', marketplace: { disabled: true } };
    require('~/models').getAgent.mockResolvedValueOnce(copy);

    await OpenAIChatCompletionController(req, res);

    expect(api.createErrorResponse).toHaveBeenCalledWith(
      'Agent not found: agent-123',
      'invalid_request_error',
      'model_not_found',
    );
    expect(res.status).toHaveBeenCalledWith(404);
    expect(api.initializeAgent).not.toHaveBeenCalled();
    expect(api.createRun).not.toHaveBeenCalled();
  });

  it('hides a disabled marketplace copy from handoffs and subagents', async () => {
    const api = require('@librechat/api');
    const db = require('~/models');
    const copy = { id: 'agent-child', version: 2, marketplace: { disabled: true } };
    db.getAgentWithVersionCount.mockResolvedValueOnce(copy);
    api.initializeAgent.mockResolvedValueOnce({
      id: 'agent-123',
      model_parameters: {},
      toolRegistry: {},
      edges: [{ from: 'agent-123', to: copy.id }],
      subagents: { enabled: true, allowSelf: false, agent_ids: [copy.id] },
    });
    const discovered = {};
    api.discoverConnectedAgents.mockImplementationOnce(async (_params, deps) => {
      db.getAgent.mockResolvedValueOnce(copy);
      discovered.handoff = await deps.getAgent({ id: copy.id });
      return { agentConfigs: new Map(), edges: [], userMCPAuthMap: undefined };
    });
    api.resolveSubagentGraphs.mockImplementationOnce(async (_params, deps) => {
      discovered.subagent = await deps.getVersionedAgent({ id: copy.id });
    });
    req.config.endpoints.agents.capabilities = ['subagents'];

    await OpenAIChatCompletionController(req, res);

    expect(discovered).toEqual({ handoff: null, subagent: null });
  });

  it('hides a disabled marketplace copy from versioned subagent discovery', async () => {
    const api = require('@librechat/api');
    const child = { id: 'agent-child', version: 2, marketplace: { disabled: true } };
    require('~/models').getAgentWithVersionCount.mockResolvedValueOnce(child);
    api.initializeAgent.mockResolvedValueOnce({
      id: 'agent-123',
      model_parameters: {},
      toolRegistry: {},
      edges: [],
      subagents: { enabled: true, allowSelf: false, agent_ids: [child.id] },
    });
    let discovered;
    api.resolveSubagentGraphs.mockImplementationOnce(async (_params, deps) => {
      discovered = await deps.getVersionedAgent({ id: child.id });
    });
    req.config.endpoints.agents.capabilities = ['subagents'];

    await OpenAIChatCompletionController(req, res);

    expect(discovered).toBeNull();
  });

  it.each(['graph', 'explicit'])('loads %s subagents', async (kind) => {
    const {
      initializeAgent,
      resolveSubagentGraphs,
      createSubagentUsageSink,
    } = require('@librechat/api');
    const primaryConfig = {
      id: 'agent-123',
      model: 'gpt-4',
      endpointTokenConfig: { 'gpt-4': { prompt: 1 } },
      model_parameters: {},
      toolRegistry: {},
      edges: [],
      subagents: {
        enabled: true,
        ...(kind === 'graph'
          ? { graphs: [{ type: 'team', agent_ids: ['agent-123'], edges: [] }] }
          : { allowSelf: false, agent_ids: ['agent-graph-member'] }),
      },
    };
    initializeAgent.mockResolvedValueOnce(primaryConfig);
    const memberTokenConfig = { 'custom-model': { prompt: 7 } };
    const memberConfig = {
      id: 'agent-graph-member',
      endpointTokenConfig: memberTokenConfig,
      agentContextAttachments: [{ file_id: 'member-file' }],
    };
    resolveSubagentGraphs.mockImplementationOnce(async ({ rootConfigs }, deps) => {
      if (kind === 'graph') {
        rootConfigs[0].subagentGraphConfigs = [
          { definition: { type: 'team' }, memberConfigs: [memberConfig] },
        ];
        deps.onAgentInitialized(memberConfig.id, memberConfig, memberConfig);
      } else {
        rootConfigs[0].lazySubagentConfigs = [
          {
            id: memberConfig.id,
            resolve: async () => {
              await deps.prepareSelectedAgent(memberConfig);
              deps.onAgentInitialized(memberConfig.id, memberConfig, memberConfig);
              return memberConfig;
            },
          },
        ];
        require('@librechat/api').createRun.mockResolvedValueOnce({
          processStream: async () => {
            expect(mockApplyContextToAgent).not.toHaveBeenCalledWith(
              expect.objectContaining({ agentId: memberConfig.id }),
            );
            await rootConfigs[0].lazySubagentConfigs[0].resolve();
          },
        });
      }
    });
    req.config.endpoints.agents.capabilities = ['subagents'];

    await OpenAIChatCompletionController(req, res);

    expect(resolveSubagentGraphs).toHaveBeenCalledWith(
      expect.objectContaining({
        primaryConfig,
        rootConfigs: [primaryConfig],
        signal: mockExecution.signal,
        resourceType: ResourceType.REMOTE_AGENT,
        memoryAvailable: true,
      }),
      expect.objectContaining({
        getAgent: expect.any(Function),
        getAppConfig: expect.any(Function),
        codeRouting: expect.objectContaining({
          describe: expect.any(Function),
          place: expect.any(Function),
          settleExecution: expect.any(Function),
          getToolContext: expect.any(Function),
        }),
      }),
    );
    const usageParams = mockRecordCollectedUsage.mock.calls[0][1];
    expect(usageParams.endpointTokenConfig).toBe(primaryConfig.endpointTokenConfig);
    expect(usageParams.resolveEndpointTokenConfig({ agentId: 'agent-graph-member' })).toBe(
      memberTokenConfig,
    );
    expect(mockResolveMemoryAvailability).toHaveBeenCalledWith(
      expect.objectContaining({ enabledCapabilities: expect.any(Set), user: req.user }),
    );
    expect(mockBuildAgentContextAttachmentsByAgentId).toHaveBeenCalledWith(
      kind === 'graph' ? [primaryConfig, memberConfig] : [memberConfig],
    );
    expect(mockBuildAgentScopedContext).toHaveBeenCalledWith(
      expect.objectContaining({
        agentIds: kind === 'graph' ? [primaryConfig.id, memberConfig.id] : [memberConfig.id],
      }),
    );
    expect(mockApplyContextToAgent).toHaveBeenCalledWith(
      expect.objectContaining({ agent: memberConfig, agentId: 'agent-graph-member' }),
    );
    expect(mockBuildInlineMemoryContext).toHaveBeenCalledWith(
      expect.objectContaining({ agent: memberConfig, memoryAvailable: true }),
    );
    const { createRun } = require('@librechat/api');
    expect(createRun).toHaveBeenCalledWith(
      expect.objectContaining({
        initialSessions: mockInitialSessions,
        user: expect.objectContaining({ id: 'user-123' }),
        traceContext: { endpoint: 'agents' },
      }),
    );
    expect(createSubagentUsageSink).toHaveBeenCalledWith(expect.any(Array));
  });

  it('runs a temporary conversation as temporary for Langfuse', async () => {
    const { createRun } = require('@librechat/api');
    req.resolvedConversation = { isTemporary: true };

    await OpenAIChatCompletionController(req, res);

    expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ isTemporary: true }));
  });

  /** As a run's tool load does when the warehouse server needs its owner to sign in again. */
  const withoutWarehouse = () => {
    const { initializeAgent } = require('@librechat/api');
    const actual = jest.requireActual('@librechat/api');
    const original = initializeAgent.getMockImplementation();
    initializeAgent.mockImplementationOnce(async (params) => {
      // The run's own request: its tool loads share one MCP context.
      const context = actual.getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
      actual.noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
      actual.endMCPLoad(context, 'agent-123', [{ server: 'warehouse', listed: false }]);
      return original(params);
    });
  };
  const outcome = { server: 'warehouse', agentId: 'agent-123', status: 'mcp_reauth_required' };

  it('refuses a strict run whose MCP server is not ready before its first byte, naming the server', async () => {
    const api = require('@librechat/api');
    api.validateRequest.mockReturnValueOnce({
      request: { model: 'agent-123', messages: [], stream: true },
    });
    req.config.endpoints.agents.remoteApi = { mcpStrict: true };
    api.createErrorResponse.mockImplementationOnce(
      jest.requireActual('@librechat/api').createErrorResponse,
    );
    withoutWarehouse();

    await OpenAIChatCompletionController(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: {
        message: jest.requireActual('@librechat/api').MCP_NOT_READY_MESSAGE,
        type: 'invalid_request_error',
        param: null,
        code: 'mcp_reauth_required',
      },
      mcp: [outcome],
    });
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(api.createRun).not.toHaveBeenCalled();
  });

  it('names an MCP server that a subagent loaded during the run went without', async () => {
    const api = require('@librechat/api');
    const actual = jest.requireActual('@librechat/api');
    const child = { id: 'agent-child' };
    api.initializeAgent.mockResolvedValueOnce({
      id: 'agent-123',
      model_parameters: {},
      toolRegistry: {},
      edges: [],
      agentContextAttachments: [],
      subagents: { enabled: true, allowSelf: false, agent_ids: [child.id] },
    });
    api.resolveSubagentGraphs.mockImplementationOnce(async (_params, deps) => {
      api.createRun.mockResolvedValueOnce({
        processStream: async () => {
          const context = actual.getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
          actual.noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
          actual.endMCPLoad(context, child.id, [{ server: 'warehouse', listed: false }]);
          await deps.prepareSelectedAgent(child);
        },
      });
    });
    req.config.endpoints.agents.capabilities = ['subagents'];

    await OpenAIChatCompletionController(req, res);

    expect(res.json.mock.calls.at(-1)[0]).toMatchObject({
      mcp: [{ ...outcome, agentId: child.id, skipped: true }],
    });
  });

  it.each([false, true])(
    'runs without an MCP server that is not ready, and names it (stream=%s)',
    async (stream) => {
      const api = require('@librechat/api');
      api.validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages: [], stream },
      });
      withoutWarehouse();

      await OpenAIChatCompletionController(req, res);

      const mcp = [{ ...outcome, skipped: true }];
      if (stream) {
        expect(api.createFirstChunk).toHaveBeenCalledWith(expect.objectContaining({ mcp }));
      } else {
        expect(res.json.mock.calls.at(-1)[0]).toMatchObject({ mcp });
      }
      expect(api.createErrorResponse).not.toHaveBeenCalled();
    },
  );

  it('uses collected usage for the non-streaming response', async () => {
    await OpenAIChatCompletionController(req, res);

    const collectedUsage = mockRecordCollectedUsage.mock.calls.at(-1)[1].collectedUsage;
    expect(mockBuildCompletionUsage).toHaveBeenCalledWith(collectedUsage);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ usage: mockCompletionUsage }));
  });

  it('uses collected usage in the final streaming chunk', async () => {
    const { validateRequest, sendFinalChunk } = require('@librechat/api');
    validateRequest.mockReturnValueOnce({
      request: { model: 'agent-123', messages: [], stream: true },
    });

    await OpenAIChatCompletionController(req, res);

    expect(sendFinalChunk).toHaveBeenCalledWith(
      expect.anything(),
      'stop',
      mockCompletionUsage,
      true,
    );
  });

  it('validates handoff agents through a loader that reads only their own provider models', async () => {
    const api = require('@librechat/api');
    const { getEndpointModelsConfig } = require('~/server/controllers/ModelController');
    api.initializeAgent.mockResolvedValueOnce({
      id: 'agent-123',
      model: 'gpt-4',
      model_parameters: {},
      toolRegistry: {},
      edges: [{ source: 'agent-123', target: 'agent-handoff' }],
    });

    await OpenAIChatCompletionController(req, res);

    const [params] = api.discoverConnectedAgents.mock.calls.at(-1);
    expect(params).not.toHaveProperty('modelsConfig');
    expect(getEndpointModelsConfig).not.toHaveBeenCalled();
    await params.getEndpointModels('anthropic');
    expect(getEndpointModelsConfig).toHaveBeenCalledTimes(1);
    expect(getEndpointModelsConfig).toHaveBeenCalledWith(req, 'anthropic');
  });

  describe('content filtering', () => {
    it.each([
      ['assistantText', ErrorTypes.ASSISTANT_OUTPUT_UNSUPPORTED],
      ['toolText', ErrorTypes.TOOL_OUTPUT_UNSUPPORTED],
    ])(
      'refuses required %s protection before agent or tool initialization',
      async (policy, code) => {
        const api = require('@librechat/api');
        const db = require('~/models');
        req.config.config = { outputProtection: { version: 1, [policy]: { timeoutMs: 5_000 } } };

        await OpenAIChatCompletionController(req, res);

        expect(db.getAgent).not.toHaveBeenCalled();
        expect(api.initializeAgent).not.toHaveBeenCalled();
        expect(api.createRun).not.toHaveBeenCalled();
        expect(mockProcessStream).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: expect.objectContaining({ type: 'invalid_request_error', code }),
        });
      },
    );

    it('blocks opaque inline media before text inspection or agent loading', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      const messages = [
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,do-not-echo' },
            },
          ],
        },
      ];
      api.validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages, stream: false },
      });
      api.getBlockedOpaqueFileField.mockReturnValueOnce('content');

      await OpenAIChatCompletionController(req, res);

      expect(api.getBlockedOpaqueFileField).toHaveBeenCalledWith(req.config.filters, messages);
      expect(api.extractMessageContent).not.toHaveBeenCalled();
      expect(db.getAgent).not.toHaveBeenCalled();
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Submitted file content could not be inspected before processing.',
        'invalid_request_error',
        'content_filter_uninspectable',
      );
      expect(JSON.stringify(api.createErrorResponse.mock.calls)).not.toContain('do-not-echo');
    });

    it('returns a raw-free error when nested message inspection exhausts its budget', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      req.config.filters = { messages: { pii: { starterPatterns: [] } } };
      api.extractMessageContent.mockImplementationOnce(() => {
        throw {
          code: 'content_filter_uninspectable',
          statusCode: 400,
          body: {
            error: 'content_filter_uninspectable',
            message: 'Submitted content could not be completely inspected before processing.',
            source: 'message',
            field: 'content_part',
          },
        };
      });

      await OpenAIChatCompletionController(req, res);

      expect(db.getAgent).not.toHaveBeenCalled();
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Submitted content could not be completely inspected before processing.',
        'invalid_request_error',
        'content_filter_uninspectable',
      );
    });

    it('preserves field granularity when the exhausted nested field is not selected', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      req.config.filters = {
        messages: { pii: { fields: ['text'], starterPatterns: [] } },
      };
      api.extractMessageContent.mockImplementationOnce(() => {
        throw {
          code: 'content_filter_uninspectable',
          statusCode: 400,
          body: {
            error: 'content_filter_uninspectable',
            message: 'Submitted content could not be completely inspected before processing.',
            source: 'message',
            field: 'content_part',
          },
        };
      });
      api.isContentTraversalProtected.mockReturnValueOnce(false);

      await OpenAIChatCompletionController(req, res);

      expect(db.getAgent).toHaveBeenCalled();
      expect(api.createErrorResponse).not.toHaveBeenCalledWith(
        expect.anything(),
        'invalid_request_error',
        'content_filter_uninspectable',
      );
    });

    it('continues when exhausted model parameters are outside the active policy', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      api.extractModelParameterContent.mockImplementationOnce(() => {
        throw {
          code: 'content_filter_uninspectable',
          statusCode: 400,
          body: {
            error: 'content_filter_uninspectable',
            message: 'Submitted content could not be completely inspected before processing.',
            source: 'model_parameter',
            field: 'request_fields',
          },
        };
      });
      api.isContentTraversalProtected.mockReturnValueOnce(false);

      await OpenAIChatCompletionController(req, res);

      expect(db.getAgent).toHaveBeenCalled();
      expect(api.createErrorResponse).not.toHaveBeenCalledWith(
        expect.anything(),
        'invalid_request_error',
        'content_filter_uninspectable',
      );
    });

    it('blocks submitted messages and model parameters before loading the agent', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          stop: ['submitted stop sequence'],
        },
      });
      api.inspectContent.mockReturnValueOnce({
        detectorId: 'pii-pattern',
        ruleId: 'sk_prefix',
        label: 'sk- prefix token',
        source: 'model_parameter',
        field: 'stop',
      });

      await OpenAIChatCompletionController(req, res);

      expect(api.extractMessageContent).toHaveBeenCalled();
      expect(api.extractModelParameterContent).toHaveBeenCalledWith(
        expect.objectContaining({ stop: ['submitted stop sequence'] }),
      );
      expect(db.getAgent).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Submitted content was blocked.',
        'invalid_request_error',
        'content_filter_block',
      );
    });

    it('blocks manually selected skill names before resolving the skill', async () => {
      const api = require('@librechat/api');
      const db = require('~/models');
      req.body.manualSkills = ['PRIVATE-SKILL'];
      api.extractManualSkills.mockReturnValueOnce(['PRIVATE-SKILL']);
      api.inspectContent.mockReturnValueOnce({
        detectorId: 'pii-pattern',
        ruleId: 'private',
        label: 'private value',
        source: 'skill',
        field: 'name',
      });

      await OpenAIChatCompletionController(req, res);

      expect(api.extractSkillContent).toHaveBeenCalledWith({ name: 'PRIVATE-SKILL' });
      expect(db.getAgent).not.toHaveBeenCalled();
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Submitted content was blocked.',
        'invalid_request_error',
        'content_filter_block',
      );
    });

    it('rejects filtered model-bound context before starting a streaming response', async () => {
      const api = require('@librechat/api');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: true,
        },
      });
      api.assertModelBoundContent.mockImplementationOnce(() => {
        throw Object.assign(new Error('Submitted content contains a private value.'), {
          code: 'content_filter_block',
          statusCode: 400,
          body: {
            error: 'content_filter_block',
            message: 'Submitted content contains a private value. Remove it and try again.',
            source: 'agent_instruction',
            field: 'instructions',
          },
        });
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'Submitted content contains a private value. Remove it and try again.',
        'invalid_request_error',
        'content_filter_block',
      );
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
      expect(api.writeSSE).not.toHaveBeenCalled();
      expect(api.createRun).not.toHaveBeenCalled();
    });

    it('preflights file-derived content from every reachable agent under a files-only policy', async () => {
      const api = require('@librechat/api');
      const primaryRequestFile = { filename: 'primary-request.txt', content: 'primary request' };
      const primaryContextFile = { filename: 'primary-context.txt', content: 'primary context' };
      const handoffRequestFile = { filename: 'handoff-request.txt', content: 'handoff request' };
      const handoffContextFile = {
        filename: 'handoff-context.txt',
        content: 'sk-handoff-context',
      };
      const nestedRequestFile = { filename: 'nested-request.txt', content: 'nested request' };
      const nestedPureSubagent = {
        id: 'agent-nested-pure',
        model: 'gpt-4',
        model_parameters: {},
        requestAttachments: [nestedRequestFile],
        dynamicToolContextMap: { nested_lookup: 'nested dynamic context' },
      };
      const pureSubagent = {
        id: 'agent-pure',
        model: 'gpt-4',
        model_parameters: {},
        subagentAgentConfigs: [nestedPureSubagent],
      };
      const blockedError = Object.assign(new Error('Submitted file content was blocked.'), {
        code: 'content_filter_block',
        statusCode: 400,
        body: {
          error: 'content_filter_block',
          message: 'Submitted file content was blocked.',
          source: 'file',
          field: 'content',
        },
      });
      req.config.filters = {
        files: { pii: { fields: ['content'], starterPatterns: ['sk-'] } },
      };
      api.validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages: [], stream: true },
      });
      api.initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: {},
        edges: [{ source: 'agent-123', target: 'agent-handoff' }],
        requestAttachments: [primaryRequestFile],
        agentContextAttachments: [primaryContextFile],
        dynamicToolContextMap: { execute_code: 'primary dynamic context' },
        subagentAgentConfigs: [pureSubagent],
      });
      api.discoverConnectedAgents.mockResolvedValueOnce({
        agentConfigs: new Map([
          [
            'agent-handoff',
            {
              id: 'agent-handoff',
              model: 'gpt-4',
              model_parameters: {},
              requestAttachments: [handoffRequestFile],
              agentContextAttachments: [handoffContextFile],
              dynamicToolContextMap: { file_search: 'handoff dynamic context' },
            },
          ],
        ]),
        edges: [],
        skippedAgentIds: new Set(),
        userMCPAuthMap: undefined,
      });
      api.assertModelBoundContent.mockImplementationOnce(({ filters, agents, files }) => {
        expect(filters).toEqual(req.config.filters);
        expect(agents.map(({ id }) => id)).toEqual([
          'agent-123',
          'agent-handoff',
          'agent-pure',
          'agent-nested-pure',
        ]);
        expect(files).toEqual([
          primaryRequestFile,
          primaryContextFile,
          { content: 'primary dynamic context' },
          handoffRequestFile,
          handoffContextFile,
          { content: 'handoff dynamic context' },
          nestedRequestFile,
          { content: 'nested dynamic context' },
        ]);
        throw blockedError;
      });

      await OpenAIChatCompletionController(req, res);

      expect(api.createRun).not.toHaveBeenCalled();
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        blockedError.body.message,
        'invalid_request_error',
        'content_filter_block',
      );
    });

    it('preflights the exact synthesized dynamic tool context as file content', async () => {
      const api = require('@librechat/api');
      const blockedError = Object.assign(new Error('Submitted file content was blocked.'), {
        code: 'content_filter_block',
        statusCode: 400,
        body: {
          error: 'content_filter_block',
          message: 'Submitted file content was blocked.',
          source: 'file',
          field: 'content',
        },
      });
      req.config.filters = {
        files: { pii: { fields: ['content'], starterPatterns: ['sk-'] } },
      };
      api.validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages: [], stream: true },
      });
      api.initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: {},
        edges: [],
        dynamicToolContextMap: {
          agent_temporal_instructions: 'Instruction text with a file-policy-only match',
          execute_code: '  safe context',
          ignored_empty: '',
          file_search: 'sk-dynamic-file-context  ',
          ignored_non_string: 42,
        },
      });
      api.assertModelBoundContent.mockImplementationOnce(({ filters, files }) => {
        expect(filters).toEqual(req.config.filters);
        expect(files).toEqual([{ content: 'safe context\nsk-dynamic-file-context' }]);
        throw blockedError;
      });

      await OpenAIChatCompletionController(req, res);

      expect(api.createRun).not.toHaveBeenCalled();
      expect(res.setHeader).not.toHaveBeenCalled();
      expect(res.flushHeaders).not.toHaveBeenCalled();
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        blockedError.body.message,
        'invalid_request_error',
        'content_filter_block',
      );
    });
  });

  describe('safe error logging', () => {
    /** What a stream held once its run had failed: the first chunk is written before. */
    const writtenAfterStart = (api) => api.writeSSE.mock.calls.slice(1).map(([, data]) => data);
    const errorFrame = ({
      message = 'An error occurred while processing the request. (Response id: chatcmpl-mock-nanoid-123)',
      type = 'server_error',
      code = null,
    } = {}) => JSON.stringify({ error: { message, type, param: null, code } });

    it('does not classify a client disconnect as an upstream model error', async () => {
      const api = require('@librechat/api');
      const { logger } = require('@librechat/data-schemas');
      const abortError = Object.assign(new Error('request aborted'), { name: 'AbortError' });
      mockProcessStream.mockImplementationOnce(async () => {
        const modelCallback = api.createRun.mock.calls
          .at(-1)[0]
          .modelCallbacks.find(({ name }) => name === 'librechat-upstream-model-error-tracker');
        modelCallback.handleLLMError(abortError);
        res.once.mock.calls.find(([event]) => event === 'close')[1]();
        throw abortError;
      });

      await OpenAIChatCompletionController(req, res);

      expect(mockExecution.signal.aborted).toBe(true);
      expect(logger.error).not.toHaveBeenCalledWith(
        '[OpenAI API] Upstream model error',
        expect.anything(),
      );
    });

    it('logs bounded metadata and returns a raw-free provider error', async () => {
      const api = require('@librechat/api');
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'PRIVATE-OPENAI-PROVIDER-PAYLOAD';
      const providerError = Object.assign(new Error(`Provider echoed ${rawValue}`), {
        code: 'ERR_REMOTE',
        response: {
          status: 502,
          headers: { authorization: rawValue },
          data: { prompt: rawValue },
        },
      });
      req.config.filters = { messages: { pii: {} } };
      mockProcessStream.mockImplementationOnce(async () => {
        const modelCallback = api.createRun.mock.calls
          .at(-1)[0]
          .modelCallbacks.find(({ name }) => name === 'librechat-upstream-model-error-tracker');
        modelCallback.handleLLMError(providerError);
        throw new Error('graph failed', { cause: providerError });
      });

      await OpenAIChatCompletionController(req, res);

      const errorLog = logger.error.mock.calls.find(
        ([message]) => message === '[OpenAI API] Upstream model error',
      );
      expect(errorLog).toEqual([
        '[OpenAI API] Upstream model error',
        {
          type: 'Error',
          status: 502,
          errorCode: 'UPSTREAM_MODEL_ERROR',
          errorOrigin: 'model_provider',
          errorType: '502',
          traceId: 'a64360db27015f7d7eadebf78a806ac1',
          responseId: 'chatcmpl-mock-nanoid-123',
          providerCode: 'ERR_REMOTE',
        },
      ]);
      expect(JSON.stringify(errorLog)).not.toContain(rawValue);
      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'An error occurred while processing the request. (Response id: chatcmpl-mock-nanoid-123)',
        'server_error',
        null,
      );
      expect(JSON.stringify(api.createErrorResponse.mock.calls)).not.toContain(rawValue);
      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('streams a raw-free provider error after headers are sent', async () => {
      const api = require('@librechat/api');
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'PRIVATE-OPENAI-STREAM-PAYLOAD';
      const providerError = new Error(`Provider echoed ${rawValue}`);
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: true,
        },
      });
      api.createErrorResponse.mockImplementationOnce(
        jest.requireActual('@librechat/api').createErrorResponse,
      );
      req.config.filters = { messages: { pii: {} } };
      res.flushHeaders.mockImplementationOnce(() => {
        res.headersSent = true;
      });
      mockProcessStream.mockImplementationOnce(async () => {
        api.createRun.mock.calls
          .at(-1)[0]
          .modelCallbacks.find(({ name }) => name === 'librechat-upstream-model-error-tracker')
          .handleLLMError(providerError);
        throw providerError;
      });

      await OpenAIChatCompletionController(req, res);

      expect(writtenAfterStart(api)).toEqual([errorFrame(), '[DONE]']);
      expect(JSON.stringify(api.writeSSE.mock.calls)).not.toContain(rawValue);
      expect(JSON.stringify(logger.debug.mock.calls)).not.toContain(rawValue);
      expect(logger.error).toHaveBeenCalledWith(
        '[OpenAI API] Upstream model error',
        expect.objectContaining({
          errorCode: 'UPSTREAM_MODEL_ERROR',
          traceId: 'a64360db27015f7d7eadebf78a806ac1',
        }),
      );
    });

    it('keeps the text of our own failure out of the JSON answer when protection is inactive', async () => {
      const api = require('@librechat/api');
      const rawValue = 'LEGACY-OPENAI-PROVIDER-ERROR';
      mockProcessStream.mockRejectedValueOnce(
        Object.assign(new Error(rawValue), { code: 'ERR_LEGACY_REMOTE' }),
      );

      await OpenAIChatCompletionController(req, res);

      expect(api.createErrorResponse).toHaveBeenCalledWith(
        'An error occurred while processing the request. (Response id: chatcmpl-mock-nanoid-123)',
        'server_error',
        'ERR_LEGACY_REMOTE',
      );
    });

    it.each([
      ['a management-only prompt', { prompts: { pii: {} } }],
      ['an inert message', { messages: { pii: { starterPatterns: [] } } }],
    ])(
      'keeps the text of our own failure out of the JSON answer for %s policy',
      async (_policy, filters) => {
        const api = require('@librechat/api');
        const rawValue = 'LEGACY-OPENAI-CONFIGURED-PROVIDER-ERROR';
        req.config.filters = filters;
        mockProcessStream.mockRejectedValueOnce(new Error(rawValue));

        await OpenAIChatCompletionController(req, res);

        expect(api.createErrorResponse).toHaveBeenCalledWith(
          'An error occurred while processing the request. (Response id: chatcmpl-mock-nanoid-123)',
          'server_error',
          null,
        );
      },
    );

    it('keeps the text of our own failure out of the stream and puts it in the log', async () => {
      const api = require('@librechat/api');
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'INTERNAL-STREAM-ERROR';
      api.createErrorResponse.mockImplementationOnce(
        jest.requireActual('@librechat/api').createErrorResponse,
      );
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: true,
        },
      });
      res.flushHeaders.mockImplementationOnce(() => {
        res.headersSent = true;
      });
      mockProcessStream.mockRejectedValueOnce(new Error(rawValue));

      await OpenAIChatCompletionController(req, res);

      expect(writtenAfterStart(api)).toEqual([errorFrame(), '[DONE]']);
      expect(res.end).toHaveBeenCalledTimes(1);
      const logged = logger.error.mock.calls.map(([message]) => message);
      expect(logged).toContainEqual(expect.stringContaining(rawValue));
      expect(logged.join()).toContain('chatcmpl-mock-nanoid-123');
    });

    it.each([
      ['with its code', 'context_length_exceeded', 'context_length_exceeded'],
      ['without a code that holds an address', 'see https://gateway.internal/v1', null],
    ])('streams the reason a provider refused the request for, %s', async (_case, given, code) => {
      const api = require('@librechat/api');
      const refusal = Object.assign(new Error('The prompt is too long'), {
        status: 400,
        code: given,
      });
      api.createErrorResponse.mockImplementationOnce(
        jest.requireActual('@librechat/api').createErrorResponse,
      );
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: true,
        },
      });
      res.flushHeaders.mockImplementationOnce(() => {
        res.headersSent = true;
      });
      mockProcessStream.mockImplementationOnce(async () => {
        api.createRun.mock.calls
          .at(-1)[0]
          .modelCallbacks.find(({ name }) => name === 'librechat-upstream-model-error-tracker')
          .handleLLMError(refusal);
        throw refusal;
      });

      await OpenAIChatCompletionController(req, res);

      expect(writtenAfterStart(api)).toEqual([
        errorFrame({
          message: 'The prompt is too long (Response id: chatcmpl-mock-nanoid-123)',
          type: 'invalid_request_error',
          code,
        }),
        '[DONE]',
      ]);
    });

    it('logs bounded metadata for tool callback failures', async () => {
      const { logger } = require('@librechat/data-schemas');
      const rawValue = 'PRIVATE-OPENAI-TOOL-PAYLOAD';
      const toolError = Object.assign(new Error(`Tool echoed ${rawValue}`), {
        code: 'ERR_TOOL',
        response: { status: 422, data: { output: rawValue } },
      });
      mockProcessStream.mockImplementationOnce(async (_input, _config, options) => {
        options.callbacks.TOOL_ERROR({}, toolError, 'execute_code');
      });

      await OpenAIChatCompletionController(req, res);

      expect(mockGetSafeErrorMetadata).toHaveBeenCalledWith(toolError);
      const errorLog = logger.error.mock.calls.find(([message]) =>
        message.includes('Tool Error "execute_code"'),
      );
      expect(errorLog).toEqual([
        '[OpenAI API] Tool Error "execute_code"',
        { type: 'Error', status: 422 },
      ]);
      expect(JSON.stringify(errorLog)).not.toContain(rawValue);
    });
  });

  describe('conversation ownership validation', () => {
    it.each([
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ])(
      'propagates explicit or owned persisted workspaces: continuation=%s moves=%s',
      async (continuation, movesEnabled) => {
        const api = require('@librechat/api');
        const selections = [{ environmentId: 'machine', workspaceId: 'project' }];
        req.config.endpoints.agents.statefulCodeSessions = {
          conversationMoves: { enabled: movesEnabled },
        };
        req.body = {
          model: 'agent-123',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: false,
          ...(continuation
            ? { conversation_id: 'convo-abc' }
            : { code_environment_mode: 'attached', code_workspaces: selections }),
        };
        api.validateRequest.mockImplementationOnce(
          jest.requireActual('@librechat/api').validateRequest,
        );
        if (continuation)
          require('~/models').getConvo.mockResolvedValueOnce({
            conversationId: 'convo-abc',
            codeWorkspaces: selections,
          });
        if (continuation && movesEnabled)
          require('~/models').readAdmittedConvoCodeEnvironmentDecision.mockResolvedValueOnce({
            conversationId: 'convo-abc',
            codeWorkspaces: selections,
          });
        await OpenAIChatCompletionController(req, res);
        const fencedRead = require('~/models').readAdmittedConvoCodeEnvironmentDecision;
        if (movesEnabled) expect(fencedRead).toHaveBeenCalledTimes(1);
        else expect(fencedRead).not.toHaveBeenCalled();
        expect(api.initializeAgent).toHaveBeenCalledWith(
          expect.objectContaining({
            requestBody: expect.objectContaining({ codeWorkspaces: selections }),
          }),
          expect.anything(),
        );
        if (continuation)
          expect(require('~/models').getConvo).toHaveBeenCalledWith('user-123', 'convo-abc');
      },
    );

    it.each([
      [
        'is malformed',
        { code_workspaces: [{ environmentId: 'machine' }] },
        'code_workspaces must contain unique environment/workspace selections',
        400,
      ],
      [
        "conflicts with the conversation's saved one",
        { code_workspaces: [{ environmentId: 'machine', workspaceId: 'other' }] },
        undefined,
        409,
      ],
    ])('refuses a workspace choice that %s', async (_case, choice, message, status) => {
      const api = require('@librechat/api');
      const { getConvo } = require('~/models');
      req.body = {
        model: 'agent-123',
        messages: [{ role: 'user', content: 'Hello' }],
        conversation_id: 'convo-abc',
        ...choice,
      };
      const actual = jest.requireActual('@librechat/api');
      api.validateRequest.mockImplementationOnce(actual.validateRequest);
      api.isChatCompletionValidationFailure.mockImplementationOnce(
        actual.isChatCompletionValidationFailure,
      );
      if (!message)
        getConvo.mockResolvedValueOnce({
          conversationId: 'convo-abc',
          codeWorkspaces: [{ environmentId: 'machine', workspaceId: 'project' }],
        });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(status);
      if (message) expect(api.createErrorResponse.mock.calls.at(-1)[0]).toBe(message);
      expect(getConvo).toHaveBeenCalledTimes(message ? 0 : 1);
      expect(api.initializeAgent).not.toHaveBeenCalled();
    });

    it('should skip ownership check when conversation_id is not provided', async () => {
      const { getConvo } = require('~/models');
      await OpenAIChatCompletionController(req, res);
      expect(getConvo).not.toHaveBeenCalled();
    });

    it('should return 400 when conversation_id is not a string', async () => {
      const { validateRequest } = require('@librechat/api');
      validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages: [], stream: false, conversation_id: { $gt: '' } },
      });

      await OpenAIChatCompletionController(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when conversation is not owned by user', async () => {
      const { validateRequest } = require('@librechat/api');
      const { getConvo, getAgent } = require('~/models');
      validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });
      getConvo.mockResolvedValueOnce(null);
      getAgent.mockRejectedValueOnce(new Error('speculative agent lookup failed'));
      await OpenAIChatCompletionController(req, res);
      expect(getConvo).toHaveBeenCalledWith('user-123', 'convo-abc');
      expect(res.status).toHaveBeenCalledWith(404);
    });
    it('starts the agent read while owner-scoped conversation validation is in flight', async () => {
      const api = require('@librechat/api');
      const models = require('~/models');
      models.getConvo.mockResolvedValueOnce({ conversationId: 'convo-abc', user: 'user-123' });
      let resolveAgent;
      models.getAgent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveAgent = resolve;
          }),
      );
      api.resolveApiConversationProject.mockImplementationOnce(async (...args) => {
        expect(models.getAgent).toHaveBeenCalledWith({ id: 'agent-123' });
        resolveAgent({ id: 'agent-123', name: 'Test Agent' });
        return jest.requireActual('@librechat/api').resolveApiConversationProject(...args);
      });
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });

      await OpenAIChatCompletionController(req, res);

      expect(models.getAgent.mock.invocationCallOrder[0]).toBeLessThan(
        models.getConvo.mock.invocationCallOrder[0],
      );
      expect(api.initializeAgent).toHaveBeenCalled();
    });

    it.each([
      { store: true, status: 409 },
      { store: false, status: undefined },
    ])(
      'answers $status when a run with store=$store continues the thread of a subagent',
      async ({ store, status }) => {
        const api = require('@librechat/api');
        const models = require('~/models');
        api.validateRequest.mockReturnValueOnce({
          request: {
            model: 'agent-123',
            messages: [],
            stream: false,
            conversation_id: 'convo-abc',
            store,
          },
        });
        models.getConvo.mockResolvedValueOnce({
          conversationId: 'convo-abc',
          user: 'user-123',
          subagentThread: { parentConversationId: 'convo-parent' },
        });

        await OpenAIChatCompletionController(req, res);

        if (status) {
          expect(res.status).toHaveBeenCalledWith(status);
          expect(api.initializeAgent).not.toHaveBeenCalled();
        } else {
          expect(res.status).not.toHaveBeenCalled();
          expect(api.initializeAgent).toHaveBeenCalled();
        }
      },
    );

    it('keeps Project-unavailable errors as client not-found responses', async () => {
      const api = require('@librechat/api');
      const models = require('~/models');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });
      models.getAgent.mockRejectedValueOnce(new Error('speculative agent lookup failed'));
      api.resolveApiConversationProject.mockResolvedValueOnce({
        ok: false,
        status: 404,
        reason: 'unavailable',
        message: 'Conversation context unavailable',
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      const errorCall = api.createErrorResponse.mock.calls.at(-1);
      expect(errorCall[1]).toBe('invalid_request_error');
      expect(errorCall[2]).toBeNull();
      expect(api.initializeAgent).not.toHaveBeenCalled();
    });

    it('rechecks conversation existence after enrollment before initializing a provider', async () => {
      const api = require('@librechat/api');
      const models = require('~/models');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [{ role: 'user', content: 'Hello' }],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });
      let deleted = false;
      models.getConvo.mockImplementation(async () =>
        deleted ? null : { conversationId: 'convo-abc', user: 'user-123' },
      );
      mockEnrollAgentExecution.mockImplementationOnce(async () => {
        deleted = true;
        return mockExecution;
      });

      await OpenAIChatCompletionController(req, res);

      expect(mockEnrollAgentExecution).toHaveBeenCalledTimes(1);
      expect(api.initializeAgent).not.toHaveBeenCalled();
      expect(api.createRun).not.toHaveBeenCalled();
      expect(mockProcessStream).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should proceed when conversation is owned by user', async () => {
      const { validateRequest } = require('@librechat/api');
      const { getConvo } = require('~/models');
      validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });
      getConvo.mockResolvedValueOnce({ conversationId: 'convo-abc', user: 'user-123' });

      await OpenAIChatCompletionController(req, res);
      expect(getConvo).toHaveBeenCalledWith('user-123', 'convo-abc');
      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('should return 500 when getConvo throws a DB error', async () => {
      const { validateRequest, createErrorResponse } = require('@librechat/api');
      const { getConvo } = require('~/models');
      validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'convo-abc',
        },
      });
      getConvo.mockRejectedValueOnce(new Error('DB connection failed'));

      await OpenAIChatCompletionController(req, res);
      expect(res.status).toHaveBeenCalledWith(500);
      expect(createErrorResponse.mock.calls.at(-1)[1]).toBe('server_error');
    });
  });

  describe('remote-agent file authorization', () => {
    it.each([false, true])(
      'passes document bytes to the configured provider (stream=%s)',
      async (stream) => {
        const api = require('@librechat/api');
        const actual = jest.requireActual('@librechat/api');
        const agents = require('@librechat/agents');
        const payload = { filename: 'notes.txt', file_data: 'data:text/plain;base64,d29ya3M=' };
        req.body.stream = stream;
        req.body.messages = [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'read' },
              { type: 'file', file: payload },
            ],
          },
        ];
        api.validateRequest.mockImplementationOnce(actual.validateRequest);

        api.initializeAgent.mockResolvedValueOnce({
          id: 'agent-123',
          endpoint: 'anthropic',
          provider: 'anthropic',
          model: 'claude',
          model_parameters: {},
          edges: [],
          toolRegistry: {},
        });
        agents.formatAgentMessages.mockImplementationOnce(
          jest.requireActual('@librechat/agents').formatAgentMessages,
        );
        await OpenAIChatCompletionController(req, res);
        expect(api.createRun).toHaveBeenCalledWith(
          expect.objectContaining({
            messages: expect.arrayContaining([
              expect.objectContaining({
                content: [
                  { type: 'text', text: 'read' },
                  expect.objectContaining({
                    type: 'document',
                    source: { type: 'text', data: 'works', media_type: 'text/plain' },
                  }),
                ],
              }),
            ]),
          }),
        );
      },
    );

    it.each([false, true])(
      'rejects inaccessible input files before stream setup (stream=%s)',
      async (stream) => {
        const api = require('@librechat/api');
        const db = require('~/models');
        req.body.stream = stream;
        req.body.messages = [
          { role: 'user', content: [{ type: 'file', file: { file_id: 'missing' } }] },
        ];
        api.validateRequest.mockImplementationOnce(
          jest.requireActual('@librechat/api').validateRequest,
        );
        api.initializeAgent.mockResolvedValueOnce({
          id: 'agent-123',
          provider: 'anthropic',
          model_parameters: {},
          edges: [],
          toolRegistry: {},
        });
        db.getOwnedFiles.mockResolvedValueOnce([]);
        await OpenAIChatCompletionController(req, res);
        expect(db.getOwnedFiles).toHaveBeenCalledWith(['missing'], {
          userId: 'user-123',
        });
        expect(res.status).toHaveBeenCalledWith(404);
        expect(api.createErrorResponse).toHaveBeenCalledWith(
          'File not found.',
          'invalid_request_error',
          'invalid_file_input',
        );
        expect(res.flushHeaders).not.toHaveBeenCalled();
        expect(api.createRun).not.toHaveBeenCalled();
      },
    );

    it('passes on what the execution context says about attendance, not an answer of its own', async () => {
      const { initializeAgent, createRemoteExecutionContext } = require('@librechat/api');
      const { loadAgentTools } = require('~/server/services/ToolService');
      createRemoteExecutionContext.mockReturnValueOnce({
        principal: { userId: 'user-123' },
        agentId: 'agent-123',
        source: { type: 'remote_api', protocol: 'chat.completions', background: true },
        unattended: false,
      });

      await OpenAIChatCompletionController(req, res);

      const [initializeParams] = initializeAgent.mock.calls.at(-1);
      await initializeParams.loadTools({
        agentId: 'agent-123',
        tools: ['file_search'],
        provider: 'openAI',
        model: 'gpt-4',
      });
      expect(loadAgentTools).toHaveBeenLastCalledWith(
        expect.objectContaining({ unattended: false }),
      );
    });

    it('forwards the saved repository instruction mode to the tool loader', async () => {
      const prefetchRepositoryInstructions = jest.fn();
      const { initializeAgent } = require('@librechat/api');
      const { loadAgentTools } = require('~/server/services/ToolService');

      await OpenAIChatCompletionController(req, res);

      const [initializeParams] = initializeAgent.mock.calls.at(-1);
      await initializeParams.loadTools({
        agentId: 'agent-123',
        tools: ['execute_code'],
        provider: 'openAI',
        model: 'gpt-4',
        prefetchRepositoryInstructions,
        repositoryInstructions: 'off',
      });
      expect(loadAgentTools).toHaveBeenLastCalledWith(
        expect.objectContaining({
          prefetchRepositoryInstructions,
          agent: expect.objectContaining({ id: 'agent-123', repositoryInstructions: 'off' }),
        }),
      );
    });

    it('puts a personal key run under its grant before any tool is loaded', async () => {
      const { initializeAgent } = require('@librechat/api');
      req.apiKeyId = 'key-1';
      let initialized = false;
      mockPrepareKeyGrant.mockImplementationOnce(async () => {
        initialized = initializeAgent.mock.calls.length > 0;
      });
      initializeAgent.mockClear();
      mockPrepareKeyGrant.mockClear();

      await OpenAIChatCompletionController(req, res);

      expect(mockPrepareKeyGrant).toHaveBeenCalledTimes(1);
      expect(mockPrepareKeyGrant).toHaveBeenCalledWith({
        req,
        res,
        signal: expect.any(AbortSignal),
        executionContext: {
          principal: { userId: 'user-123' },
          agentId: 'agent-123',
          source: {
            type: 'remote_api',
            protocol: 'chat.completions',
            background: false,
            keyId: 'key-1',
          },
          unattended: true,
        },
      });
      expect(initialized).toBe(false);
      expect(initializeAgent).toHaveBeenCalled();
    });

    it.each([false, true])(
      'tells the run whether its key holds a saved grant: %s',
      async (held) => {
        const { createRun } = require('@librechat/api');
        req.apiKeyId = 'key-1';
        mockIsGranted.mockReturnValueOnce(held);

        await OpenAIChatCompletionController(req, res);

        expect(mockIsGranted).toHaveBeenCalledWith(req);
        expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ granted: held }));
      },
    );

    it('names no key for a key issued to an integration, and loads nothing when the grant check fails', async () => {
      const { initializeAgent } = require('@librechat/api');
      req.apiKeyId = 'key-1';
      req.apiKeyBound = true;
      initializeAgent.mockClear();
      mockPrepareKeyGrant.mockClear();
      mockPrepareKeyGrant.mockRejectedValueOnce(
        Object.assign(new Error('mcp_reauth_required'), {
          statusCode: 403,
          code: 'mcp_reauth_required',
        }),
      );

      await OpenAIChatCompletionController(req, res);

      expect(mockPrepareKeyGrant.mock.calls[0][0].executionContext.source).not.toHaveProperty(
        'keyId',
      );
      expect(initializeAgent).not.toHaveBeenCalled();
    });

    it('threads the remote-agent permission boundary through initialization and tool loading', async () => {
      const { initializeAgent, createToolExecuteHandler } = require('@librechat/api');
      const { loadAgentTools, loadToolsForExecution } = require('~/server/services/ToolService');
      const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');

      req.config.endpoints.agents.backgroundTasks = {
        ordinaryToolCancellation: true,
        completionResultMaxChars: 4096,
      };
      await OpenAIChatCompletionController(req, res);

      const [initializeParams, dbMethods] = initializeAgent.mock.calls.at(-1);
      const filterParams = {
        files: [{ file_id: 'owner-file', user: 'agent-owner' }],
        userId: 'user-123',
        role: 'USER',
        agentId: 'agent-123',
      };
      await dbMethods.filterFilesByAgentAccess(filterParams);
      expect(filterFilesByAgentAccess).toHaveBeenLastCalledWith({
        ...filterParams,
        resourceType: ResourceType.REMOTE_AGENT,
      });

      await initializeParams.loadTools({
        agentId: 'agent-123',
        tools: ['file_search'],
        provider: 'openAI',
        model: 'gpt-4',
        tool_resources: { file_search: { file_ids: ['owner-file'] } },
      });
      /** Nobody reads a chat-completions response in a browser, so tool loading must not prompt. */
      expect(loadAgentTools).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentResourceType: ResourceType.REMOTE_AGENT, unattended: true }),
      );

      const toolExecuteOptions = createToolExecuteHandler.mock.calls.at(-1)[0];
      expect(toolExecuteOptions.ordinaryToolCancellation).toBe(true);
      expect(toolExecuteOptions.backgroundCompletionResultMaxChars).toBe(4096);
      expect(toolExecuteOptions.runSignal).toBe(mockExecution.signal);
      expect(toolExecuteOptions.foregroundRunId).toBe(initializeParams.requestBody.messageId);
      const effectiveSignal = new AbortController().signal;
      await toolExecuteOptions.loadTools(
        ['file_search'],
        'agent-123',
        undefined,
        undefined,
        effectiveSignal,
      );
      expect(loadToolsForExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentResourceType: ResourceType.REMOTE_AGENT,
          requestBody: initializeParams.requestBody,
          signal: effectiveSignal,
          unattended: true,
        }),
      );
      mockExecution.abort();
      await toolExecuteOptions.loadTools(
        ['file_search'],
        'agent-123',
        undefined,
        undefined,
        undefined,
      );
      expect(loadToolsForExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({ signal: undefined }),
      );
    });

    const credentialCases = () => {
      const {
        OpenIDReauthRequiredError,
        MCPAuthenticationRejectedError,
        MCPAuthenticationRefreshError,
        OboTokenResolutionError,
      } = jest.requireActual('@librechat/api');
      return [
        [new OpenIDReauthRequiredError('Please sign in again'), 401, undefined],
        [
          new MCPAuthenticationRejectedError('private-mcp', false),
          403,
          'MCP_AUTHENTICATION_REJECTED',
        ],
        [
          new MCPAuthenticationRefreshError(new Error('temporary failure')),
          503,
          'MCP_AUTHENTICATION_REFRESH_FAILED',
        ],
        [
          new OboTokenResolutionError('session_refresh_failed', 'Please sign in again', false),
          403,
          'MCP_AUTHENTICATION_REJECTED',
        ],
        [
          new OboTokenResolutionError('exchange_failed', 'Temporary exchange failure', true),
          503,
          'MCP_AUTHENTICATION_REFRESH_FAILED',
        ],
      ];
    };
    it.each(credentialCases())(
      'preserves remote chat credential response metadata: %s',
      async (error, status, code) => {
        const { initializeAgent, createErrorResponse } = require('@librechat/api');
        const { loadAgentTools } = require('~/server/services/ToolService');
        loadAgentTools.mockRejectedValueOnce(error);
        initializeAgent.mockImplementationOnce(async ({ req, res, loadTools, agent }) => {
          await loadTools({
            req,
            res,
            tools: ['search_mcp_private'],
            model: agent.model,
            agentId: agent.id,
            provider: agent.provider,
          });
        });
        await OpenAIChatCompletionController(req, res);
        expect(res.status).toHaveBeenCalledWith(status);
        expect(createErrorResponse).toHaveBeenCalledWith(
          error.message,
          status < 500 ? 'invalid_request_error' : 'server_error',
          code ?? null,
        );
      },
    );

    it('returns 503 when an agent expects MCP tools but resolves none', async () => {
      const { initializeAgent } = require('@librechat/api');
      const { loadAgentTools } = require('~/server/services/ToolService');
      const toolError = Object.assign(new Error('Expected MCP tools are unavailable'), {
        code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        status: 503,
        statusCode: 503,
      });
      loadAgentTools.mockRejectedValueOnce(toolError);
      initializeAgent.mockImplementationOnce(async ({ req, res, loadTools, agent }) => {
        await loadTools({
          req,
          res,
          tools: ['run_query_mcp_warehouse'],
          model: agent.model,
          agentId: agent.id,
          provider: agent.provider,
        });
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(
        require('~/server/services/ToolService').isFatalAgentInitializationError,
      ).toHaveBeenCalledWith(toolError, { signal: loadAgentTools.mock.calls.at(-1)[0].signal });
    });

    it('names the servers a run that is not strict was refused for, with its 503', async () => {
      const actual = jest.requireActual('@librechat/api');
      const { initializeAgent, createErrorResponse } = require('@librechat/api');
      const { loadAgentTools } = require('~/server/services/ToolService');
      createErrorResponse.mockImplementationOnce(actual.createErrorResponse);
      // As the tool load does when the agent's only MCP server needs its owner to sign in.
      loadAgentTools.mockImplementationOnce(async ({ req: request, agent }) => {
        const context = actual.getMCPRequestContext(request, undefined, {
          cleanupOnResponse: false,
        });
        actual.noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
        actual.endMCPLoad(context, agent.id, [{ server: 'warehouse', listed: false }]);
        const missing = Object.assign(new Error('Expected MCP tools are unavailable'), {
          name: 'AgentToolInitializationError',
          code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
          status: 503,
          statusCode: 503,
        });
        throw actual.asMCPLoadError(request, missing);
      });
      initializeAgent.mockImplementationOnce(async ({ req, res, loadTools, agent }) => {
        await loadTools({
          req,
          res,
          tools: ['run_query_mcp_warehouse'],
          model: agent.model,
          agentId: agent.id,
          provider: agent.provider,
        });
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith({
        error: {
          message: 'Expected MCP tools are unavailable',
          type: 'server_error',
          param: null,
          code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
        },
        mcp: [{ server: 'warehouse', agentId: 'agent-123', status: 'mcp_reauth_required' }],
      });
    });

    it('returns the resource recovery status and code before model invocation', async () => {
      const { createErrorResponse, initializeAgent } = require('@librechat/api');
      const { loadAgentTools } = require('~/server/services/ToolService');
      const toolError = Object.assign(new Error('resource recovery required'), {
        code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
        status: 409,
        statusCode: 409,
      });
      loadAgentTools.mockRejectedValueOnce(toolError);
      initializeAgent.mockImplementationOnce(async ({ req, res, loadTools, agent }) => {
        await loadTools({
          req,
          res,
          tools: ['execute_code'],
          model: agent.model,
          agentId: agent.id,
          provider: agent.provider,
        });
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(409);
      expect(createErrorResponse).toHaveBeenCalledWith(
        'resource recovery required',
        'invalid_request_error',
        ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      );
    });
  });

  describe('execution envelope', () => {
    it('creates the portable run input before agent initialization', async () => {
      req.user = {
        id: 'user-123',
        role: 'USER',
        tenantId: 'stale-user-tenant',
        federatedTokens: { access_token: 'secret' },
      };
      req.tenantId = 'request-tenant';
      const requestBody = {
        ...req.body,
        ephemeralAgent: { skills: true },
        manualSkills: ['review-code'],
        timezone: 'America/New_York',
      };
      req.body = requestBody;
      const { validateRequest, initializeAgent } = require('@librechat/api');
      validateRequest.mockReturnValueOnce({ request: requestBody });

      await OpenAIChatCompletionController(req, res);

      expect(mockCreateAgentRunEnvelope).toHaveBeenCalledWith(
        expect.objectContaining({
          protocol: 'chat.completions',
          principal: {
            ...req.user,
            tenantId: 'request-tenant',
          },
          payload: requestBody,
          requestId: expect.any(String),
          receivedAt: expect.any(Number),
        }),
      );
      expect(mockCreateAgentRunEnvelope.mock.invocationCallOrder[0]).toBeLessThan(
        initializeAgent.mock.invocationCallOrder[0],
      );
      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: expect.objectContaining({
            turnStartedAt: mockCreateAgentRunEnvelope.mock.results[0].value.receivedAt,
          }),
        }),
        expect.anything(),
      );
      expect(req.turnStartedAt).toBe(mockCreateAgentRunEnvelope.mock.results[0].value.receivedAt);
      expect(req.body).not.toBe(requestBody);
      expect(req.body).toEqual(requestBody);
      expect(JSON.stringify(mockCreateAgentRunEnvelope.mock.results[0].value)).not.toContain(
        'secret',
      );
    });

    it('returns a protocol 400 when the envelope rejects a non-JSON payload', async () => {
      const message = 'payload.max_tokens must contain only finite numbers';
      const { createErrorResponse, initializeAgent } = require('@librechat/api');
      mockCreateAgentRunEnvelope.mockImplementationOnce(() => {
        throw new MockAgentRunEnvelopeError(message);
      });

      await OpenAIChatCompletionController(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(createErrorResponse).toHaveBeenCalledWith(message, 'invalid_request_error', null);
      expect(initializeAgent).not.toHaveBeenCalled();
    });
  });

  describe('token usage recording', () => {
    it('should call recordCollectedUsage after successful non-streaming completion', async () => {
      await OpenAIChatCompletionController(req, res);

      expect(mockRecordCollectedUsage).toHaveBeenCalledTimes(1);
      expect(mockRecordCollectedUsage).toHaveBeenCalledWith(
        {
          spendTokens: mockSpendTokens,
          spendStructuredTokens: mockSpendStructuredTokens,
          pricing: { getMultiplier: mockGetMultiplier, getCacheMultiplier: mockGetCacheMultiplier },
          bulkWriteOps: {
            insertMany: mockBulkInsertTransactions,
            updateBalance: mockUpdateBalance,
          },
        },
        expect.objectContaining({
          user: 'user-123',
          conversationId: expect.any(String),
          collectedUsage: expect.any(Array),
          context: 'message',
          balance: { enabled: true },
          transactions: { enabled: true },
        }),
      );
    });

    it('should pass balance and transactions config to recordCollectedUsage', async () => {
      mockGetBalanceConfig.mockReturnValue({ enabled: true, startBalance: 1000 });
      mockGetTransactionsConfig.mockReturnValue({ enabled: true, rateLimit: 100 });

      await OpenAIChatCompletionController(req, res);

      expect(mockRecordCollectedUsage).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          balance: { enabled: true, startBalance: 1000 },
          transactions: { enabled: true, rateLimit: 100 },
        }),
      );
    });

    it('should pass spendTokens, spendStructuredTokens, pricing, and bulkWriteOps as dependencies', async () => {
      await OpenAIChatCompletionController(req, res);

      const [deps] = mockRecordCollectedUsage.mock.calls[0];
      expect(deps).toHaveProperty('spendTokens', mockSpendTokens);
      expect(deps).toHaveProperty('spendStructuredTokens', mockSpendStructuredTokens);
      expect(deps).toHaveProperty('pricing');
      expect(deps.pricing).toHaveProperty('getMultiplier', mockGetMultiplier);
      expect(deps.pricing).toHaveProperty('getCacheMultiplier', mockGetCacheMultiplier);
      expect(deps).toHaveProperty('bulkWriteOps');
      expect(deps.bulkWriteOps).toHaveProperty('insertMany', mockBulkInsertTransactions);
      expect(deps.bulkWriteOps).toHaveProperty('updateBalance', mockUpdateBalance);
    });

    it('should include model from primaryConfig in recordCollectedUsage params', async () => {
      await OpenAIChatCompletionController(req, res);

      expect(mockRecordCollectedUsage).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          model: 'gpt-4',
        }),
      );
    });
  });

  describe('client system messages', () => {
    it('folds a leading client system message into the agent instructions', async () => {
      const api = require('@librechat/api');
      const { formatAgentMessages } = require('@librechat/agents');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [
            { role: 'system', content: 'Answer in German.' },
            { role: 'user', content: 'Hello' },
          ],
          stream: false,
        },
      });
      api.initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: {},
        edges: [],
        instructions: 'You are a librarian.',
      });

      await OpenAIChatCompletionController(req, res);

      expect(formatAgentMessages.mock.calls.at(-1)[0]).toEqual([
        { role: 'user', content: 'Hello' },
      ]);
      const [{ agents }] = api.createRun.mock.calls.at(-1);
      expect(agents[0].instructions).toBe('You are a librarian.\n\nAnswer in German.');
    });

    it('appends the client system prompt after MCP context instructions', async () => {
      const api = require('@librechat/api');
      api.validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [
            { role: 'system', content: 'Answer in German.' },
            { role: 'user', content: 'Hello' },
          ],
          stream: false,
        },
      });
      api.initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: {},
        edges: [],
        instructions: 'You are a librarian.',
      });
      mockApplyContextToAgent.mockImplementationOnce(async ({ agent }) => {
        agent.instructions = `${agent.instructions}\n\nMCP server instructions.`;
      });

      await OpenAIChatCompletionController(req, res);

      const [{ agents }] = api.createRun.mock.calls.at(-1);
      expect(agents[0].instructions).toBe(
        'You are a librarian.\n\nMCP server instructions.\n\nAnswer in German.',
      );
    });
  });

  describe('recursionLimit resolution', () => {
    it('threads the OpenAI parent message id through both MCP execution bodies', async () => {
      const { validateRequest, createRun, initializeAgent } = require('@librechat/api');
      const { getConvo } = require('~/models');
      validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'conversation-123',
          parent_message_id: 'parent-123',
        },
      });
      getConvo.mockResolvedValueOnce({ conversationId: 'conversation-123', user: 'user-123' });

      await OpenAIChatCompletionController(req, res);

      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({
          requestBody: {
            messageId: 'chatcmpl-mock-nanoid-123',
            conversationId: 'conversation-123',
            parentMessageId: 'parent-123',
            codeEnvironmentMode: 'without_attached',
          },
        }),
        expect.anything(),
      );
      expect(createRun).toHaveBeenCalledWith(
        expect.objectContaining({
          requestBody: {
            messageId: 'chatcmpl-mock-nanoid-123',
            conversationId: 'conversation-123',
            parentMessageId: 'parent-123',
            codeEnvironmentMode: 'without_attached',
          },
        }),
      );
      expect(mockProcessStream).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          configurable: expect.objectContaining({
            requestBody: {
              messageId: 'chatcmpl-mock-nanoid-123',
              conversationId: 'conversation-123',
              parentMessageId: 'parent-123',
              codeEnvironmentMode: 'without_attached',
            },
          }),
        }),
        expect.anything(),
      );
    });

    it('does not synthesize an MCP parent for a continuation that omits it', async () => {
      const { validateRequest, initializeAgent } = require('@librechat/api');
      const { getConvo } = require('~/models');
      validateRequest.mockReturnValueOnce({
        request: {
          model: 'agent-123',
          messages: [],
          stream: false,
          conversation_id: 'conversation-123',
        },
      });
      getConvo.mockResolvedValueOnce({ conversationId: 'conversation-123', user: 'user-123' });

      await OpenAIChatCompletionController(req, res);

      const requestBody = initializeAgent.mock.calls.at(-1)[0].requestBody;
      expect(requestBody).toEqual({
        messageId: 'chatcmpl-mock-nanoid-123',
        conversationId: 'conversation-123',
        codeEnvironmentMode: 'without_attached',
      });
      expect(requestBody).not.toHaveProperty('parentMessageId');
    });

    it('should pass resolveRecursionLimit result to processStream config', async () => {
      const { resolveRecursionLimit } = require('@librechat/api');
      resolveRecursionLimit.mockReturnValueOnce(75);

      await OpenAIChatCompletionController(req, res);

      expect(mockProcessStream).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ recursionLimit: 75 }),
        expect.anything(),
      );
    });

    it('should call resolveRecursionLimit with agentsEConfig and agent', async () => {
      const { resolveRecursionLimit } = require('@librechat/api');
      const { getAgent } = require('~/models');
      const mockAgent = { id: 'agent-123', name: 'Test', recursion_limit: 200 };
      getAgent.mockResolvedValueOnce(mockAgent);

      req.config = {
        endpoints: {
          agents: { recursionLimit: 100, maxRecursionLimit: 150, allowedProviders: [] },
        },
      };

      await OpenAIChatCompletionController(req, res);

      expect(resolveRecursionLimit).toHaveBeenCalledWith(req.config.endpoints.agents, mockAgent);
    });
  });

  describe('sub-agent skill priming', () => {
    it('passes the sub-agent primed skill IDs into tool execution', async () => {
      const {
        initializeAgent,
        discoverConnectedAgents,
        createToolExecuteHandler,
      } = require('@librechat/api');
      const { loadToolsForExecution } = require('~/server/services/ToolService');
      const subAgent = { id: 'agent-sub', name: 'Sub Agent' };
      const subConfig = {
        id: 'agent-sub',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: new Map(),
        userMCPAuthMap: { sub: { token: 'sub-token' } },
        tool_resources: { code_interpreter: { file_ids: ['sub-file'] } },
        actionsEnabled: true,
        accessibleSkillIds: ['sub-skill-id'],
        activeSkillNames: ['sub-hidden-skill'],
        codeEnvAvailable: true,
        skillAuthoringAvailable: true,
        fileAuthoringToolNames: ['create_file', 'edit_file'],
        manualSkillPrimes: [{ name: 'sub-hidden-skill', _id: { toString: () => 'sub-manual-id' } }],
        alwaysApplySkillPrimes: [
          { name: 'sub-always-skill', _id: { toString: () => 'sub-always-id' } },
        ],
      };

      initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        model: 'gpt-4',
        model_parameters: {},
        toolRegistry: new Map(),
        edges: [{ source: 'agent-123', target: 'agent-sub' }],
        accessibleSkillIds: ['primary-skill-id'],
        activeSkillNames: ['primary-skill'],
        codeEnvAvailable: false,
        skillAuthoringAvailable: false,
        fileAuthoringToolNames: [],
        manualSkillPrimes: [{ name: 'primary-skill', _id: { toString: () => 'primary-skill-id' } }],
      });
      discoverConnectedAgents.mockImplementationOnce(async (_params, deps) => {
        deps.onAgentInitialized('agent-sub', subAgent, subConfig);
        return {
          agentConfigs: new Map([['agent-sub', subConfig]]),
          edges: [],
          skippedAgentIds: new Set(),
          userMCPAuthMap: undefined,
        };
      });

      await OpenAIChatCompletionController(req, res);

      const toolExecuteOptions = createToolExecuteHandler.mock.calls.at(-1)[0];
      await toolExecuteOptions.loadTools(['read_file'], 'agent-sub');

      expect(loadToolsForExecution).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agent: subAgent,
          toolRegistry: subConfig.toolRegistry,
          userMCPAuthMap: subConfig.userMCPAuthMap,
          tool_resources: subConfig.tool_resources,
          actionsEnabled: true,
        }),
      );
      expect(mockEnrichWithSkillConfigurable).toHaveBeenLastCalledWith({
        result: expect.anything(),
        context: {
          req,
          accessibleSkillIds: ['sub-skill-id'],
          codeEnvAvailable: true,
          skillPrimedIdsByName: {
            'sub-always-skill': 'sub-always-id',
            'sub-hidden-skill': 'sub-manual-id',
          },
          activeSkillNames: ['sub-hidden-skill'],
          skillAuthoringAvailable: true,
          fileAuthoringToolNames: ['create_file', 'edit_file'],
        },
      });
    });
  });

  describe('file search role gating', () => {
    const setCapabilities = (capabilities) => {
      req.config.endpoints.agents.capabilities = capabilities;
    };

    it('reports file search available when the capability and the grant agree', async () => {
      const { initializeAgent } = require('@librechat/api');
      setCapabilities(['file_search']);

      await OpenAIChatCompletionController(req, res);

      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fileSearchAvailable: true }),
        expect.anything(),
      );
    });

    /** `initializeAgent` re-hydrates prior-turn `file_search` files from this
     *  flag, so a denied role must reach it — dropping the tool downstream still
     *  leaves the files read, their usage bumped and their resources primed. */
    it('withholds it when the role is denied FILE_SEARCH', async () => {
      const { initializeAgent, resolveToolRoleGrants } = require('@librechat/api');
      resolveToolRoleGrants.mockResolvedValueOnce({ runCode: true, fileSearch: false });
      setCapabilities(['file_search']);

      await OpenAIChatCompletionController(req, res);

      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fileSearchAvailable: false }),
        expect.anything(),
      );
    });

    /** Both flags are false without their capability, so the role read would be
     *  pure load on every request. */
    it('reads no role at all when neither capability is enabled', async () => {
      const { initializeAgent, resolveToolRoleGrants } = require('@librechat/api');
      setCapabilities([]);

      await OpenAIChatCompletionController(req, res);

      expect(resolveToolRoleGrants).not.toHaveBeenCalled();
      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fileSearchAvailable: false, codeEnvAvailable: false }),
        expect.anything(),
      );
    });

    /** One lookup answers both grants, so enabling either capability pays for
     *  the other's pairing too. */
    it('pairs both flags from a single role read', async () => {
      const { initializeAgent, resolveToolRoleGrants } = require('@librechat/api');
      setCapabilities(['file_search', 'execute_code']);

      await OpenAIChatCompletionController(req, res);

      expect(resolveToolRoleGrants).toHaveBeenCalledTimes(1);
      expect(initializeAgent).toHaveBeenCalledWith(
        expect.objectContaining({ fileSearchAvailable: true, codeEnvAvailable: true }),
        expect.anything(),
      );
    });
  });

  describe('web search role gating', () => {
    const setCapabilities = (capabilities) => {
      req.config.endpoints.agents.capabilities = capabilities;
    };

    const passedResolver = () => {
      const { initializeAgent } = require('@librechat/api');
      return initializeAgent.mock.calls[0][0].resolveWebSearchGrant;
    };

    /** Provider-native search is a model parameter with no capability of its own,
     *  so the resolver is handed over whatever the capabilities — but it reads
     *  nothing until the initializer finds native search in the built config. */
    it('hands initializeAgent a grant resolver without reading the role', async () => {
      const { resolveToolRoleGrants } = require('@librechat/api');
      setCapabilities([]);

      await OpenAIChatCompletionController(req, res);

      expect(passedResolver()).toEqual(expect.any(Function));
      expect(resolveToolRoleGrants).not.toHaveBeenCalled();
    });

    it('resolves the WEB_SEARCH grant against this request when called', async () => {
      const { resolveToolRoleGrants } = require('@librechat/api');
      resolveToolRoleGrants.mockResolvedValueOnce({
        runCode: true,
        fileSearch: true,
        webSearch: false,
      });
      setCapabilities([]);

      await OpenAIChatCompletionController(req, res);

      await expect(passedResolver()()).resolves.toBe(false);
      expect(resolveToolRoleGrants).toHaveBeenCalledWith(expect.objectContaining({ req }));
    });
  });

  describe('MCP server identity stamping', () => {
    it('strips caller-supplied mcpServerName and drops the permissive buildRunToolSet flag', async () => {
      const { Constants } = require('librechat-data-provider');
      const { initializeAgent, buildRunToolSet, validateRequest } = require('@librechat/api');
      initializeAgent.mockResolvedValueOnce({
        id: 'agent-123',
        provider: 'openAI',
        model: 'gpt-4',
        accessibleMcpServerNames: ['bar'],
        toolDefinitions: [{ name: `${Constants.mcp_all}${Constants.mcp_delimiter}bar` }],
        toolRegistry: new Map([
          ['gitlab-get_mcp_server_version_mcp_bar', { mcpRawServerName: 'bar' }],
        ]),
      });
      req.body.messages = [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_known',
              type: 'function',
              function: { name: 'gitlab-get_mcp_server_version_mcp_bar', arguments: '{}' },
            },
            {
              id: 'call_spoof',
              type: 'function',
              function: { name: 'legacy_mcp_tool_mcp_bar', arguments: '{}' },
              mcpServerName: 'bar',
            },
          ],
        },
      ];
      validateRequest.mockReturnValueOnce({
        request: { model: 'agent-123', messages: req.body.messages, stream: false },
      });
      buildRunToolSet.mockImplementationOnce((...args) =>
        jest.requireActual('@librechat/api').buildRunToolSet(...args),
      );

      await OpenAIChatCompletionController(req, res);

      expect(buildRunToolSet).toHaveBeenCalledTimes(1);
      expect(buildRunToolSet.mock.calls[0]).toHaveLength(4);
      const passedMessages = buildRunToolSet.mock.calls[0][3];
      expect(passedMessages[0].tool_calls[1]).not.toHaveProperty('mcpServerName');
      expect(req.body.messages[0].tool_calls[1].mcpServerName).toBe('bar');
      const returnedToolSet = buildRunToolSet.mock.results[0].value;
      expect(returnedToolSet.has('gitlab-get_mcp_server_version_mcp_bar')).toBe(true);
      expect(returnedToolSet.has('legacy_mcp_tool_mcp_bar')).toBe(false);
    });
  });
});
