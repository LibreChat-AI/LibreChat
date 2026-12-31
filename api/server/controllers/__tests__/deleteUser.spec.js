/** Account deletion converts the id for ObjectId-keyed stores, so it must be a valid one. */
const USER_ID = '65f1a2b3c4d5e6f708192a3b';
const mockGetUserById = jest.fn();
const mockDeleteMessages = jest.fn();
const mockDeleteAllUserSessions = jest.fn();
const mockDeleteUserById = jest.fn();
const mockDeleteAllSharedLinks = jest.fn();
const mockDeleteAllSharedLinksWithCleanup = jest.fn();
const mockDeletePresets = jest.fn();
const mockDeleteUserKey = jest.fn();
const mockDeleteConvos = jest.fn();
const mockDeleteFiles = jest.fn();
const mockGetFiles = jest.fn();
const mockUpdateUserPlugins = jest.fn();
const mockUpdateUser = jest.fn();
const mockFindToken = jest.fn();
const mockVerifyOTPOrBackupCode = jest.fn();
const mockDeleteAllUserPluginAuths = jest.fn();
const mockLoseAgentSecretsOfUser = jest.fn().mockResolvedValue(0);
const mockProcessDeleteRequest = jest.fn();
const mockDeleteToolCalls = jest.fn();
const mockDeleteUserAgents = jest.fn();
const mockDeleteUserPrompts = jest.fn();
const mockDeleteUserSkills = jest.fn();
const mockDeleteUserArtifacts = jest.fn();
const mockDeleteUserCodeEnvironments = jest.fn();
const mockInvalidateCodeEnvironmentConfigCache = jest.fn();
const mockGetCleanupBlockingJobIdsForUser = jest.fn();
const mockGetAgentJob = jest.fn();
const mockAbortJob = jest.fn();
const mockDrainAgentTriggerDeliveriesForUser = jest.fn();
const mockPrepareAgentTriggerUserPurge = jest.fn();
const mockCancelAgentTriggerUserPurge = jest.fn();
const mockPurgeAgentTriggerDeliveriesForUser = jest.fn();
const mockBeginAgentTriggerUserDeletion = jest.fn();
const mockCancelAgentTriggerUserDeletion = jest.fn();
const mockCancelAndDrainSubagentThreads = jest.fn();
const mockQuiesceUserSchedules = jest.fn();
const mockDeleteSchedulesByUser = jest.fn();
const mockRevokeUserCodeEnvironmentWorkers = jest.fn();
const mockDeletePasskeysByUser = jest.fn();

jest.mock('../../../../packages/api/src/mcp/oauth/cleanup', () => ({
  cleanupDeletedMCPServerOAuthUsers: jest.fn(),
  prepareMCPServerOAuthDeletion: jest.fn(),
}));

const mockPurgeSubscriptions = jest.fn(async () => 0);
const mockWithdrawConnections = jest.fn(async () => 0);
jest.mock('@librechat/data-schemas', () => ({
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn() },
  webSearchKeys: [],
  getSettledSearchUploads: () => [],
  tenantStorage: new (require('node:async_hooks').AsyncLocalStorage)(),
  createSubscriptions: () => ({ purge: mockPurgeSubscriptions }),
  UserNotDeletedError: class UserNotDeletedError extends Error {},
}));

jest.mock('~/server/services/Events/tokens', () => ({
  removal: { erase: mockWithdrawConnections },
}));

jest.mock('librechat-data-provider', () => ({
  Tools: {},
  CacheKeys: {},
  Constants: { mcp_delimiter: '::', mcp_prefix: 'mcp_' },
  FileSources: { text: 'text' },
  fileConfig: { vectorUploadSettleHours: 24 },
  PrincipalType: { USER: 'user' },
  getCodeEnvRefs: jest.fn(() => []),
}));

