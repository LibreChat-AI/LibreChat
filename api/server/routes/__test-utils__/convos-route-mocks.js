const archiveAllHandler = jest.fn();
const generationJobManager = {
  getJob: jest.fn().mockResolvedValue(null),
  getResumeState: jest.fn().mockResolvedValue(null),
  getCleanupJob: jest.fn().mockResolvedValue(null),
  abortJob: jest.fn().mockResolvedValue({ success: true }),
  getCleanupBlockingJobIdsForUser: jest.fn().mockResolvedValue([]),
  getCleanupBlockingJobIdsForConversations: jest.fn().mockResolvedValue([]),
};
const subagentActivityHandlerInputs = [];
const moderatedTexts = [];
const moderateText = jest.fn((req, _res, next) => {
  moderatedTexts.push(req.body?.text);
  next();
});
const messageIpLimiter = jest.fn((_req, _res, next) => next());
const messageUserLimiter = jest.fn((_req, _res, next) => next());
const checkpointRows = [];
const deleteAgentCheckpoints = jest.fn(async (threadIds = []) => {
  for (let index = checkpointRows.length - 1; index >= 0; index -= 1) {
    if (threadIds.includes(checkpointRows[index].threadId)) {
      checkpointRows.splice(index, 1);
    }
  }
});
const ownerPrefix = (userId, tenantId) =>
  `lcg:v2:${require('crypto')
    .createHash('sha256')
    .update(JSON.stringify([tenantId ?? null, userId]))
    .digest('hex')}:`;
const deleteOwnedAgentCheckpoints = jest.fn(async (userId, tenantId, threadIds) => {
  for (let index = checkpointRows.length - 1; index >= 0; index -= 1) {
    const row = checkpointRows[index];
    if (
      (threadIds == null || threadIds.includes(row.threadId)) &&
      row.checkpointNamespace.startsWith(ownerPrefix(userId, tenantId))
    ) {
      checkpointRows.splice(index, 1);
    }
  }
});
const deletionTargets = new Map();
const openCheckpointDeletion = jest.fn(async (userId, tenantId, root, cfg) => {
  const key = JSON.stringify([userId, tenantId, root]);
  const ids = deletionTargets.get(key) ?? new Set();
  deletionTargets.set(key, ids);
  return {
    conversationIds: () => [...ids],
    remember: async (targets) => targets.forEach((id) => ids.add(id)),
    cleanup: async () =>
      deleteOwnedAgentCheckpoints(userId, tenantId, root == null ? undefined : [...ids], cfg),
    acknowledge: async () => deletionTargets.delete(key),
  };
});

function resetCheckpointRows(rows = []) {
  checkpointRows.splice(0, checkpointRows.length, ...rows);
  deletionTargets.clear();
}
const markConvoSeenHandler = jest.fn();
const markConvoUnreadHandler = jest.fn();
const renameConversationHandler = jest.fn((_req, res) => res.status(204).end());
const renameHandlerInputs = [];
const archiveConversationHandler = jest.fn((_req, res) => res.status(200).json({}));
const archiveHandlerInputs = [];

