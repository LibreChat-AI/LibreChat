#!/usr/bin/env node
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck
const path = require('path');
const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');
const {
  createModels,
  runAsSystem,
  tenantStorage,
  createSubscriptions,
} = require('@librechat/data-schemas');
const { User } = createModels(mongoose);
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const {
  eraseAccountData,
  deleteStoredAvatar,
  getAvatarFileStrategy,
  isRagEnabled,
  createUserDeletionAttempt,
  describeAccountDeletionFailure,
  GenerationJobManager,
  createStreamServices,
  createCompactionRetirement,
  initializeFileStorage,
  openCheckpointDeletion,
  waitForKeyvRedisClient,
  MCPOAuthHandler,
  MCPTokenStorage,
  cleanupMCPServerOAuth,
  revokeUserCodeEnvironmentWorkers,
  deleteAllSharedLinksWithCleanup,
} = require('@librechat/api');
const { CacheKeys } = require('librechat-data-provider');
const { getFlowStateManager } = require('~/config');
const getLogStores = require('~/cache/getLogStores');
const { getAppConfig } = require('~/server/services/Config');
const { processDeleteRequest } = require('~/server/services/Files/process');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');
const agentPictures = require('~/server/services/Files/pictures');
const { invalidateCachedTools } = require('~/server/services/Config/getCachedTools');
const { askQuestion, silentExit } = require('./helpers');
const connect = require('./connect');

const TRIGGER_DRAIN_TIMEOUT_MS = 35_000;
const TRIGGER_DRAIN_POLL_MS = 100;
const { initializeFavorites, closeFavorites, ...methods } = require('~/models');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function gracefulExit(code = 0) {
  try {
    const cleanup = await Promise.allSettled([closeFavorites(), mongoose.disconnect()]);
    if (cleanup.some((result) => result.status === 'rejected')) {
      throw new Error('Persistence cleanup failed');
    }
  } catch (err) {
    console.error('Error disconnecting from MongoDB:', err);
  }
  silentExit(code);
}

