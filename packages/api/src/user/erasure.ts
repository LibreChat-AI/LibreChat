import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { logger, tenantStorage, UserNotDeletedError } from '@librechat/data-schemas';
import { FileSources, getCodeEnvRefs, PrincipalType } from 'librechat-data-provider';
import type { TCheckpointerConfig, TFileConfig, MCPOptions, TFile } from 'librechat-data-provider';
import type { AllMethods, FileClaims, IMongoFile } from '@librechat/data-schemas';
import type {
  OAuthAclSubject,
  MCPOAuthRetainedFence,
  MCPOAuthTeardownOptions,
} from '../mcp/oauth/cleanup';
import type { CheckpointDeletion } from '~/agents/checkpoints/deletion';
import type { FinalizedDeletion } from '../files/finalize';
import type { KeptFile } from './files';
import {
  cleanupDeletedMCPServerOAuthUsers,
  prepareMCPServerOAuthDeletion,
} from '../mcp/oauth/cleanup';
import { assertRetainedFileCleanup, assertVectorOwnership } from '../files/eligibility';
import { describeFileLock } from '../files/locks';
import { AccountFilesError } from './files';

type ErasureMethods = Pick<
  AllMethods,
  | 'deleteConvos'
  | 'deleteMessages'
  | 'deleteAllUserSessions'
  | 'deletePasskeysByUser'
  | 'deleteTransactions'
  | 'deleteUserKey'
  | 'deleteBalances'
  | 'deletePresets'
  | 'deleteAllUserPluginAuths'
  | 'loseAgentSecretsOfUser'
  | 'getFiles'
  | 'deleteFiles'
  | 'deleteToolCalls'
  | 'deleteUserAgents'
  | 'deleteLegacyAssistants'
  | 'deleteHandoffs'
  | 'deleteAllAgentApiKeys'
  | 'deleteAllAgentKeyRuns'
  | 'deleteConfig'
  | 'deleteConversationTags'
  | 'deleteAllUserMemories'
  | 'deleteUserPrompts'
  | 'deleteUserSkills'
  | 'scrubSkillRevisionUser'
  | 'deleteUserArtifacts'
  | 'findUserErasableMCPServers'
  | 'deleteMCPServersWithAcl'
  | 'findMCPServerOAuthTokenUserIds'
  | 'findMCPServerViewerEntries'
  | 'findMCPServerViewerUserIds'
  | 'deleteActions'
  | 'deleteTokens'
  | 'deleteUserIntegrationAccounts'
  | 'removeUserFromAllGroups'
  | 'deleteAclEntries'
  | 'deleteSchedulesByUser'
  | 'deleteUserChatProjects'
  | 'deleteUserToolFavorites'
  | 'cancelUserToolFavoriteDeletion'
  | 'deleteRefreshTokenBridges'
  | 'deleteAllAgentQueuedTurnsForUser'
  | 'deleteGrantsForPrincipal'
  | 'deleteUserSkillUploadIntents'
>;

type OpenCheckpointDeletion = (
  userId: string,
  tenantId: string | undefined,
  rootConversationId: string | undefined,
  cfg?: TCheckpointerConfig,
) => Promise<CheckpointDeletion>;

/** @deprecated Use AccountErasureDeps with eraseAccountData. */
export interface UserErasureDeps extends ErasureMethods {
  openCheckpointDeletion: OpenCheckpointDeletion;
  deleteSharedLinks: (userId: string) => Promise<unknown>;
  /** Removes the user's event subscriptions, and with them the grants they hold. */
  deleteSubscriptions: (userId: string) => Promise<unknown>;
  /**
   * Withdraws the event connections made with the user's own token, shared or not. Connections
   * that belong to the tenant, such as app installations, stay.
   */
  withdrawTokenConnections: (userId: string) => Promise<unknown>;
  /** Removes stored file objects (local disk, S3, Firebase, vector store) before their metadata. */
  deleteStoredFiles: (files: IMongoFile[]) => Promise<FinalizedDeletion>;
  /** Runtime cleanup for a removed MCP server; each hook is best effort. */
  invalidateMCPServerTools?: (serverName: string) => Promise<unknown>;
  disconnectMCPServer?: (serverName: string) => Promise<unknown>;
  /**
   * Cleans OAuth credentials, cached catalogs and connections of every user a removed MCP server
   * was shared with. Omitted when the host has no OAuth runtime; the owner hooks above still run.
   */
  mcpOAuth?: MCPOAuthErasureHooks;
  /** Runs once the user's sessions are revoked, before the rest of the cascade can fail. */
  onSessionsDeleted?: () => void;
  eraseOwnerListings?: (userId: string, attempts?: number) => Promise<unknown>;
  /** Marketplace install rows of the user, with their listings' install counts. */
  deleteUserInstalls?: (userId: string) => Promise<unknown>;
  /** Removes the account's stored avatar file, which no file record names; never throws. */
  deleteAvatar?: () => Promise<void>;
}

