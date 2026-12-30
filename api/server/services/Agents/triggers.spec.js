const mockCreateAgentTriggerService = jest.fn();
const mockTriggerText = { seal: jest.fn(), open: jest.fn() };
const mockCreateDeadLetters = jest.fn(() => ({ list: jest.fn() }));
const mockCreateBackgroundToolCompletionWakeupResolver = jest.fn(() => jest.fn());
const mockGenerationJobManager = {
  supportsDetachedAgentEventActions: true,
  getJob: jest.fn(),
  getAccountCleanupJobIdsForUser: jest.fn().mockResolvedValue([]),
  getGenerationAdmissionEvidence: jest.fn(),
};
const mockQueuedTurnLifecycle = {
  prepareContinue: jest.fn(),
  settleBeforeDeadLetter: jest.fn(),
  recordExecutionAdmission: jest.fn(),
  verifyExecutionAdmission: jest.fn(),
  initialize: jest.fn(),
  stop: jest.fn(),
  schedule: jest.fn(),
  cancel: jest.fn(),
};

const mockWatchContinue = jest.fn();

jest.mock('@librechat/api', () => ({
  createEphemeralRunAccess: jest.fn(() => ({ authorize: jest.fn(), bind: jest.fn() })),
  createCheckpointDeletionReclaimer: jest.fn((getJobs) => () => getJobs('owner', 'tenant')),
  createBackgroundToolDeadClaimRecovery: jest.fn(() => jest.fn()),
  createSessionRunBudgetReader: jest.requireActual('@librechat/api').createSessionRunBudgetReader,
  createSendLockReader: jest.requireActual('@librechat/api').createSendLockReader,
  createSessionStartAuthorization:
    jest.requireActual('@librechat/api').createSessionStartAuthorization,
  isEnabled: jest.requireActual('@librechat/api').isEnabled,
  bindEventRunSettings: jest.fn(() => jest.fn()),
  bindHostWait: jest.fn(() => jest.fn()),
  createAgentTriggerService: (...args) => mockCreateAgentTriggerService(...args),
  createManualActivity: jest.fn(() => jest.fn()),
  createTriggerText: jest.fn(() => mockTriggerText),
  createDeadLetters: (...args) => mockCreateDeadLetters(...args),
  createAgentContinuationResolver: jest.fn(() => jest.fn()),
  createAgentEventContinueResolver: jest.fn(() => jest.fn()),
  createWatchContinueResolver: jest.fn(() => mockWatchContinue),
  SUBSCRIPTION_SOURCE: 'subscription',
  createBackgroundToolCompletionWakeupResolver: (...args) =>
    mockCreateBackgroundToolCompletionWakeupResolver(...args),
  createSubagentCompletionWakeupResolver: jest.fn(() => jest.fn()),
  createAgentQueuedTurnLifecycle: jest.fn(() => mockQueuedTurnLifecycle),
  BACKGROUND_TOOL_COMPLETION_SOURCE: 'background-tool-completion',
  SUBAGENT_COMPLETION_SOURCE: 'subagent-completion',
  AGENT_QUEUED_TURN_SOURCE: 'agent-queued-turn',
  GenerationJobManager: mockGenerationJobManager,
}));

jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));

jest.mock('~/models', () => ({
  isAgentTriggerPrincipalActive: jest.fn(),
  getUserById: jest.fn(),
}));
jest.mock('../Responses', () => ({ backgroundResponseSourceDispatchers: new Map() }));
jest.mock('../ChannelAuthority', () => {
  throw new Error('Generic triggers must not import channel authority');
});