jest.mock('@librechat/api', () => ({
  clearSessionHintCookie: jest.fn(),
  deleteStoredAvatar: jest.fn(),
  getAvatarFileStrategy: jest.fn(() => 'local'),
  purgeDeletedUserDeliveries: jest.requireActual('../../../../packages/api/src/user/erasure.ts')
    .purgeDeletedUserDeliveries,
  isRagEnabled: jest.fn(() => false),
  createEmailChangeService: jest.fn(() => ({
    requestEmailChange: jest.fn(),
    confirmEmailChange: jest.fn(),
  })),
  createEmailChangeDeps: jest.fn(() => ({})),
  MCPOAuthHandler: {},
  MCPTokenStorage: {},
  normalizeHttpError: jest.fn(),
  extractWebSearchEnvVars: jest.fn(),
  needsRefresh: jest.fn(),
  getNewS3URL: jest.fn(),
  deleteAllSharedLinksWithCleanup: (...args) => mockDeleteAllSharedLinksWithCleanup(...args),
  eraseAccountData: jest.requireActual('../../../../packages/api/src/user/erasure.ts')
    .eraseAccountData,
  createUserDeletionAttempt: jest.requireActual('../../../../packages/api/src/user/erasure.ts')
    .createUserDeletionAttempt,
  cancelUserDataDeletion: jest.requireActual('../../../../packages/api/src/user/erasure.ts')
    .cancelUserDataDeletion,
  sendAccountDeletionFailure: jest.requireActual('../../../../packages/api/src/user/files.ts')
    .sendAccountDeletionFailure,
  revokeUserCodeEnvironmentWorkers: (...args) => mockRevokeUserCodeEnvironmentWorkers(...args),
  GenerationJobManager: {
    getAccountCleanupJobIdsForUser: (...args) => mockGetCleanupBlockingJobIdsForUser(...args),
    getCleanupJob: (...args) => mockGetAgentJob(...args),
    abortJob: (...args) => mockAbortJob(...args),
  },
  getOwnedAgentCheckpointScope: jest.fn(() => undefined),
  deleteOwnedAgentCheckpoints: jest.fn(),
  stopUserGenerations: jest.requireActual('../../../../packages/api/src/user/generations.ts')
    .stopUserGenerations,
  openCheckpointDeletion: jest.fn(async (userId, tenantId, _root, cfg) => ({
    remember: jest.fn(),
    cleanup: () =>
      jest
        .requireMock('@librechat/api')
        .deleteOwnedAgentCheckpoints(userId, tenantId, undefined, cfg),
    acknowledge: jest.fn(),
  })),
}));

jest.mock('~/server/services/Files/pictures', () => ({ clean: () => jest.fn() }));

jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: jest.fn(),
}));

jest.mock('~/models', () => ({
  deleteAllUserSessions: (...args) => mockDeleteAllUserSessions(...args),
  deletePasskeysByUser: (...args) => mockDeletePasskeysByUser(...args),
  deleteAllSharedLinks: (...args) => mockDeleteAllSharedLinks(...args),
  updateUserPlugins: (...args) => mockUpdateUserPlugins(...args),
  deleteUserById: (...args) => mockDeleteUserById(...args),
  deleteAllUserPluginAuths: (...args) => mockDeleteAllUserPluginAuths(...args),
  loseAgentSecretsOfUser: (...args) => mockLoseAgentSecretsOfUser(...args),
  beginAgentTriggerUserDeletion: (...args) => mockBeginAgentTriggerUserDeletion(...args),
  isAgentTriggerUserDeletionOwner: jest.fn().mockResolvedValue(true),
  cancelAgentTriggerUserDeletion: (...args) => mockCancelAgentTriggerUserDeletion(...args),
  deleteMessages: (...args) => mockDeleteMessages(...args),
  deletePresets: (...args) => mockDeletePresets(...args),
  deleteUserKey: (...args) => mockDeleteUserKey(...args),
  getUserById: (...args) => mockGetUserById(...args),
  deleteConvos: (...args) => mockDeleteConvos(...args),
  deleteFiles: (...args) => mockDeleteFiles(...args),
  updateUser: (...args) => mockUpdateUser(...args),
  findToken: (...args) => mockFindToken(...args),
  getFiles: (...args) => mockGetFiles(...args),
  deleteToolCalls: (...args) => mockDeleteToolCalls(...args),
  deleteUserAgents: (...args) => mockDeleteUserAgents(...args),
  deleteUserPrompts: (...args) => mockDeleteUserPrompts(...args),
  deleteUserSkills: (...args) => mockDeleteUserSkills(...args),
  scrubSkillRevisionUser: jest.fn(),
  deleteUserArtifacts: (...args) => mockDeleteUserArtifacts(...args),
  deleteUserPlugins: jest.fn().mockResolvedValue(undefined),
  deleteUserCodeEnvironments: (...args) => mockDeleteUserCodeEnvironments(...args),
  deleteTransactions: jest.fn(),
  deleteBalancesForUser: jest.fn(),
  deleteAllAgentApiKeys: jest.fn(),
  deleteLegacyAssistants: jest.fn(),
  deleteHandoffs: jest.fn(),
  deleteAllAgentKeyRuns: jest.fn(),
  deleteGrantsForPrincipal: jest.fn(),
  deleteUserSkillUploadIntents: jest.fn(),
  deleteConfig: jest.fn(),
  deleteConversationTags: jest.fn(),
  deleteAllUserMemories: jest.fn(),
  deleteActions: jest.fn(),
  deleteTokens: jest.fn(),
  removeUserFromAllGroups: jest.fn(),
  deleteAclEntriesForUser: jest.fn(),
  deleteUserChatProjects: jest.fn(),
  deleteUserToolFavorites: jest.fn(),
  deleteRefreshTokenBridges: jest.fn(),
  deleteQueuedTurnsForUser: jest.fn(),
  deleteSchedulesByUser: (...args) => mockDeleteSchedulesByUser(...args),
  getSoleOwnedResourceIds: jest.fn().mockResolvedValue([]),
  findUserErasableMCPServers: jest.fn().mockResolvedValue([]),
  deleteMCPServersWithAcl: jest.fn(),
}));