/** The stored-file fields deletion reads, without the document members of the persisted model. */
export interface ErasureFile {
  file_id: string;
  filepath: string;
  filename: string;
  source: string;
  type: string;
  bytes: number;
  embedded?: boolean;
  embeddingOwnersComplete?: boolean;
  embeddingOwnersTrackedAt?: Date | string;
  metadata?: TFile['metadata'];
  temp_file_id?: string;
  /** Uploads that still hold the file; without it a lock only shows once deletion is tried. */
  storageOperations?: FileClaims['storageOperations'];
}

type DeleteUserRecords = (userId: string) => Promise<unknown>;
type UserFilter = { user: string };

interface ErasureOwnership {
  deleteQueuedTurnsForUser: DeleteUserRecords;
  deleteBalancesForUser: DeleteUserRecords;
  deleteAllAgentApiKeys: DeleteUserRecords;
  deleteAclEntriesForUser: DeleteUserRecords;
}

interface ErasureCascade<File extends { file_id: string }> {
  deleteConvos(
    userId: string,
    filter: Record<string, never>,
    options: { allowEmpty: boolean; beforeDelete(ids: string[]): Promise<void> },
  ): Promise<unknown>;
  deleteUserChatProjects: DeleteUserRecords;
  deleteMessages(filter: UserFilter): Promise<unknown>;
  getFiles(
    filter: UserFilter,
    sort: undefined,
    select: undefined,
    limit: undefined,
    options: { includeTrashed: true },
  ): Promise<File[] | null>;
  deleteStoredFiles(files: File[]): Promise<FinalizedDeletion>;
  deleteFiles(
    ids: string[],
    user: undefined,
    options: { files: File[]; userId: string },
  ): Promise<unknown>;
  deleteAllUserSessions(filter: { userId: string }): Promise<unknown>;
  deleteRefreshTokenBridges(filter: { userId: string; tenantId?: string }): Promise<unknown>;
  deletePasskeysByUser: DeleteUserRecords;
  deleteUserKey(filter: { userId: string; all: true }): Promise<unknown>;
  deleteTransactions(filter: UserFilter): Promise<unknown>;
  deletePresets: DeleteUserRecords;
  deleteAllUserPluginAuths: DeleteUserRecords;
  /** Deletes the keys the user saved for agents, also for those that stay with other owners. */
  loseAgentSecretsOfUser: DeleteUserRecords;
  deleteToolCalls: DeleteUserRecords;
  deleteConversationTags(filter: UserFilter): Promise<unknown>;
  deleteUserToolFavorites(userId: string, deletionAttemptId?: string): Promise<unknown>;
  deleteAllUserMemories: DeleteUserRecords;
  deleteSharedLinks: DeleteUserRecords;
  deleteUserAgents: DeleteUserRecords;
  deleteLegacyAssistants: DeleteUserRecords;
  deleteHandoffs: DeleteUserRecords;
  deleteAllAgentKeyRuns: DeleteUserRecords;
  /** Removes the user's own config override; other principals' documents stay. */
  deleteConfig(principalType: PrincipalType, principalId: string): Promise<unknown>;
  /** Marketplace listings the user owns are removed and their reports deleted; installs keep working. */
  eraseOwnerListings?: (userId: string, attempts?: number) => Promise<unknown>;
  /** Marketplace install rows of the user, with their listings' install counts. */
  deleteUserInstalls?: DeleteUserRecords;
  deleteUserPrompts: DeleteUserRecords;
  deleteUserSkills: DeleteUserRecords;
  /** Removes the author's upload records, without orphaning a blob that only a record names. */
  deleteUserSkillUploadIntents: DeleteUserRecords;
  /** Removes the grants of one principal in one tenant scope; other principals' grants stay. */
  deleteGrantsForPrincipal(
    principalType: PrincipalType,
    principalId: string,
    options: { tenantId?: string },
  ): Promise<unknown>;
  /** Unsets the user on skill revisions of skills that outlive them; the rest go with their skill. */
  scrubSkillRevisionUser: DeleteUserRecords;
  deleteUserArtifacts: DeleteUserRecords;
  deleteActions(filter: UserFilter): Promise<unknown>;
  deleteTokens(filter: { userId: string }): Promise<unknown>;
  deleteUserIntegrationAccounts?(userId: string, tenantId?: string): Promise<unknown>;
  /** `tenantId` evicts the member's tenant-scoped group cache key outside its tenant context. */
  removeUserFromAllGroups(userId: string, tenantId?: string): Promise<unknown>;
  deleteSchedulesByUser: DeleteUserRecords;
  deleteSubscriptions: DeleteUserRecords;
  withdrawTokenConnections: DeleteUserRecords;
  onSessionsDeleted?: () => void;
  /** Removes the account's stored avatar file, which no file record names; never throws. */
  deleteAvatar?: () => Promise<void>;
  openCheckpointDeletion: OpenCheckpointDeletion;
  findUserErasableMCPServers(userId: string): Promise<{ id: string; serverName: string }[]>;
  deleteMCPServersWithAcl(ids: string[]): Promise<unknown>;
  findMCPServerOAuthTokenUserIds(serverName: string, tenantId?: string): Promise<string[]>;
  findMCPServerViewerEntries(id: string): Promise<OAuthAclSubject[]>;
  findMCPServerViewerUserIds(entries: OAuthAclSubject[]): Promise<string[]>;
  invalidateMCPServerTools?: (serverName: string) => Promise<unknown>;
  disconnectMCPServer?: (serverName: string) => Promise<unknown>;
  mcpOAuth?: MCPOAuthErasureHooks;
}