(async () => {
  await connect();
  await initializeFavorites(
    await require('~/server/services/Config/loadCustomConfig')(false, { storageSelection: true }),
  );

  const args = process.argv.slice(2);
  let yesCount = 0;
  const filteredArgs = args.filter((arg) => {
    if (arg === '-y') {
      yesCount++;
      return false;
    }
    return true;
  });
  const confirmDelete = yesCount >= 1;
  const confirmTxDelete = yesCount >= 2;

  console.purple('---------------');
  console.purple('Deleting a user and all related data');
  console.purple('---------------');

  // 1) Get email
  let email = filteredArgs[0]?.trim();
  if (!email) {
    email = (await askQuestion('Email:')).trim();
  }

  // 2) Find user
  const user = await User.findOne({ email: email.toLowerCase() });
  if (!user) {
    console.yellow(`No user found with email "${email}"`);
    return gracefulExit(0);
  }

  // 3) Confirm full deletion
  if (!confirmDelete) {
    const confirmAll = await askQuestion(
      `Really delete user ${user.email} (${user._id}) and ALL their data? (y/N)`,
    );
    if (confirmAll.toLowerCase() !== 'y') {
      console.yellow('Aborted.');
      return gracefulExit(0);
    }
  }

  // 4) Ask specifically about transactions
  let deleteTx = confirmTxDelete;
  if (!confirmTxDelete) {
    const confirmTx = await askQuestion('Also delete all transaction history for this user? (y/N)');
    deleteTx = confirmTx.toLowerCase() === 'y';
  }

  const uid = user._id.toString();

  // The CLI can coordinate live generation aborts only through the shared
  // Redis stream store. Without it, require an explicit offline assertion.
  let streamServices;
  try {
    await waitForKeyvRedisClient();
    streamServices = createStreamServices();
  } catch (error) {
    console.yellow(
      `Shared Redis generation coordination is unreachable: ${error instanceof Error ? error.message : String(error)}`,
    );
    streamServices = createStreamServices({ useRedis: false });
  }
  const hasSharedGenerationStore = streamServices.isRedis;
  let allProcessesStopped = false;
  if (!hasSharedGenerationStore) {
    const confirmOffline = await askQuestion(
      'Shared Redis generation coordination is unavailable. Confirm ALL LibreChat app, worker, and other deletion CLI processes are stopped before continuing. (y/N)',
    );
    if (confirmOffline.toLowerCase() !== 'y') {
      console.yellow('Aborted. Stop every LibreChat process or enable Redis stream coordination.');
      return gracefulExit(1);
    }
    allProcessesStopped = true;
  } else {
    GenerationJobManager.configure({
      ...streamServices,
      cleanupOnComplete: false,
      retireCompaction: createCompactionRetirement(methods),
    });
    GenerationJobManager.initialize();
  }

  let deletionFence;
  let scheduleSuspensionToken;
  let userDeleted = false;
  const deletionAttempt = createUserDeletionAttempt();

  try {
    deletionFence = new Date();
    let fenceState = await runAsSystem(() =>
      methods.beginAgentTriggerUserDeletion(uid, deletionFence, deletionAttempt.id),
    );
    if (fenceState === 'in_progress') {
      deletionFence = undefined;
      if (!allProcessesStopped) {
        const confirmRecovery = await askQuestion(
          'An account-deletion fence already exists. Confirm ALL LibreChat app, worker, and other deletion CLI processes are stopped to recover it only if stale. (y/N)',
        );
        if (confirmRecovery.toLowerCase() !== 'y') {
          throw new Error('Account deletion is already in progress');
        }
        allProcessesStopped = true;
      }

      const recoveredAt = new Date();
      fenceState = await runAsSystem(() =>
        methods.recoverStaleAgentTriggerUserDeletion(uid, recoveredAt, deletionAttempt.id),
      );
      if (fenceState !== 'acquired') {
        throw new Error(
          fenceState === 'missing'
            ? 'User disappeared before stale-fence recovery'
            : 'Account deletion is active or its fence is not stale enough to recover',
        );
      }
      deletionFence = recoveredAt;
      await runAsSystem(() => deletionAttempt.adopt(uid, recoveredAt, methods));
    }
    if (fenceState === 'missing') {
      deletionFence = undefined;
    }

    if (deletionFence != null) {
      await runAsSystem(() =>
        methods.prepareAgentTriggerUserPurge(uid, deletionFence, user.tenantId),
      );
      // Reversible, token-fenced suspension (the same protocol the HTTP controller uses):
      // an attempt that does not commit restores exactly these rows in the finally block,
      // rather than leaving a surviving account with disabled, erasure-eligible schedules.
      scheduleSuspensionToken = randomUUID();
      await runAsSystem(() =>
        methods.suspendUserSchedulesForDeletion(uid, scheduleSuspensionToken),
      );
      if (hasSharedGenerationStore) {
        const deadline = Date.now() + TRIGGER_DRAIN_TIMEOUT_MS;
        while (
          (await runAsSystem(() =>
            methods.countActiveAgentTriggerDeliveriesByUser(uid, new Date()),
          )) > 0
        ) {
          if (Date.now() >= deadline) {
            throw new Error('Timed out draining active agent trigger deliveries');
          }
          await delay(TRIGGER_DRAIN_POLL_MS);
        }
      }
    }

    if (hasSharedGenerationStore) {
      const cleanupBlockingAgentRuns = await GenerationJobManager.getCleanupBlockingJobIdsForUser(
        uid,
        user.tenantId,
      );
      await Promise.all(
        cleanupBlockingAgentRuns.map((streamId) =>
          GenerationJobManager.abortJob(streamId, { awaitProviderDrain: true }),
        ),
      );
    }

    const deletionAppConfig = await getAppConfig({ baseOnly: true });

    // 5) Erase account-owned data through the same cascade as account self-deletion
    const userAppConfig = await getAppConfig({
      role: user.role,
      userId: uid,
      tenantId: user.tenantId,
      failClosed: true,
    });
    initializeFileStorage(userAppConfig);
    const fileRequest = {
      user: { id: uid, _id: user._id, role: user.role, tenantId: user.tenantId },
      body: {},
      config: userAppConfig,
    };
    /** ID-keyed cleanup (file metadata, MCP lookups) stays in the deleted user's tenant. */
    const runInUserTenant = (operation) =>
      user.tenantId
        ? tenantStorage.run({ tenantId: user.tenantId, userId: uid }, operation)
        : operation();
    await runAsSystem(() =>
      eraseAccountData(
        {
          userId: uid,
          deletionAttemptId: deletionAttempt.id,
          tenantId: user.tenantId,
          checkpointer: userAppConfig?.endpoints?.agents?.checkpointer,
          fileConfig: userAppConfig?.fileConfig,
          ragEnabled: isRagEnabled(process.env.RAG_API_URL),
          keepTransactions: !deleteTx,
        },
        {
          ...methods,
          openCheckpointDeletion,
          deleteSharedLinks: (id) => deleteAllSharedLinksWithCleanup(id, { awaitCleanup: true }),
          deleteSubscriptions: (id) => createSubscriptions(mongoose).purge(id),
          withdrawTokenConnections: (id) =>
            require('~/server/services/Events/tokens').removal.erase(id),
          deleteStoredFiles: (files) =>
            runInUserTenant(async () => processDeleteRequest({ req: fileRequest, files })),
          deleteUserAgents: (id) =>
            methods.deleteUserAgents(id, agentPictures.clean(userAppConfig)),
          deleteAvatar: () =>
            runInUserTenant(async () =>
              deleteStoredAvatar({
                previous: user.avatar,
                user: { id: uid, tenantId: user.tenantId },
                config: userAppConfig,
                strategy: getAvatarFileStrategy(userAppConfig, process.env.CDN_PROVIDER),
                getDeleter: (source) => getStrategyFunctions(source).deleteFile,
              }),
            ),
          /** Server names are unique per tenant, so these lookups stay in the deleted user's tenant. */
          findMCPServerOAuthTokenUserIds: (serverName, tenantId) =>
            runInUserTenant(async () =>
              methods.findMCPServerOAuthTokenUserIds(serverName, tenantId),
            ),
          findMCPServerViewerEntries: (serverId) =>
            runInUserTenant(async () => methods.findMCPServerViewerEntries(serverId)),
          findMCPServerViewerUserIds: (entries) =>
            runInUserTenant(async () => methods.findMCPServerViewerUserIds(entries)),
          /** A config override is read and written only inside its own tenant. */
          deleteConfig: (principalType, principalId) =>
            runInUserTenant(async () => methods.deleteConfig(principalType, principalId)),
          invalidateMCPServerTools: (serverName) =>
            invalidateCachedTools({ userId: uid, serverName }),
          /** The CLI has no MCP registry or live connections, so shared users get local token and cache cleanup. */
          mcpOAuth: {
            getUserPrincipals: (candidateId) => methods.getUserPrincipals({ userId: candidateId }),
            /** Looked up by its unique object id, so a server stamped before tenancy is still found. */
            getServerConfig: async (_serverName, serverId) =>
              (await methods.findMCPServerByObjectId(serverId))?.config,
            resolveAllowlists: (candidateId) =>
              runInUserTenant(async () => {
                const candidate = await methods.getUserById(candidateId, 'role');
                const candidateConfig = await getAppConfig({
                  role: candidate?.role,
                  userId: candidateId,
                  tenantId: user.tenantId,
                });
                return {
                  allowedDomains: candidateConfig?.mcpSettings?.allowedDomains,
                  allowedAddresses: candidateConfig?.mcpSettings?.allowedAddresses,
                };
              }),
            invalidateUserTools: (candidateId, serverName) =>
              runInUserTenant(async () =>
                invalidateCachedTools({ userId: candidateId, serverName }),
              ),
            uninstallOAuthMCP: (candidateId, pluginKey, cleanupConfig, serverConfig, teardown) =>
              runInUserTenant(async () =>
                cleanupMCPServerOAuth({
                  userId: candidateId,
                  pluginKey,
                  appConfig: cleanupConfig,
                  serverConfigOverride: serverConfig,
                  teardown,
                  dependencies: {
                    flowManager: getFlowStateManager(getLogStores(CacheKeys.FLOWS)),
                    oauthHandler: MCPOAuthHandler,
                    tokenStorage: MCPTokenStorage,
                    findToken: methods.findToken,
                    deleteTokens: methods.deleteTokens,
                    getServerConfig: async () => undefined,
                    isRegisteredOAuthServer: async () => false,
                  },
                }),
              ),
          },
        },
      ),
    );

    // 6) Finally delete the user document itself
    const deletedUser = await deletionAttempt.commit(() =>
      runAsSystem(() =>
        methods.deleteUserById(uid, {
          startedAt: deletionFence,
          attemptId: deletionAttempt.id,
        }),
      ),
    );
    if (deletedUser.deletedCount !== 1) {
      throw new Error('User disappeared before account deletion could commit');
    }
    userDeleted = true;
    let codeEnvironmentCleanupSafe = true;
    try {
      await revokeUserCodeEnvironmentWorkers({
        mongoose,
        userId: uid,
        appConfig: deletionAppConfig,
      });
    } catch (error) {
      codeEnvironmentCleanupSafe = false;
      console.error('Failed to revoke code environment workers after account deletion:', error);
    }
    if (codeEnvironmentCleanupSafe) {
      await runAsSystem(() => methods.deleteUserCodeEnvironments(uid)).catch((error) =>
        console.error('Failed to delete code environment records after account deletion:', error),
      );
    }
    /* The account is gone; a server's purge recovery finishes what is left. */
    await runAsSystem(() => methods.deleteAgentTriggerDeliveriesByUser(uid)).catch((error) =>
      console.error('Failed to purge trigger deliveries after account deletion:', error),
    );
  } finally {
    // RESTORE BEFORE RELEASING THE FENCE. While the user-deletion fence is still armed, new
    // schedule writes/claims are refused, so this restore cannot race an owner PATCH nor be
    // superseded by a second deletion attempt re-suspending these rows under a new token.
    if (scheduleSuspensionToken != null && !userDeleted) {
      // Retried inside the method; the fence is still released below on purpose, since
      // retaining it would block the retry that is the convergence path. Print the token
      // so a restore that never converges stays recoverable by hand.
      await runAsSystem(() =>
        methods.restoreUserSchedulesFromDeletion(uid, scheduleSuspensionToken),
      ).catch((error) =>
        console.error(
          `Failed to restore suspended schedules; they remain disabled for user ${uid} under suspension token ${scheduleSuspensionToken}:`,
          error,
        ),
      );
    }
    if (deletionFence != null && !userDeleted) {
      await runAsSystem(() => methods.cancelAgentTriggerUserPurge(uid, deletionFence)).catch(
        (error) => console.error('Failed to disarm trigger purge recovery:', error),
      );
      await runAsSystem(() =>
        deletionAttempt.cancel(
          { userId: uid, startedAt: deletionFence, deletionAttemptId: deletionAttempt.id },
          methods,
        ),
      ).catch((error) => console.error('Failed to release account-deletion fence:', error));
    }
    if (hasSharedGenerationStore) {
      await GenerationJobManager.destroy().catch((error) =>
        console.error('Failed to close generation coordination:', error),
      );
    }
  }

  console.green(`✔ Successfully deleted user ${email} and all associated data.`);
  if (!deleteTx) {
    console.yellow('⚠️ Transaction history was retained.');
  }

  return gracefulExit(0);
})().catch(async (error) => {
  console.error(describeAccountDeletionFailure(error));
  await gracefulExit(1);
});