jest.mock('~/server/services/PluginService', () => ({
  updateUserPluginAuth: jest.fn(),
  deleteUserPluginAuth: jest.fn(),
}));

jest.mock('~/server/services/twoFactorService', () => ({
  verifyOTPOrBackupCode: (...args) => mockVerifyOTPOrBackupCode(...args),
}));

jest.mock('~/server/services/AuthService', () => ({
  verifyEmail: jest.fn(),
  resendVerificationEmail: jest.fn(),
}));

jest.mock('~/config', () => ({
  getMCPManager: jest.fn(),
  getFlowStateManager: jest.fn(),
  getMCPServersRegistry: jest.fn(),
}));

jest.mock('~/server/services/Config/getCachedTools', () => ({
  invalidateCachedTools: jest.fn(),
}));

jest.mock('~/server/services/MCPAuthorizationFenceRetry', () => ({
  clearMCPAuthorizationFenceRetry: jest.fn(),
  persistMCPAuthorizationFenceRetry: jest.fn(),
}));

jest.mock('~/server/services/Files/process', () => ({
  processDeleteRequest: (...args) => mockProcessDeleteRequest(...args),
}));

jest.mock('~/server/services/Agents/triggers', () => ({
  drainAgentTriggerDeliveriesForUser: (...args) => mockDrainAgentTriggerDeliveriesForUser(...args),
  prepareAgentTriggerUserPurge: (...args) => mockPrepareAgentTriggerUserPurge(...args),
  cancelAgentTriggerUserPurge: (...args) => mockCancelAgentTriggerUserPurge(...args),
  purgeAgentTriggerDeliveriesForUser: (...args) => mockPurgeAgentTriggerDeliveriesForUser(...args),
}));

jest.mock('~/server/services/Endpoints/agents/subagentThreadStore', () => ({
  cancelAndDrainForOwner: (...args) => mockCancelAndDrainSubagentThreads(...args),
}));

jest.mock('~/server/services/Schedules', () => ({
  quiesceUserSchedules: (...args) => mockQuiesceUserSchedules(...args),
}));

jest.mock('~/server/services/Config', () => ({
  getAppConfig: jest.fn().mockResolvedValue({}),
  invalidateCodeEnvironmentConfigCache: (...args) =>
    mockInvalidateCodeEnvironmentConfigCache(...args),
}));

jest.mock('~/cache', () => ({
  getLogStores: jest.fn(),
}));

const { deleteUserController } = require('~/server/controllers/UserController');
const { deleteOwnedAgentCheckpoints, clearSessionHintCookie } = require('@librechat/api');

function createRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
}