/** Storage-independent dependencies for account erasure. */
export type AccountErasureDeps<File extends ErasureFile = ErasureFile> = ErasureCascade<File> &
  ErasureOwnership;

export interface MCPOAuthErasureHooks {
  /** Config of the server before it is removed, so stored tokens can still be revoked. */
  getServerConfig?: (serverName: string, serverId: string) => Promise<MCPOptions | undefined>;
  getUserPrincipals: (userId: string) => Promise<OAuthAclSubject[]>;
  resolveAllowlists: (
    userId: string,
  ) => Promise<{ allowedDomains?: string[] | null; allowedAddresses?: string[] | null }>;
  /** Bumps the user's cached catalog generation for the server so loaded tools stop working. */
  invalidateUserTools?: (userId: string, serverName: string) => Promise<unknown>;
  /** Closes the user's live connection to the server, where the host holds connections. */
  disconnectUser?: (userId: string, serverName: string) => Promise<unknown>;
  uninstallOAuthMCP: (
    userId: string,
    pluginKey: string,
    appConfig: {
      mcpSettings?: { allowedDomains?: string[] | null; allowedAddresses?: string[] | null };
    },
    serverConfig?: MCPOptions,
    teardown?: MCPOAuthTeardownOptions,
  ) => Promise<void>;
}

export interface UserErasureParams {
  userId: string;
  tenantId?: string;
  checkpointer?: TCheckpointerConfig;
  reportRecountAttempts?: number;
  /** Whether the caller’s stored-file adapter has vector cleanup configured. */
  ragEnabled?: boolean;
  fileConfig?: Pick<
    TFileConfig,
    'retainedFileCleanup' | 'vectorOwnershipTrackingStart' | 'vectorUploadSettleHours'
  >;
  /** UUID owned by this deletion attempt, distinct from the Mongo ownership timestamp. */
  deletionAttemptId?: string;
  /** Operator option to keep the transaction ledger; account self-deletion always erases it. */
  keepTransactions?: boolean;
}