module.exports = {
  archiveAllHandler,
  archiveConversationHandler,
  archiveHandlerInputs,
  ownerPrefix,
  generationJobManager,
  subagentActivityHandlerInputs,
  moderateText,
  moderatedTexts,
  messageIpLimiter,
  messageUserLimiter,
  checkpointRows,
  resetCheckpointRows,
  markConvoSeenHandler,
  markConvoUnreadHandler,
  renameConversationHandler,
  renameHandlerInputs,

  agents: () => ({ sleep: jest.fn() }),

  api: (overrides = {}) => ({
    createModelsService: jest.fn(() => ({ getEndpointModelsConfig: jest.fn() })),
    createSavedSpecTargetResolver: jest.fn(() => jest.fn()),
    createGetConversationHandler: jest.requireActual(
      '../../../../packages/api/src/conversations/load.ts',
    ).createGetConversationHandler,
    createFileExclusionHandler: jest.requireActual(
      '../../../../packages/api/src/conversations/exclusion.ts',
    ).createFileExclusionHandler,
    createFileExclusionReadHandler: jest.requireActual(
      '../../../../packages/api/src/conversations/exclusion.ts',
    ).createFileExclusionReadHandler,
    createCodeApprovalModeHandler: jest.requireActual(
      '../../../../packages/api/src/conversations/approval.ts',
    ).createCodeApprovalModeHandler,
    withToolCallPreviews: (_req, result) => result,
    createGeneratedTitleHandler: jest.fn(() => jest.fn()),
    createRenameConversationHandler: jest.fn((deps) => {
      renameHandlerInputs.push(deps);
      return renameConversationHandler;
    }),
    createArchiveHandler: jest.fn((deps) => {
      archiveHandlerInputs.push(deps);
      return archiveConversationHandler;
    }),
    /** Mirrors the real helper so query-flag parsing (`isArchived`, `pinned`) is exercised. */
    isEnabled: jest.fn((value) => {
      if (typeof value === 'boolean') {
        return value;
      }
      if (typeof value === 'string') {
        return value.toLowerCase().trim() === 'true';
      }
      return false;
    }),
    /** Mirrors the real helper so the route's page-size clamping is exercised. */
    normalizeLimit: jest.fn((value, { fallback = 25, max = 100 } = {}) => {
      const raw = Array.isArray(value) ? value[0] : value;
      const limit = parseInt(typeof raw === 'string' ? raw : '', 10);
      if (!Number.isFinite(limit)) {
        return fallback;
      }
      return Math.min(Math.max(limit, 1), max);
    }),
    /** Mirrors the real whitelist and helpers so the route's sort normalization is exercised. */
    CONVERSATION_SORT_FIELDS: {
      title: true,
      createdAt: true,
      updatedAt: true,
      archivedAt: true,
    },
    normalizeSortField: jest.fn((value, { fields, fallback }) => {
      const raw = Array.isArray(value) ? value[0] : value;
      return typeof raw === 'string' && fields[raw] === true ? raw : fallback;
    }),
    normalizeSortDirection: jest.fn((value, { fallback = 'desc' } = {}) => {
      const raw = Array.isArray(value) ? value[0] : value;
      return raw === 'asc' || raw === 'desc' ? raw : fallback;
    }),
    /** The real resolver and parser, so the route tests see the same 400s and configured
     *  limits a request would. */
    resolveConversationListFilters: jest.fn(
      jest.requireActual('../../../../packages/api/src/conversations/filters.ts')
        .resolveConversationListFilters,
    ),
    resolveImportMaxFileSize: jest.fn(() => 262144000),
    formLimits: jest.fn((limits) => limits),
    createLegacyImportUploadMiddleware: jest.fn(
      (uploadSingle) => (req, res, next) => uploadSingle(req, res, next),
    ),
    createAxiosInstance: jest.fn(() => ({
      get: jest.fn(),
      post: jest.fn(),
      put: jest.fn(),
      delete: jest.fn(),
    })),
    logAxiosError: jest.fn(),
    restoreTenantContextFromReq: jest.fn((req, res, next) => next()),
    createArchiveAllHandler: jest.fn(({ archiveAllConvos }) => {
      archiveAllHandler.mockImplementation(async (req, res) => {
        const result = await archiveAllConvos(req.user.id, req.config?.interfaceConfig);
        return res.status(200).json(result);
      });
      return archiveAllHandler;
    }),
    createSubagentThreadViewHandler: jest.fn(() => (_req, res) => res.status(200).json({})),
    createSubagentTaskContentHandler: jest.fn(() => (_req, res) => res.status(200).json({})),
    createChildThreadMessagesHandler: jest.fn(() => (_req, res) => res.status(200).json([])),
    createChildThreadToolCallPartHandler: jest.fn(() => (_req, res) => res.status(200).json({})),
    prepareToolCallPreviews: jest.fn(() => (messages) => messages),
    createSubagentControlHandler: jest.fn(() => (_req, res) => res.status(200).json({})),
    createSubagentControlReceiptHandler: () => jest.fn(),
    createBackgroundTaskIndexHandler: jest.fn(
      () => (_req, res) => res.status(200).json({ tasks: [] }),
    ),
    createBackgroundTaskPolicyMiddleware: jest.fn(() => (_req, _res, next) => next()),
    createPullRequestSource: jest.fn(() => ({ find: jest.fn() })),
    createProxyAwareFetch: jest.fn(() => jest.fn()),
    createPullRequestLookup: jest.fn(() => jest.fn()),
    createPullRequestLookupStore: jest.fn(() => undefined),
    createPullRequestUserTokenFromEnv: jest.fn(() => undefined),
    createIntegrationPullRequestToken: ({ fallback }) => fallback,
    createConversationPullRequestsHandler: jest.fn(() => jest.fn()),
    createConversationPullRequestHandler: jest.fn(
      () => (_req, res) => res.status(200).json({ pullRequest: null }),
    ),
    createBackgroundTaskCancelHandler: jest.fn(
      () => (_req, res) => res.status(200).json({ results: [] }),
    ),
    isValidSubagentControlRequest: jest.fn((body) => {
      if (body == null || typeof body !== 'object') return false;
      const commonKeys = ['taskId', 'invocationId', 'action'];
      let allowedKeys = [...commonKeys, 'message'];
      if (body.action === 'cancel_message') allowedKeys = [...commonKeys, 'controlId'];
      if (body.action === 'cancel') allowedKeys = commonKeys;
      if (Object.keys(body).some((key) => !allowedKeys.includes(key))) return false;
      if (typeof body.taskId !== 'string' || body.taskId.length === 0 || body.taskId.length > 256) {
        return false;
      }
      if (
        typeof body.invocationId !== 'string' ||
        body.invocationId.length === 0 ||
        body.invocationId.length > 128
      ) {
        return false;
      }
      if (body.action === 'cancel') return true;
      if (body.action === 'cancel_message') {
        return typeof body.controlId === 'string' && body.controlId.length > 0;
      }
      return (
        ['steer', 'queue', 'interrupt'].includes(body.action) &&
        typeof body.message === 'string' &&
        body.message.trim() !== '' &&
        body.message.length <= 4 * 1024
      );
    }),
    exemptAgentTriggerFromIpLimiter: jest.fn(() => false),
    createParentSubagentIndexHandler: jest.fn(
      () => (_req, res) => res.status(200).json({ threads: [] }),
    ),
    GenerationJobManager: generationJobManager,
    waitForGenerationPersistence: jest.requireActual(
      '../../../../packages/api/src/stream/persistence.ts',
    ).waitForGenerationPersistence,
    isStopConfirmed: jest.fn(
      (result) => result?.success === true || result?.failureReason === 'already_settled',
    ),
    createSubagentActivityStreamHandler: jest.fn((deps, stream) => {
      subagentActivityHandlerInputs.push({ deps, stream });
      return (_req, res) => res.status(200).end();
    }),
    /* Wiring only. The handlers' own validation and error mapping are covered against the
       real implementations in `packages/api/src/conversations/read.spec.ts`; mirroring them
       here would leave the route suite asserting against a copy. */
    createMarkConvoSeenHandler: jest.fn(({ markConvoSeen }) => {
      markConvoSeenHandler.mockImplementation(async (req, res) => {
        const result = await markConvoSeen(req.user.id, req.body?.arg?.conversationId);
        return res.status(200).json(result);
      });
      return markConvoSeenHandler;
    }),
    createMarkConvoUnreadHandler: jest.fn(({ markConvoUnread }) => {
      markConvoUnreadHandler.mockImplementation(async (req, res) => {
        const result = await markConvoUnread(req.user.id, req.body?.arg?.conversationId);
        return res.status(200).json(result);
      });
      return markConvoUnreadHandler;
    }),
    deleteAllOwnerConversations: jest.requireActual(
      '../../../../packages/api/src/conversations/deleteAll.ts',
    ).deleteAllOwnerConversations,
    deleteConvoSharedLinksWithCleanup: jest.fn(),
    deleteAllSharedLinksWithCleanup: jest.fn(),
    deleteAgentCheckpoints,
    deleteOwnedAgentCheckpoints,
    openCheckpointDeletion,
    openChatFiles: (_req, db) => ({
      deleteConvos: (...args) => db.deleteConvos(...args),
      settle: async (result) => result,
    }),
    isConversationImportError: jest.fn((error) => error?.name === 'ConversationImportError'),
    ...overrides,
  }),

  dataSchemas: () => ({
    MAX_EXCLUDED_FILES: 500,
    logger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    },
    createModels: jest.fn(() => ({
      User: {},
      Conversation: {},
      Message: {},
      SharedLink: {},
    })),
  }),

  dataProvider: (overrides = {}) => ({
    conversationListConfigSchema:
      jest.requireActual('librechat-data-provider').conversationListConfigSchema,
    CODE_APPROVAL_MODES: jest.requireActual('librechat-data-provider').CODE_APPROVAL_MODES,
    CacheKeys: { GEN_TITLE: 'GEN_TITLE' },
    EModelEndpoint: {
      agents: 'agents',
    },
    ...overrides,
  }),

  conversationModel: () => ({
    getConvosByCursor: jest.fn(),
    getConvo: jest.fn(),
    deleteConvos: jest.fn(),
    deleteMessages: jest.fn().mockResolvedValue({ deletedCount: 0 }),
    saveConvo: jest.fn(),
  }),

  toolCallModel: () => ({ deleteToolCalls: jest.fn() }),

  /** The list route reads its filter limits from the base config. */
  appConfig: () => ({ getAppConfig: jest.fn().mockResolvedValue({}) }),

  sharedModels: () => ({
    getConvosByCursor: jest.fn(),
    getConvo: jest.fn(),
    deleteConvos: jest.fn(),
    deleteMessages: jest.fn().mockResolvedValue({ deletedCount: 0 }),
    archiveAllConvos: jest.fn(),
    saveConvo: jest.fn(),
    getConvoRetention: jest.fn(),
    setConvoPinned: jest.fn(),
    markConvoSeen: jest.fn(),
    markConvoUnread: jest.fn(),
    setConvoFileExclusion: jest.fn(),
    getConvoExcludedFiles: jest.fn(),
    changeConvoCodeApprovalMode: jest.fn(),
    deleteAllSharedLinks: jest.fn(),
    deleteConvoSharedLink: jest.fn(),
    deleteToolCalls: jest.fn(),
  }),

  requireJwtAuth: () => (req, res, next) => next(),

  middlewarePassthrough: () => ({
    createImportLimiters: jest.fn(() => ({
      importIpLimiter: (req, res, next) => next(),
      importUserLimiter: (req, res, next) => next(),
    })),
    createForkLimiters: jest.fn(() => ({
      forkIpLimiter: (req, res, next) => next(),
      forkUserLimiter: (req, res, next) => next(),
    })),
    configMiddleware: jest.fn((req, res, next) => next()),
    moderateText,
    messageIpLimiter,
    messageUserLimiter,
    validateConvoAccess: jest.fn((req, res, next) => next()),
  }),

  forkUtils: () => ({
    forkConversation: jest.fn(),
    duplicateConversation: jest.fn(),
  }),

  importUtils: () => ({ importConversations: jest.fn() }),

  logStores: () => jest.fn(),

  multerSetup: () => ({
    storage: {},
    importFileFilter: jest.fn(),
  }),

  multerLib: () =>
    jest.fn(() => ({
      single: jest.fn(() => (req, res, next) => {
        req.file = { path: '/tmp/test-file.json' };
        next();
      }),
    })),

  subagentThreadStore: () => ({
    subscribeActivity: jest.fn(),
    cancelAndDrainForOwner: jest.fn().mockResolvedValue(undefined),
    withOwnerDeletionFence: jest.fn().mockImplementation(async (_userId, _tenantId, deletion) => {
      return deletion();
    }),
    planCancellationForConversations: jest
      .fn()
      .mockImplementation(async (userId, conversationIds, tenantId) => ({
        userId,
        tenantId,
        conversationIds: [...conversationIds],
        scopes: [],
        leases: [],
      })),
    cancelPlan: jest.fn().mockResolvedValue(0),
    cancelForOwner: jest.fn(),
  }),
};