function stubDeletionMocks() {
  mockDeleteMessages.mockResolvedValue();
  mockDeleteAllUserSessions.mockResolvedValue();
  mockDeleteUserKey.mockResolvedValue();
  mockDeletePresets.mockResolvedValue();
  mockDeleteConvos.mockResolvedValue();
  mockDeleteAllUserPluginAuths.mockResolvedValue();
  mockDeleteUserById.mockResolvedValue({ deletedCount: 1 });
  mockDeleteAllSharedLinks.mockResolvedValue();
  mockDeleteAllSharedLinksWithCleanup.mockResolvedValue({ deletedCount: 0 });
  mockGetFiles.mockResolvedValue([]);
  mockProcessDeleteRequest.mockImplementation(async ({ files }) => ({
    deletedFileIds: files.map((file) => file.file_id),
    failedFileIds: [],
  }));
  mockDeleteFiles.mockResolvedValue();
  mockDeleteToolCalls.mockResolvedValue();
  mockDeleteUserAgents.mockResolvedValue();
  mockDeleteUserPrompts.mockResolvedValue();
  mockDeleteUserSkills.mockResolvedValue(0);
  mockDeleteUserArtifacts.mockResolvedValue(0);
  mockInvalidateCodeEnvironmentConfigCache.mockResolvedValue(undefined);
  mockGetCleanupBlockingJobIdsForUser.mockResolvedValue([]);
  mockGetAgentJob.mockResolvedValue(null);
  mockAbortJob.mockResolvedValue({ success: true });
  mockDrainAgentTriggerDeliveriesForUser.mockResolvedValue();
  mockPrepareAgentTriggerUserPurge.mockResolvedValue();
  mockCancelAgentTriggerUserPurge.mockResolvedValue(true);
  mockPurgeAgentTriggerDeliveriesForUser.mockResolvedValue();
  mockBeginAgentTriggerUserDeletion.mockResolvedValue('acquired');
  mockCancelAgentTriggerUserDeletion.mockResolvedValue(true);
  mockCancelAndDrainSubagentThreads.mockResolvedValue();
  mockQuiesceUserSchedules.mockResolvedValue(true);
  mockDeleteSchedulesByUser.mockResolvedValue();
  mockRevokeUserCodeEnvironmentWorkers.mockResolvedValue(0);
  mockDeletePasskeysByUser.mockResolvedValue();
}

beforeEach(() => {
  jest.clearAllMocks();
  stubDeletionMocks();
});

describe('deleteUserController - session hint', () => {
  it('retires the session hint once sessions are revoked, even when a later cleanup fails', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockDeletePresets.mockRejectedValue(new Error('preset store unavailable'));

    await deleteUserController(req, res);

    expect(mockDeleteAllUserSessions).toHaveBeenCalledWith({ userId: USER_ID });
    expect(clearSessionHintCookie).toHaveBeenCalledWith(res);
    expect(mockDeleteAllUserSessions.mock.invocationCallOrder[0]).toBeLessThan(
      clearSessionHintCookie.mock.invocationCallOrder[0],
    );
    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe('deleteUserController - cleanup after the account is gone', () => {
  it('reports success when removing the queued deliveries fails after the account is deleted', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockPurgeAgentTriggerDeliveriesForUser.mockRejectedValue(new Error('delivery store down'));

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'User deleted' });
    expect(mockCancelAgentTriggerUserPurge).not.toHaveBeenCalled();
  });
});