type UserDeletionCancellationParams = {
  userId: string;
  startedAt: Date;
  deletionAttemptId?: string;
};
type UserDeletionCancellationDeps = Pick<
  AllMethods,
  | 'isAgentTriggerUserDeletionOwner'
  | 'cancelAgentTriggerUserDeletion'
  | 'cancelUserToolFavoriteDeletion'
>;

export interface UserDeletionAttempt {
  readonly id: string;
  adopt(
    userId: string,
    startedAt: Date,
    deps: Pick<AllMethods, 'getAgentTriggerUserDeletionAttemptId'>,
  ): Promise<void>;
  commit<T>(operation: () => Promise<T>): Promise<T>;
  cancel(params: UserDeletionCancellationParams, deps: UserDeletionCancellationDeps): Promise<void>;
}

/** The account is already gone, so a failed purge is logged rather than answered: the trigger
 *  service wakes its purge recovery, which finishes what is left. */
export async function purgeDeletedUserDeliveries(
  userId: string,
  purge: (userId: string) => Promise<unknown>,
): Promise<void> {
  try {
    await purge(userId);
  } catch (error) {
    logger.error('[purgeDeletedUserDeliveries] Failed to purge trigger deliveries', userId, error);
  }
}

/** A started user delete may still commit after an error or a lost acknowledgement, unless the
 *  error says the user was not removed. */
export function createUserDeletionAttempt(): UserDeletionAttempt {
  let commitStarted = false;
  let identityKnown = true;
  let attemptId: string = randomUUID();
  return {
    get id() {
      return attemptId;
    },
    async adopt(userId, startedAt, deps) {
      identityKnown = false;
      const stored = await deps.getAgentTriggerUserDeletionAttemptId(userId, startedAt);
      if (stored === null) throw new Error('User deletion attempt identity unavailable');
      attemptId = stored;
      identityKnown = true;
    },
    async commit<T>(operation: () => Promise<T>): Promise<T> {
      commitStarted = true;
      try {
        return await operation();
      } catch (error) {
        if (error instanceof UserNotDeletedError) commitStarted = false;
        throw error;
      }
    },
    async cancel(params, deps) {
      if (!commitStarted && identityKnown) await cancelUserDataDeletion(params, deps);
    },
  };
}

/** Keep Mongo ownership retryable until this attempt's favorites fence is released. */
export async function cancelUserDataDeletion(
  params: UserDeletionCancellationParams,
  deps: UserDeletionCancellationDeps,
): Promise<void> {
  const { userId, startedAt, deletionAttemptId } = params;
  if (deletionAttemptId !== undefined && deps.cancelUserToolFavoriteDeletion) {
    if ((await deps.isAgentTriggerUserDeletionOwner(userId, startedAt, deletionAttemptId)) !== true)
      return;
    await deps.cancelUserToolFavoriteDeletion(userId, deletionAttemptId);
  }
  if (deletionAttemptId === undefined) await deps.cancelAgentTriggerUserDeletion(userId, startedAt);
  else await deps.cancelAgentTriggerUserDeletion(userId, startedAt, deletionAttemptId);
}

type CleanupDeps = Pick<
  AccountErasureDeps,
  | 'findUserErasableMCPServers'
  | 'deleteMCPServersWithAcl'
  | 'invalidateMCPServerTools'
  | 'disconnectMCPServer'
  | 'findMCPServerOAuthTokenUserIds'
  | 'findMCPServerViewerEntries'
  | 'findMCPServerViewerUserIds'
  | 'mcpOAuth'
>;

export type MCPServerCleanupDeps = Pick<UserErasureDeps, keyof CleanupDeps>;

/**
 * Deletes MCP servers solely owned by the user, plus legacy (pre-ACL) servers that only carry
 * the author field, and their ACL entries. Servers with other owners are left intact; the
 * user's own principal ACL entries are removed separately by the cascade. Runtime hooks are
 * best effort; a database failure propagates so the caller keeps the account and can retry.
 */
