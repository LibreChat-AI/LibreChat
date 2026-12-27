import { Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import { logger, isValidObjectIdString, buildUserSearchFilter } from '@librechat/data-schemas';
import type {
  IUser,
  ConfigRecord,
  AdminUserListItem,
  AdminUserSearchResult,
  AllMethods,
} from '@librechat/data-schemas';
import type { TCheckpointerConfig } from 'librechat-data-provider';
import type { QueryFilter } from 'mongoose';
import type { Response } from 'express';
import type { UserErasureDeps, UserErasureParams } from '~/user/erasure';
import type { UserGenerationControl } from '~/user/generations';
import type { ServerRequest } from '~/types/http';
import {
  eraseUserData,
  createUserDeletionAttempt,
  purgeDeletedUserDeliveries,
} from '~/user/erasure';
import { stopUserGenerations } from '~/user/generations';
import { invalidatingConfigStore } from './cascade';
import { AccountFilesError } from '~/user/files';
import { parsePagination } from './pagination';

const MAX_SEARCH_LENGTH = 200;

const ERASURE_PROFILE_KEYS = [
  'avatar',
  'name',
  'username',
  'email',
  'provider',
  'googleId',
  'facebookId',
  'openidId',
  'samlId',
  'ldapId',
  'githubId',
  'discordId',
  'appleId',
  'emailVerified',
  'twoFactorEnabled',
  'termsAccepted',
  'termsAcceptedAt',
] as const;

const ERASURE_TARGET_FIELDS = ['role', 'tenantId', 'idOnTheSource', ...ERASURE_PROFILE_KEYS].join(
  ' ',
);

/** The target's plain profile fields, which storage header templates such as the user email read. */
export type ErasureTargetProfile = Partial<Pick<IUser, (typeof ERASURE_PROFILE_KEYS)[number]>>;

const USER_LIST_FIELDS = '_id name username email avatar role provider createdAt updatedAt';

/** The target account's identity, from which the caller builds storage and MCP cleanup. */
export interface AdminErasureTarget {
  id: string;
  role?: string;
  tenantId?: string;
  /** External identity key, so principal resolution reuses the loaded user instead of re-reading it. */
  idOnTheSource?: string | null;
  profile?: ErasureTargetProfile;
}

export interface AdminErasureContext {
  deps: UserErasureDeps;
  checkpointer?: TCheckpointerConfig;
  fileConfig?: UserErasureParams['fileConfig'];
  reportRecountAttempts?: number;
  ragEnabled?: boolean;
}

export interface AdminUsersDeps {
  findUsers: (
    searchCriteria: QueryFilter<IUser>,
    fieldsToSelect?: string | string[] | null,
    options?: { limit?: number; offset?: number; sort?: Record<string, 1 | -1> },
  ) => Promise<IUser[]>;
  countUsers: (filter?: QueryFilter<IUser>) => Promise<number>;
  /** Whether the user owns a published Discord application, which must be transferred first. */
  ownsDiscordApplication?: (userId: string, tenantId?: string | null) => Promise<boolean>;
  beginAgentTriggerUserDeletion: (
    userId: string,
    startedAt: Date,
    attemptId?: string,
  ) => Promise<'acquired' | 'in_progress' | 'missing'>;
  isAgentTriggerUserDeletionOwner: (
    userId: string,
    startedAt: Date,
    attemptId?: string,
  ) => Promise<boolean>;
  cancelAgentTriggerUserDeletion: (
    userId: string,
    startedAt: Date,
    attemptId?: string,
  ) => Promise<boolean>;
  drainAgentTriggerDeliveriesForUser: (userId: string) => Promise<void>;
  prepareAgentTriggerUserPurge: (
    userId: string,
    fenceStartedAt: Date,
    tenantId?: string,
  ) => Promise<void>;
  cancelAgentTriggerUserPurge: (userId: string, fenceStartedAt: Date) => Promise<boolean>;
  purgeAgentTriggerDeliveriesForUser: (userId: string) => Promise<void>;
  revokeUserCodeEnvironmentWorkers?: (userId: string) => Promise<number>;
  /** Cancels and drains the account's subagent thread tasks. */
  cancelSubagentTasks?: (userId: string, tenantId?: string) => Promise<unknown>;
  /**
   * Reversibly suspends the account's schedules under a per-attempt token; false means the
   * executions could not be confirmed stopped. Restored if the deletion fails.
   */
  quiesceUserSchedules: (userId: string, token: string) => Promise<boolean>;
  restoreUserSchedulesFromDeletion: (userId: string, token: string) => Promise<unknown>;
  generationJobs: UserGenerationControl;
  /**
   * Resolves the dependencies of the shared `eraseUserData` cascade for the account being
   * deleted, the same set the self-service controller and the delete-user CLI pass. Storage
   * cleanup must run as the target user, not the calling admin.
   */
  resolveErasure: (target: AdminErasureTarget) => Promise<AdminErasureContext>;
  /** Thin data-layer delete: removes the User document after the erasure cascade has run. */
  deleteUserById: AllMethods['deleteUserById'];
  deleteUserCodeEnvironments: (userId: string | Types.ObjectId) => Promise<number>;
  invalidateCodeEnvironmentConfigCache: (tenantId?: string) => Promise<void>;
  deleteConfig: (
    principalType: PrincipalType,
    principalId: string | Types.ObjectId,
  ) => Promise<ConfigRecord | null>;
  /** Clears the merged-config caches (on every instance, with Redis) after the deletion removes
   * the user's config override, before the response, as config writes do. */
  invalidateConfigCaches?: (tenantId?: string) => Promise<void>;
  deleteAclEntries: (filter: {
    principalType: PrincipalType;
    principalId: string | Types.ObjectId;
  }) => Promise<void>;
  /**
   * Credential IDs are globally unique, so passkeys left behind by a deleted user
   * keep authentication material and can collide with a later registration.
   */
  deletePasskeysByUser: (userId: string) => Promise<number>;
}

export function createAdminUsersHandlers(deps: AdminUsersDeps): {
  listUsers: (req: ServerRequest, res: Response) => Promise<Response>;
  searchUsers: (req: ServerRequest, res: Response) => Promise<Response>;
  deleteUser: (req: ServerRequest, res: Response) => Promise<Response>;
} {
  const {
    findUsers,
    countUsers,
    ownsDiscordApplication,
    beginAgentTriggerUserDeletion,
    isAgentTriggerUserDeletionOwner,
    cancelAgentTriggerUserDeletion,
    drainAgentTriggerDeliveriesForUser,
    prepareAgentTriggerUserPurge,
    cancelAgentTriggerUserPurge,
    purgeAgentTriggerDeliveriesForUser,
    revokeUserCodeEnvironmentWorkers,
    deleteUserCodeEnvironments,
    deleteUserById,
    invalidateCodeEnvironmentConfigCache,
    deleteConfig,
    invalidateConfigCaches,
    deleteAclEntries,
    deletePasskeysByUser,
    resolveErasure,
    cancelSubagentTasks,
    quiesceUserSchedules,
    restoreUserSchedulesFromDeletion,
    generationJobs,
  } = deps;

  async function listUsersHandler(req: ServerRequest, res: Response) {
    try {
      const { limit, offset } = parsePagination(req.query);
      const [users, total] = await Promise.all([
        findUsers({}, USER_LIST_FIELDS, { limit, offset, sort: { createdAt: -1 } }),
        countUsers(),
      ]);

      const mapped: AdminUserListItem[] = users.map((u) => ({
        id: u._id?.toString() ?? '',
        name: u.name ?? '',
        username: u.username ?? '',
        email: u.email ?? '',
        avatar: u.avatar ?? '',
        role: u.role ?? 'USER',
        provider: u.provider ?? 'local',
        createdAt: u.createdAt?.toISOString(),
        updatedAt: u.updatedAt?.toISOString(),
      }));

      return res.status(200).json({ users: mapped, total, limit, offset });
    } catch (error) {
      logger.error('[adminUsers] listUsers error:', error);
      return res.status(500).json({ error: 'Failed to list users' });
    }
  }

  async function searchUsersHandler(req: ServerRequest, res: Response) {
    try {
      const rawQ = req.query.q;
      const rawLimit = req.query.limit;
      const query = typeof rawQ === 'string' ? rawQ : undefined;
      const limitStr = typeof rawLimit === 'string' ? rawLimit : '20';
      const trimmed = query?.trim() ?? '';

      if (!trimmed) {
        return res.status(400).json({ error: 'Query parameter "q" is required' });
      }

      if (trimmed.length < 2) {
        return res.status(400).json({ error: 'Query must be at least 2 characters' });
      }

      if (trimmed.length > MAX_SEARCH_LENGTH) {
        return res
          .status(400)
          .json({ error: `Query must not exceed ${MAX_SEARCH_LENGTH} characters` });
      }

      const searchLimit = Math.min(Math.max(1, parseInt(limitStr, 10) || 20), 50);
      const filter = buildUserSearchFilter(trimmed, { legacyPrefix: true });
      const users = filter
        ? await findUsers(filter, '_id name email username avatar', {
            limit: searchLimit,
            sort: { name: 1 },
          })
        : [];

      const results: AdminUserSearchResult[] = users.map((u) => ({
        id: u._id?.toString() ?? '',
        name: u.name ?? '',
        email: u.email ?? '',
        username: u.username,
        avatarUrl: u.avatar,
      }));

      return res
        .status(200)
        .json({ users: results, total: results.length, capped: results.length >= searchLimit });
    } catch (error) {
      logger.error('[adminUsers] searchUsers error:', error);
      return res.status(500).json({ error: 'Failed to search users' });
    }
  }

  async function deleteUserHandler(req: ServerRequest, res: Response) {
    let targetUserId: string | undefined;
    let triggerDeletionFence: Date | undefined;
    let scheduleSuspensionToken: string | undefined;
    let userDeleted = false;
    const deletionAttempt = createUserDeletionAttempt();
    let erasureDeps: UserErasureDeps | undefined;

    try {
      const { id } = req.params as { id: string };
      targetUserId = id;

      if (!isValidObjectIdString(id)) {
        return res.status(400).json({ error: 'Invalid user ID format' });
      }

      const callerId = req.user?._id?.toString() ?? req.user?.id;
      if (callerId === id) {
        return res.status(403).json({ error: 'Cannot delete your own account' });
      }

      const [targetUser] = await findUsers({ _id: id }, ERASURE_TARGET_FIELDS, { limit: 1 });
      if (targetUser?.role === SystemRoles.ADMIN) {
        const adminCount = await countUsers({ role: SystemRoles.ADMIN });
        if (adminCount <= 1) {
          return res.status(400).json({ error: 'Cannot delete the last admin user' });
        }
      }
      if (targetUser && (await ownsDiscordApplication?.(id, targetUser.tenantId))) {
        return res.status(409).json({
          error:
            'This user owns a Discord application. Another manager must take it over, or it must be removed, first.',
          code: 'discord_application_owner',
        });
      }

      triggerDeletionFence = new Date();
      const fenceState = await beginAgentTriggerUserDeletion(
        id,
        triggerDeletionFence,
        deletionAttempt.id,
      );
      if (fenceState === 'in_progress') {
        triggerDeletionFence = undefined;
        return res.status(409).json({ error: 'User deletion is already in progress' });
      }
      if (fenceState === 'missing') {
        triggerDeletionFence = undefined;
        return res.status(404).json({ error: 'User not found' });
      }
      await prepareAgentTriggerUserPurge(id, triggerDeletionFence, targetUser?.tenantId);
      await drainAgentTriggerDeliveriesForUser(id);

      await cancelSubagentTasks?.(id, targetUser?.tenantId);
      scheduleSuspensionToken = randomUUID();
      if (!(await quiesceUserSchedules(id, scheduleSuspensionToken))) {
        throw new Error('Scheduled executions could not be confirmed stopped');
      }
      await stopUserGenerations(id, targetUser?.tenantId, generationJobs);

      const erasure = await resolveErasure({
        id,
        role: targetUser?.role,
        tenantId: targetUser?.tenantId,
        idOnTheSource: targetUser?.idOnTheSource ?? null,
        profile: targetUser,
      });
      erasureDeps = erasure.deps;
      await eraseUserData(
        {
          userId: id,
          tenantId: targetUser?.tenantId,
          checkpointer: erasure.checkpointer,
          fileConfig: erasure.fileConfig,
          reportRecountAttempts: erasure.reportRecountAttempts,
          ragEnabled: erasure.ragEnabled,
          deletionAttemptId: deletionAttempt.id,
        },
        erasureDeps,
      );
      const deletionFence = { startedAt: triggerDeletionFence, attemptId: deletionAttempt.id };
      const result = await deletionAttempt.commit(() => deleteUserById(id, deletionFence));

      if (result.deletedCount === 0) {
        await cancelAgentTriggerUserPurge(id, triggerDeletionFence);
        await deletionAttempt.cancel(
          {
            userId: id,
            startedAt: triggerDeletionFence,
            deletionAttemptId: deletionAttempt.id,
          },
          {
            isAgentTriggerUserDeletionOwner,
            cancelAgentTriggerUserDeletion,
            cancelUserToolFavoriteDeletion: erasureDeps?.cancelUserToolFavoriteDeletion,
          },
        );
        triggerDeletionFence = undefined;
        return res.status(404).json({ error: 'User not found' });
      }
      userDeleted = true;
      let codeEnvironmentCleanupSafe = true;
      try {
        await revokeUserCodeEnvironmentWorkers?.(id);
      } catch (error) {
        codeEnvironmentCleanupSafe = false;
        logger.error('[adminUsers] failed to revoke code environment workers:', id, error);
      }
      /* The account is gone, so nothing from here on fails the request. */
      await purgeDeletedUserDeliveries(id, purgeAgentTriggerDeliveriesForUser);

      if (targetUser?.role === SystemRoles.ADMIN) {
        try {
          const remaining = await countUsers({ role: SystemRoles.ADMIN });
          if (remaining === 0) {
            logger.error(
              `[adminUsers] CRITICAL: last admin deleted via race condition, user: ${id}. ` +
                'Manual DB intervention required to restore an ADMIN user.',
            );
          }
        } catch (error) {
          logger.error('[adminUsers] failed to count the remaining admins:', id, error);
        }
      }

      const objectId = new Types.ObjectId(id);
      const profiles = invalidatingConfigStore(
        { deleteConfig },
        { invalidateConfigCaches, tenantId: req.user?.tenantId, logPrefix: '[adminUsers]' },
      );
      const cleanupResults = await Promise.allSettled([
        profiles.deleteConfig(PrincipalType.USER, id),
        ...(codeEnvironmentCleanupSafe ? [deleteUserCodeEnvironments(objectId)] : []),
        deleteAclEntries({ principalType: PrincipalType.USER, principalId: objectId }),
        deletePasskeysByUser(id),
      ]);
      for (const r of cleanupResults) {
        if (r.status === 'rejected') {
          logger.error('[adminUsers] cascade cleanup failed for user:', id, r.reason);
        }
      }
      await invalidateCodeEnvironmentConfigCache(targetUser?.tenantId).catch((error: unknown) => {
        logger.error('[adminUsers] code environment cache invalidation failed:', id, error);
      });

      return res.status(200).json({ message: result.message || 'User deleted successfully' });
    } catch (error) {
      /** Restore before releasing the fence, as the self-service flow does. */
      if (targetUserId != null && scheduleSuspensionToken != null && !userDeleted) {
        try {
          await restoreUserSchedulesFromDeletion(targetUserId, scheduleSuspensionToken);
        } catch (restoreError) {
          logger.error(
            `[adminUsers] failed to restore suspended schedules for user ${targetUserId} under token ${scheduleSuspensionToken}:`,
            restoreError,
          );
        }
      }
      if (targetUserId != null && triggerDeletionFence != null && !userDeleted) {
        try {
          await cancelAgentTriggerUserPurge(targetUserId, triggerDeletionFence);
        } catch (purgeFenceError) {
          logger.error('[adminUsers] failed to disarm trigger purge recovery:', purgeFenceError);
        }
        try {
          await deletionAttempt.cancel(
            {
              userId: targetUserId,
              startedAt: triggerDeletionFence,
              deletionAttemptId: deletionAttempt.id,
            },
            {
              isAgentTriggerUserDeletionOwner,
              cancelAgentTriggerUserDeletion,
              cancelUserToolFavoriteDeletion: erasureDeps?.cancelUserToolFavoriteDeletion,
            },
          );
        } catch (fenceError) {
          logger.error('[adminUsers] failed to release trigger deletion fence:', fenceError);
        }
      }
      logger.error('[adminUsers] deleteUser error:', error);
      if (error instanceof AccountFilesError) {
        return res
          .status(error.status)
          .json({ error: 'Failed to delete user', ...error.toOperatorFailure() });
      }
      return res.status(500).json({ error: 'Failed to delete user' });
    }
  }

  return {
    listUsers: listUsersHandler,
    searchUsers: searchUsersHandler,
    deleteUser: deleteUserHandler,
  };
}