describe('agent trigger service composition', () => {
  it("continues a subscription's watched conversation through the watch resolver", () => {
    require('./triggers');
    const {
      createAgentContinuationResolver,
      createWatchContinueResolver,
    } = require('@librechat/api');
    expect(createWatchContinueResolver).toHaveBeenCalledWith(
      expect.objectContaining({
        watches: expect.any(Object),
        subscriptions: expect.objectContaining({ get: expect.any(Function) }),
      }),
    );
    const { sources } = createAgentContinuationResolver.mock.calls.at(-1)[0];
    expect(sources.get('subscription')).toBe(mockWatchContinue);
  });

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockGenerationJobManager.supportsDetachedAgentEventActions = true;
    let completionResultBatchSize = 8;
    mockCreateAgentTriggerService.mockReturnValue({
      isReady: jest.fn(() => false),
      initialize: jest.fn(async (options) => {
        completionResultBatchSize = options.completionResultBatchSize ?? 8;
      }),
      stop: jest.fn(),
      dispatch: jest.fn(),
      enqueue: jest.fn(),
      getDelivery: jest.fn(),
      getDeliveryStatus: jest.fn(),
      getDeadLetters: jest.fn(),
      requeue: jest.fn(),
      drainUser: jest.fn(),
      prepareUserPurge: jest.fn(),
      cancelUserPurge: jest.fn(),
      purgeUser: jest.fn(),
      getBackgroundCompletionResultBatchSize: () => completionResultBatchSize,
    });
  });

  it('gives the service the text of its deliveries, read with the stored methods', () => {
    require('./triggers');
    const { createTriggerText } = require('@librechat/api');
    const methods = require('~/models');
    expect(createTriggerText).toHaveBeenCalledWith({
      getUser: methods.getUserById,
      getAppConfig: expect.any(Function),
      getKey: expect.any(Function),
      store: methods,
    });
    expect(mockCreateAgentTriggerService).toHaveBeenCalledWith(
      expect.objectContaining({ text: mockTriggerText }),
    );
  });

  it('builds the dead-letter access from the stored methods and the service requeue', () => {
    const composition = require('./triggers');
    const service = mockCreateAgentTriggerService.mock.results[0].value;

    expect(mockCreateDeadLetters).toHaveBeenCalledWith({
      methods: require('~/models'),
      requeue: service.requeue,
      onRecord: expect.any(Function),
    });
    expect(composition.agentTriggerDeadLetters).toBe(mockCreateDeadLetters.mock.results[0].value);
  });

  it("tells the queue how long the tenant's config lets a queued message take to start", async () => {
    require('./triggers');
    const { createAgentQueuedTurnLifecycle } = require('@librechat/api');
    const { getAppConfig } = require('~/server/services/Config/app');
    getAppConfig.mockResolvedValue({ interfaceConfig: { queuedSendLockTimeoutMs: 45_000 } });

    const { getSendLockMs } = createAgentQueuedTurnLifecycle.mock.calls.at(-1)[0];
    await expect(getSendLockMs('tenant')).resolves.toBe(45_000);
    expect(getAppConfig).toHaveBeenCalledWith({ tenantId: 'tenant' });
  });

  it('uses complete owner job discovery for checkpoint evidence reclamation', async () => {
    require('./triggers');
    await mockCreateAgentTriggerService.mock.calls[0][0].reclaimCheckpointDeletions(25);
    expect(mockGenerationJobManager.getAccountCleanupJobIdsForUser).toHaveBeenCalledWith(
      'owner',
      'tenant',
    );
  });

  it('installs Responses dispatch and leaves unrelated sources outside session-start authorization', async () => {
    const composition = require('./triggers');
    expect(composition.isAgentTriggerServiceReady).toBe(
      mockCreateAgentTriggerService.mock.results[0].value.isReady,
    );
    const dependencies = mockCreateAgentTriggerService.mock.calls[0][0];
    expect(dependencies.sourceDispatchers).toBe(
      require('../Responses').backgroundResponseSourceDispatchers,
    );
    expect(dependencies.authorizeSource).toEqual(expect.any(Function));
    await expect(
      dependencies.authorizeSource({
        event: { source: { type: 'internal', id: 'agent-queued-turn' } },
      }),
    ).resolves.toBeUndefined();
    const { getAppConfig } = require('~/server/services/Config/app');
    expect(getAppConfig).not.toHaveBeenCalled();
  });

  it('advertises detached completion capability for every compatible generation store', () => {
    require('./triggers');
    const supportsDetachedActionCompletion =
      mockCreateAgentTriggerService.mock.calls[0][0].supportsDetachedActionCompletion;

    expect(supportsDetachedActionCompletion()).toBe(true);
    mockGenerationJobManager.supportsDetachedAgentEventActions = false;
    expect(supportsDetachedActionCompletion()).toBe(false);
  });

  it('passes the recovery policy to both delivery and queued-turn workers', async () => {
    const { initializeAgentTriggerService } = require('./triggers');
    const options = {
      address: 'local',
      idlePolling: {
        queuedTurnMaxIntervalMs: 60_000,
        maintenanceMaxIntervalMs: 90_000,
        deliveryMaxIntervalMs: 5_000,
      },
    };
    await initializeAgentTriggerService(options);
    expect(mockCreateAgentTriggerService.mock.results[0].value.initialize).toHaveBeenCalledWith(
      options,
    );
    expect(mockQueuedTurnLifecycle.initialize).toHaveBeenCalledWith({ maxIdleIntervalMs: 60_000 });
  });

  it('hands the deployment-wide ceiling to the queued-turn worker as well', async () => {
    const { initializeAgentTriggerService } = require('./triggers');
    const options = {
      address: 'local',
      idlePolling: { queuedTurnMaxIntervalMs: 60_000 },
      idleCeilingMs: 900_000,
    };
    await initializeAgentTriggerService(options);
    expect(mockCreateAgentTriggerService.mock.results[0].value.initialize).toHaveBeenCalledWith(
      options,
    );
    expect(mockQueuedTurnLifecycle.initialize).toHaveBeenCalledWith({
      maxIdleIntervalMs: 60_000,
      idleCeilingMs: 900_000,
    });
  });

  it('binds the MCP lookup it is initialized with to the model-only run check', async () => {
    const { initializeAgentTriggerService } = require('./triggers');
    const { createEphemeralRunAccess, createAgentQueuedTurnLifecycle } = require('@librechat/api');
    const handle = createEphemeralRunAccess.mock.results[0].value;
    expect(createAgentQueuedTurnLifecycle.mock.calls[0][0].authorizeEphemeralRun).toBe(
      handle.authorize,
    );

    const getAccessibleMCPServers = jest.fn();
    await initializeAgentTriggerService({ address: 'local', getAccessibleMCPServers });

    expect(handle.bind).toHaveBeenCalledWith(getAccessibleMCPServers);
  });

  it('injects the configured background completion batch size', async () => {
    const { initializeAgentTriggerService } = require('./triggers');
    await initializeAgentTriggerService({ address: 'local', completionResultBatchSize: 12 });

    const resolverDeps = mockCreateBackgroundToolCompletionWakeupResolver.mock.calls[0][0];
    expect(resolverDeps.getResultBatchSize()).toBe(12);
    expect(mockCreateAgentTriggerService.mock.results[0].value.initialize).toHaveBeenCalledWith({
      address: 'local',
      completionResultBatchSize: 12,
    });
  });

  it('stops queued-turn recovery before the delivery engine', async () => {
    const order = [];
    mockQueuedTurnLifecycle.stop.mockImplementationOnce(async () => {
      order.push('queuedTurns');
    });
    const { stopAgentTriggerService } = require('./triggers');
    const service = mockCreateAgentTriggerService.mock.results[0].value;
    service.stop.mockImplementationOnce(async () => {
      order.push('service');
    });

    await stopAgentTriggerService();
    expect(order).toEqual(['queuedTurns', 'service']);
  });
});