export async function deleteUserMCPServers(
  userId: string,
  deps: CleanupDeps,
  tenantId?: string,
): Promise<void> {
  const servers = await deps.findUserErasableMCPServers(userId);
  if (servers.length === 0) {
    return;
  }

  await Promise.allSettled(
    servers.map(async ({ serverName }) => {
      if (!serverName) {
        return;
      }
      try {
        await deps.invalidateMCPServerTools?.(serverName);
      } catch (error) {
        logger.warn(`[eraseUserData] Failed to invalidate tools for ${serverName}`, error);
      } finally {
        try {
          await deps.disconnectMCPServer?.(serverName);
        } catch (error) {
          logger.warn(`[eraseUserData] Failed to disconnect ${serverName}`, error);
        }
      }
    }),
  );

  const oauth = deps.mcpOAuth;
  const named = servers.filter((server) => server.serverName);
  /** Shared users are discovered from the ACLs and tokens, which the delete removes. */
  const prepared = oauth
    ? await Promise.all(
        named.map(async ({ id, serverName }) => ({
          serverName,
          serverConfig: await oauth.getServerConfig?.(serverName, id),
          snapshot: await prepareMCPServerOAuthDeletion({
            getTokenUserIds: () => deps.findMCPServerOAuthTokenUserIds(serverName, tenantId),
            getAclEntries: () => deps.findMCPServerViewerEntries(id),
            getViewerUserIds: deps.findMCPServerViewerUserIds,
          }),
        })),
      )
    : [];

  /** Each user's OAuth fence stays held until the delete commits, so no authorization or refresh
   * can persist credentials between the cleanup and the removal of the retry anchor. */
  const fences: MCPOAuthRetainedFence[] = [];
  const cleanupSharedUsers = async (removed: typeof prepared): Promise<number> => {
    if (!oauth) {
      return 0;
    }
    const results = await Promise.allSettled(
      removed.map(({ serverName, serverConfig, snapshot }) =>
        cleanupDeletedMCPServerOAuthUsers({
          ownerUserId: userId,
          serverName,
          serverConfig,
          snapshot,
          getTokenUserIds: () => deps.findMCPServerOAuthTokenUserIds(serverName, tenantId),
          getUserPrincipals: oauth.getUserPrincipals,
          resolveAllowlists: oauth.resolveAllowlists,
          fenceAndDisconnectUser: async (candidateId) => {
            await oauth.invalidateUserTools?.(candidateId, serverName);
            await oauth.disconnectUser?.(candidateId, serverName);
          },
          uninstallOAuthMCP: oauth.uninstallOAuthMCP,
          strictRevocation: true,
          retainFence: (fence) => fences.push(fence),
        }),
      ),
    );
    let failures = 0;
    results.forEach((result, index) => {
      if (result.status === 'rejected') {
        failures++;
        logger.error(`[eraseUserData] MCP OAuth cleanup failed for user ${userId}`, result.reason);
        return;
      }
      /** Local state is gone; the operator needs to know which provider grants may remain. */
      for (const refusal of result.value) {
        logger.error(
          `[eraseUserData] OAuth provider for MCP server ${removed[index].serverName} did not revoke the ${refusal.tokenTypes.join(' and ')} token of user ${refusal.userId}; the external grant may remain valid`,
        );
      }
    });
    return failures;
  };

  try {
    /** The server and its ACLs are the retry anchors, so they outlive a failed teardown. */
    if ((await cleanupSharedUsers(prepared)) > 0) {
      throw new Error('MCP OAuth cleanup failed for users of a server being removed');
    }
    /** A large teardown can outlive a lease; one that lapsed may have let a writer through. */
    const renewed = await Promise.all(fences.map((fence) => fence.renew()));
    if (renewed.includes(false)) {
      throw new Error('An MCP OAuth teardown fence lapsed before the server was removed');
    }
    await deps.deleteMCPServersWithAcl(servers.map((s) => s.id));
  } finally {
    const releases = await Promise.allSettled(fences.map((fence) => fence.release()));
    for (const result of releases) {
      if (result.status === 'rejected') {
        logger.warn('[eraseUserData] Failed to release an MCP OAuth teardown fence', result.reason);
      }
    }
  }
}

/**
 * Waits for independent deletes to settle, then rethrows the first failure in declaration
 * order, so a failed step aborts the erasure with the same error as when they ran one by one.
 */
async function settleInOrder(steps: Array<Promise<unknown> | undefined>): Promise<void> {
  const results = await Promise.allSettled(steps);
  for (const result of results) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
}