describe('deleteUserController - 2FA enforcement', () => {
  it('deletes stored files when the DELETE arrives without a body', async () => {
    const files = [{ file_id: 'file-1', filepath: '/uploads/a', source: 'local' }];
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' } };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockGetFiles.mockResolvedValueOnce(files);

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [{ req: fileRequest, files: deleted }] = mockProcessDeleteRequest.mock.calls[0];
    expect(deleted).toBe(files);
    expect(fileRequest.body).toEqual({});
    expect(fileRequest.user).toBe(req.user);
    const [removed] = mockProcessDeleteRequest.mock.invocationCallOrder;
    expect(removed).toBeLessThan(mockDeleteFiles.mock.invocationCallOrder[0]);
    expect(removed).toBeLessThan(mockDeleteConvos.mock.invocationCallOrder[0]);
  });

  it('keeps chats and the account when file preflight blocks erasure', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID }, body: {}, config: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockGetFiles.mockResolvedValueOnce([{ file_id: 'file-1', embedded: true }]);

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockDeleteConvos).not.toHaveBeenCalled();
    expect(mockProcessDeleteRequest).not.toHaveBeenCalled();
    expect(mockDeleteUserById).not.toHaveBeenCalled();
    expect(mockCancelAgentTriggerUserDeletion).toHaveBeenCalled();
  });

  it('names the locked file to its owner and keeps the name out of the log', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID }, body: {}, config: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockGetFiles.mockResolvedValueOnce([
      { file_id: 'file-1', filename: 'private-name.csv', source: 'local' },
    ]);
    mockProcessDeleteRequest.mockResolvedValueOnce({
      deletedFileIds: [],
      failedFileIds: ['file-1'],
      lockedFiles: [{ file_id: 'file-1' }],
    });

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({
      message: 'Something went wrong.',
      code: 'ACCOUNT_FILES_LOCKED',
      count: 1,
      filenames: ['private-name.csv'],
    });
    expect(mockDeleteConvos).not.toHaveBeenCalled();
    expect(mockDeleteUserById).not.toHaveBeenCalled();
    const { logger } = require('@librechat/data-schemas');
    const [, logged] = logger.error.mock.calls.at(-1);
    expect(`${logged.stack}${JSON.stringify({ ...logged })}`).toContain('file-1');
    expect(`${logged.stack}${JSON.stringify({ ...logged })}`).not.toContain('private-name');
  });

  it.each(['reported', 'thrown'])('retains the account on %s failure', async (failure) => {
    const req = { user: { id: USER_ID, _id: USER_ID }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockGetFiles.mockResolvedValueOnce([{ file_id: 'file-1', source: 'local' }]);
    if (failure === 'reported') {
      mockProcessDeleteRequest.mockResolvedValueOnce({
        deletedFileIds: [],
        failedFileIds: ['file-1'],
      });
    } else {
      mockProcessDeleteRequest.mockRejectedValueOnce(new Error('provider down'));
    }
    await deleteUserController(req, res);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(mockDeleteConvos).not.toHaveBeenCalled();
    expect(mockDeleteFiles).not.toHaveBeenCalled();
    expect(mockDeleteUserKey).not.toHaveBeenCalled();
    expect(mockDeleteUserById).not.toHaveBeenCalled();
    expect(mockCancelAgentTriggerUserDeletion).toHaveBeenCalled();
  });

  it('proceeds with deletion when 2FA is not enabled', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'User deleted' });
    expect(mockDeleteMessages).toHaveBeenCalled();
    expect(mockDeleteUserAgents).toHaveBeenCalledWith(USER_ID, expect.any(Function));
    expect(mockDeleteUserPrompts).toHaveBeenCalledWith(USER_ID);
    expect(mockDeleteUserSkills).toHaveBeenCalledWith(USER_ID);
    expect(mockDeleteUserArtifacts).toHaveBeenCalledWith(USER_ID);
    expect(mockInvalidateCodeEnvironmentConfigCache).toHaveBeenCalledWith(undefined);
    expect(mockRevokeUserCodeEnvironmentWorkers).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID }),
    );
    expect(mockDeletePasskeysByUser).toHaveBeenCalledWith(USER_ID);
    expect(mockDeleteAllUserPluginAuths).toHaveBeenCalledWith(USER_ID);
    expect(mockLoseAgentSecretsOfUser).toHaveBeenCalledWith(USER_ID);
    expect(mockDeleteAllSharedLinksWithCleanup).toHaveBeenCalledWith(USER_ID, {
      awaitCleanup: true,
    });
    expect(mockProcessDeleteRequest).not.toHaveBeenCalled();
    expect(mockVerifyOTPOrBackupCode).not.toHaveBeenCalled();
    expect(mockBeginAgentTriggerUserDeletion.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrepareAgentTriggerUserPurge.mock.invocationCallOrder[0],
    );
    expect(mockPrepareAgentTriggerUserPurge.mock.invocationCallOrder[0]).toBeLessThan(
      mockDrainAgentTriggerDeliveriesForUser.mock.invocationCallOrder[0],
    );
    expect(mockDrainAgentTriggerDeliveriesForUser.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteMessages.mock.invocationCallOrder[0],
    );
    expect(mockDeleteMessages.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteUserById.mock.invocationCallOrder[0],
    );
    expect(mockDeleteUserById.mock.invocationCallOrder[0]).toBeLessThan(
      mockRevokeUserCodeEnvironmentWorkers.mock.invocationCallOrder[0],
    );
    expect(mockRevokeUserCodeEnvironmentWorkers.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteUserCodeEnvironments.mock.invocationCallOrder[0],
    );
    expect(mockCancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
    expect(mockCancelAgentTriggerUserPurge).not.toHaveBeenCalled();
  });

  it('logs the deleted account by id and tenant without the email address', async () => {
    const { logger } = require('@librechat/data-schemas');
    logger.info.mockClear();
    const req = {
      user: { id: USER_ID, _id: USER_ID, email: 'a@b.com', tenantId: 'tenant-1' },
      body: {},
    };
    mockGetUserById.mockResolvedValue({
      _id: USER_ID,
      email: 'a@b.com',
      tenantId: 'tenant-1',
      twoFactorEnabled: false,
    });

    await deleteUserController(req, createRes());

    const lines = logger.info.mock.calls.map(([line]) => String(line));
    expect(lines).toContain(`User deleted account. ID: ${USER_ID} Tenant: tenant-1`);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('a@b.com');
  });

  it('aborts active generation jobs before deleting account-owned records', async () => {
    const req = {
      user: { id: USER_ID, _id: USER_ID, email: 'a@b.com', tenantId: 'tenant-1' },
      body: {},
    };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockGetCleanupBlockingJobIdsForUser.mockResolvedValueOnce(['stream-1']);
    mockGetAgentJob.mockResolvedValueOnce({
      metadata: { userId: USER_ID, tenantId: 'tenant-1' },
      createdAt: 123,
    });
    mockAbortJob.mockResolvedValueOnce({ success: true });

    await deleteUserController(req, res);

    expect(mockGetCleanupBlockingJobIdsForUser).toHaveBeenCalledWith(USER_ID, 'tenant-1');
    expect(mockAbortJob).toHaveBeenCalledWith('stream-1', {
      expectedCreatedAt: 123,
      awaitProviderDrain: true,
    });
    expect(mockAbortJob.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteMessages.mock.invocationCallOrder[0],
    );
  });

  it('deletes owner checkpoints before erasing the account after job records expire', async () => {
    const req = {
      user: { id: USER_ID, _id: USER_ID, email: 'a@b.com', tenantId: 'tenant-1' },
      body: {},
      config: { endpoints: { agents: { checkpointer: { ttl: 60 } } } },
    };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });

    await deleteUserController(req, res);

    expect(deleteOwnedAgentCheckpoints).toHaveBeenCalledWith(USER_ID, 'tenant-1', undefined, {
      ttl: 60,
    });
    expect(deleteOwnedAgentCheckpoints.mock.invocationCallOrder[0]).toBeLessThan(
      mockDeleteUserById.mock.invocationCallOrder[0],
    );
  });

  it('preserves code environment records when revocation marking fails after deletion', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({ _id: USER_ID, twoFactorEnabled: false });
    mockRevokeUserCodeEnvironmentWorkers.mockRejectedValueOnce(new Error('worker unavailable'));

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockBeginAgentTriggerUserDeletion).toHaveBeenCalledTimes(1);
    expect(mockDeleteMessages).toHaveBeenCalled();
    expect(mockDeleteUserById).toHaveBeenCalledWith(USER_ID, {
      startedAt: mockBeginAgentTriggerUserDeletion.mock.calls[0][1],
      attemptId: mockBeginAgentTriggerUserDeletion.mock.calls[0][2],
    });
    expect(mockDeleteUserCodeEnvironments).not.toHaveBeenCalled();
    expect(mockCancelAgentTriggerUserPurge).not.toHaveBeenCalled();
    expect(mockCancelAgentTriggerUserDeletion).not.toHaveBeenCalled();
  });

  it('proceeds with deletion when user has no 2FA record', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue(null);
    mockBeginAgentTriggerUserDeletion.mockResolvedValueOnce('missing');

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'User deleted' });
    expect(mockPurgeSubscriptions).toHaveBeenCalledWith(req.user.id);
    expect(mockWithdrawConnections).toHaveBeenCalledWith(req.user.id);
  });

  it('returns error when 2FA is enabled and verification fails with 400', async () => {
    const req = { user: { id: USER_ID, _id: USER_ID }, body: {} };
    const res = createRes();
    mockGetUserById.mockResolvedValue({
      _id: USER_ID,
      twoFactorEnabled: true,
      totpSecret: 'enc-secret',
    });
    mockVerifyOTPOrBackupCode.mockResolvedValue({ verified: false, status: 400 });

    await deleteUserController(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockDeleteMessages).not.toHaveBeenCalled();
  });

  it('returns 401 when 2FA is enabled and invalid TOTP token provided', async () => {
    const existingUser = {
      _id: USER_ID,
      twoFactorEnabled: true,
      totpSecret: 'enc-secret',
    };
    const req = { user: { id: USER_ID, _id: USER_ID }, body: { token: 'wrong' } };
    const res = createRes();
    mockGetUserById.mockResolvedValue(existingUser);
    mockVerifyOTPOrBackupCode.mockResolvedValue({
      verified: false,
      status: 401,
      message: 'Invalid token or backup code',
    });

    await deleteUserController(req, res);

    expect(mockVerifyOTPOrBackupCode).toHaveBeenCalledWith({
      user: existingUser,
      token: 'wrong',
      backupCode: undefined,
    });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ message: 'Invalid token or backup code' });
    expect(mockDeleteMessages).not.toHaveBeenCalled();
  });

  it('returns 401 when 2FA is enabled and invalid backup code provided', async () => {
    const existingUser = {
      _id: USER_ID,
      twoFactorEnabled: true,
      totpSecret: 'enc-secret',
      backupCodes: [],
    };
    const req = { user: { id: USER_ID, _id: USER_ID }, body: { backupCode: 'bad-code' } };
    const res = createRes();
    mockGetUserById.mockResolvedValue(existingUser);
    mockVerifyOTPOrBackupCode.mockResolvedValue({
      verified: false,
      status: 401,
      message: 'Invalid token or backup code',
    });

    await deleteUserController(req, res);

    expect(mockVerifyOTPOrBackupCode).toHaveBeenCalledWith({
      user: existingUser,
      token: undefined,
      backupCode: 'bad-code',
    });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(mockDeleteMessages).not.toHaveBeenCalled();
  });

  it('deletes account when valid TOTP token provided with 2FA enabled', async () => {
    const existingUser = {
      _id: USER_ID,
      twoFactorEnabled: true,
      totpSecret: 'enc-secret',
    };
    const req = {
      user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' },
      body: { token: '123456' },
    };
    const res = createRes();
    mockGetUserById.mockResolvedValue(existingUser);
    mockVerifyOTPOrBackupCode.mockResolvedValue({ verified: true });

    await deleteUserController(req, res);

    expect(mockVerifyOTPOrBackupCode).toHaveBeenCalledWith({
      user: existingUser,
      token: '123456',
      backupCode: undefined,
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'User deleted' });
    expect(mockDeleteMessages).toHaveBeenCalled();
  });

  it('deletes account when valid backup code provided with 2FA enabled', async () => {
    const existingUser = {
      _id: USER_ID,
      twoFactorEnabled: true,
      totpSecret: 'enc-secret',
      backupCodes: [{ codeHash: 'h1', used: false }],
    };
    const req = {
      user: { id: USER_ID, _id: USER_ID, email: 'a@b.com' },
      body: { backupCode: 'valid-code' },
    };
    const res = createRes();
    mockGetUserById.mockResolvedValue(existingUser);
    mockVerifyOTPOrBackupCode.mockResolvedValue({ verified: true });

    await deleteUserController(req, res);

    expect(mockVerifyOTPOrBackupCode).toHaveBeenCalledWith({
      user: existingUser,
      token: undefined,
      backupCode: 'valid-code',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send).toHaveBeenCalledWith({ message: 'User deleted' });
    expect(mockDeleteMessages).toHaveBeenCalled();
  });
});