/**
 * The user-owned data cascade shared by account self-deletion and the operator CLI.
 *
 * Callers own everything around it: deletion fences, schedule suspension, generation aborts,
 * the final user document delete, and code environment cleanup after that commit. The cascade
 * is idempotent, so a failed attempt can be retried after the caller restores its fences.
 */
export function eraseAccountData<File extends ErasureFile>(
  params: UserErasureParams,
  deps: AccountErasureDeps<File>,
): Promise<void> {
  return runErasure(params, deps, deps);
}

/** @deprecated Use eraseAccountData with plain storage dependencies. */
export async function eraseUserData(
  params: UserErasureParams,
  deps: UserErasureDeps,
): Promise<void> {
  const id = new mongoose.Types.ObjectId(params.userId);
  return runErasure<IMongoFile>(params, deps, {
    deleteQueuedTurnsForUser: () => deps.deleteAllAgentQueuedTurnsForUser({ user: id }),
    deleteBalancesForUser: () => deps.deleteBalances({ user: id }),
    deleteAllAgentApiKeys: () => deps.deleteAllAgentApiKeys(id),
    deleteAclEntriesForUser: () => deps.deleteAclEntries({ principalId: id }),
  });
}

type ErasureSnapshot = Pick<
  ErasureFile,
  | 'file_id'
  | 'filename'
  | 'source'
  | 'embedded'
  | 'embeddingOwnersComplete'
  | 'embeddingOwnersTrackedAt'
  | 'metadata'
  | 'storageOperations'
> & { _id?: { toString(): string }; tenantId?: string | null };

function preflightFiles(
  userId: string,
  files: ErasureSnapshot[],
  { fileConfig: config, ragEnabled }: UserErasureParams,
): void {
  const kept: KeptFile[] = [];
  const blocked: Array<{
    recordId?: string;
    fileId: string;
    tenantId: string | null;
    reason: string;
  }> = [];
  for (const file of files) {
    if (file.source === FileSources.text) continue;
    const lock = describeFileLock(file, config?.vectorUploadSettleHours);
    if (lock) {
      kept.push({ ...lock, filename: file.filename, locked: true });
      continue;
    }
    try {
      assertRetainedFileCleanup(
        file.embedded,
        getCodeEnvRefs(file.metadata).length > 0,
        config?.retainedFileCleanup,
      );
      if (file.embedded === true) {
        if (!ragEnabled) throw new Error('RAG API is not configured');
        assertVectorOwnership(file, config?.vectorOwnershipTrackingStart);
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      blocked.push({
        recordId: file._id?.toString(),
        fileId: file.file_id,
        tenantId: file.tenantId ?? null,
        reason: error.message,
      });
      kept.push({ file_id: file.file_id, filename: file.filename, locked: false });
    }
  }
  if (blocked.length > 0) {
    logger.warn('[eraseAccountData] Stored file cleanup blocked before erasure', {
      userId,
      blocked,
    });
  }
  if (kept.length > 0) throw new AccountFilesError(kept);
}

/**
 * Removes the account's files with their stored bytes. Nothing else is touched, so a file that
 * cannot be removed leaves the rest of the account as it was.
 */
async function eraseFiles<File extends ErasureSnapshot>(
  params: UserErasureParams,
  deps: Pick<ErasureCascade<File>, 'getFiles' | 'deleteStoredFiles' | 'deleteFiles'>,
): Promise<void> {
  const { userId } = params;
  const files =
    (await deps.getFiles({ user: userId }, undefined, undefined, undefined, {
      includeTrashed: true,
    })) ?? [];
  if (files.length === 0) return;
  preflightFiles(userId, files, params);
  const outcome = await deps.deleteStoredFiles(files);
  const deleted = new Set(outcome.deletedFileIds);
  const failed = new Set(outcome.failedFileIds);
  const locks = new Map(outcome.lockedFiles?.map((lock) => [lock.file_id, lock]));
  const kept = files.filter(({ file_id }) => failed.has(file_id) || !deleted.has(file_id));
  if (kept.length > 0) {
    throw new AccountFilesError(
      kept.map(({ file_id, filename }) => ({
        file_id,
        filename,
        locked: locks.has(file_id),
        until: locks.get(file_id)?.until,
      })),
    );
  }
  await deps.deleteFiles([...deleted], undefined, { files, userId });
}

async function runErasure<File extends ErasureSnapshot>(
  params: UserErasureParams,
  deps: ErasureCascade<File>,
  ownership: ErasureOwnership,
): Promise<void> {
  const { userId, tenantId, checkpointer, keepTransactions = false } = params;

  /** First, because files are what can refuse: an account that is kept keeps its chats. */
  await eraseFiles(params, deps);

  const checkpointDeletion = await deps.openCheckpointDeletion(
    userId,
    tenantId,
    undefined,
    checkpointer,
  );
  await deps.deleteConvos(
    userId,
    {},
    {
      allowEmpty: true,
      beforeDelete: (ids) => checkpointDeletion.remember(ids),
    },
  );
  await checkpointDeletion.cleanup();
  await checkpointDeletion.acknowledge();

  await deps.deleteUserChatProjects(userId);
  await deps.deleteMessages({ user: userId });
  await ownership.deleteQueuedTurnsForUser(userId);
  /** Uploads that were already running may have added files. Before user keys: provider-stored
   *  files need the user's archive storage credentials. */
  await eraseFiles(params, deps);
  await deps.deleteAllUserSessions({ userId });
  deps.onSessionsDeleted?.();
  await deps.deleteRefreshTokenBridges({ userId, tenantId });
  if (tenantId) {
    /** Bridges written before tenancy carry no tenantId, and the user id is globally unique. */
    await deps.deleteRefreshTokenBridges({ userId });
  }
  await deps.deletePasskeysByUser(userId);
  await deps.deleteUserKey({ userId, all: true });
  /** Leaf collections nothing later in the erasure reads, so they are removed together. */
  await settleInOrder([
    keepTransactions ? undefined : deps.deleteTransactions({ user: userId }),
    ownership.deleteBalancesForUser(userId),
    deps.deletePresets(userId),
    deps.deleteAllUserPluginAuths(userId),
    deps.loseAgentSecretsOfUser(userId),
    deps.deleteToolCalls(userId),
    deps.deleteConversationTags({ user: userId }),
    params.deletionAttemptId === undefined
      ? deps.deleteUserToolFavorites(userId)
      : deps.deleteUserToolFavorites(userId, params.deletionAttemptId),
    deps.deleteAllUserMemories(userId),
    deps.deleteLegacyAssistants(userId),
    deps.deleteHandoffs(userId),
    deps.deleteAllAgentKeyRuns(userId),
    deps.deleteConfig(PrincipalType.USER, userId),
    deps.deleteGrantsForPrincipal(PrincipalType.USER, userId, { tenantId }),
  ]);
  await deps.deleteSharedLinks(userId);
  await deps.eraseOwnerListings?.(userId, params.reportRecountAttempts);
  await deps.deleteUserInstalls?.(userId);
  await deps.deleteUserAgents(userId);
  await ownership.deleteAllAgentApiKeys(userId);
  await deps.deleteUserPrompts(userId);
  await deps.deleteUserSkills(userId);
  await deps.deleteUserSkillUploadIntents(userId);
  await deps.scrubSkillRevisionUser(userId);
  await deps.deleteUserArtifacts(userId);
  await deleteUserMCPServers(userId, deps, tenantId);
  await deps.deleteActions({ user: userId });
  // Self-service, admin and command-line deletion all need the departing person's
  // tenant and grant until their webhooks and authorization have been released.
  await tenantStorage.run({ tenantId, userId }, () => deps.withdrawTokenConnections(userId));
  await deps.deleteUserIntegrationAccounts?.(userId, tenantId);
  await deps.deleteTokens({ userId });
  await deps.removeUserFromAllGroups(userId, tenantId);
  await ownership.deleteAclEntriesForUser(userId);
  await deps.deleteSchedulesByUser(userId);
  await deps.deleteSubscriptions(userId);
  /** An upload that records its file after this look finds the account going and undoes it. */
  await eraseFiles(params, deps);
  /** Last, so an earlier failure leaves the retained account with its picture. */
  await deps.deleteAvatar?.();
}
