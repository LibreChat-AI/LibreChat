import { logger } from '@librechat/data-schemas';
import { runInBatches } from '~/utils/promises';

/** Capture the deployment's sync scope once, independently of user and group overrides. */
export function createEntraGroupFilter(ids?: string[]): ReadonlySet<string> | undefined {
  if (ids === undefined) {
    return undefined;
  }
  logger.warn(
    '[Entra] registration.entraGroupIds limits sign-in sync. Excluded groups retain their memberships and grants. Review existing access when narrowing the list.',
  );
  return new Set(ids.map((id) => id.toLowerCase()));
}

/** Max concurrent group upserts while syncing a user's Entra groups. */
export const ENTRA_GROUP_UPSERT_BATCH_SIZE = 5;

const LOG_PREFIX = '[PermissionService.syncUserEntraGroupMemberships]';

export interface EntraSyncUser {
  _id?: unknown;
  openidId?: string;
  idOnTheSource?: string;
  provider?: string;
  tenantId?: unknown;
}

export interface EntraGroupDetail {
  id: string;
  name?: string;
  email?: string;
  description?: string;
}

export interface MemberGroupRef {
  _id: unknown;
  idOnTheSource?: string;
}

export interface EntraGroupSyncLogger {
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface EntraGroupSyncDeps<TSession = unknown> {
  isFeatureEnabled: (user: EntraSyncUser) => boolean;
  /** Rejects when the lookup fails; an empty list means the directory reports no groups. */
  getUserEntraGroups: (accessToken: string, sub?: string) => Promise<string[]>;
  /** Rejects when the lookup fails; an empty list means the directory reports no groups. */
  getUserOwnedEntraGroups: (accessToken: string, sub?: string) => Promise<string[]>;
  getEntraGroupDetailsBatch: (
    accessToken: string,
    sub: string | undefined,
    groupIds: string[],
  ) => Promise<EntraGroupDetail[] | null | undefined>;
  readonly includeOwners: boolean;
  findGroupsByMemberId: (
    memberId: string,
    source: 'entra',
    session?: TSession,
  ) => Promise<MemberGroupRef[]>;
  findGroupsByExternalIds: (
    idsOnTheSource: string[],
    source: 'entra',
    session?: TSession,
    ignoreCase?: boolean,
  ) => Promise<Array<{ idOnTheSource?: string }>>;
  upsertGroupByExternalId: (
    idOnTheSource: string,
    source: 'entra',
    updateData: { name?: string; email?: string; description?: string },
    session?: TSession,
  ) => Promise<unknown>;
  bulkUpdateGroups: (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { session?: TSession },
  ) => Promise<{ modifiedCount?: number }>;
  logger: EntraGroupSyncLogger;
  upsertBatchSize?: number;
}

/**
 * Builds the Entra ID group membership sync runner.
 * Reads the user's current local Entra group memberships once, computes additions
 * and removals against the directory set, and writes only real membership changes.
 * A failed directory lookup leaves every membership as it is; an empty answer clears them.
 */
export function createEntraGroupSync<TSession = unknown>(deps: EntraGroupSyncDeps<TSession>) {
  const batchSize = deps.upsertBatchSize ?? ENTRA_GROUP_UPSERT_BATCH_SIZE;

  return async function syncEntraGroupMemberships(
    user: EntraSyncUser,
    accessToken: string,
    session?: TSession | null,
    allowed?: ReadonlySet<string>,
  ): Promise<void> {
    try {
      if (
        !deps.isFeatureEnabled(user) ||
        !accessToken ||
        !user.idOnTheSource ||
        allowed?.size === 0
      ) {
        return;
      }

      const memberGroupIds = await deps.getUserEntraGroups(accessToken, user.openidId);
      const desired = new Set<string>();
      for (const id of memberGroupIds) {
        if (id) {
          desired.add(allowed ? id.toLowerCase() : id);
        }
      }

      if (deps.includeOwners) {
        const ownedGroupIds = await deps.getUserOwnedEntraGroups(accessToken, user.openidId);
        for (const id of ownedGroupIds) {
          if (id) {
            desired.add(allowed ? id.toLowerCase() : id);
          }
        }
      }

      const allGroupIds = allowed ? [...desired].filter((id) => allowed.has(id)) : [...desired];
      const activeSession = session ?? undefined;
      const sessionOptions = activeSession ? { session: activeSession } : {};

      deps.logger.info(`${LOG_PREFIX} Syncing ${allGroupIds.length} groups for user ${user._id}`);

      // Step 1: Read current local Entra memberships once to compute the exact delta
      const currentGroups = await deps.findGroupsByMemberId(
        user.idOnTheSource,
        'entra',
        activeSession,
      );
      const currentMemberIds = new Set<string>();
      const removeGroupIds: unknown[] = [];

      for (const group of currentGroups) {
        const id = allowed ? group.idOnTheSource?.toLowerCase() : group.idOnTheSource;
        if (allowed && (!id || !allowed.has(id))) {
          continue;
        }
        if (id && desired.has(id)) {
          currentMemberIds.add(id);
        } else {
          removeGroupIds.push(group._id);
        }
      }

      const toAddGroupIds = allGroupIds.filter((id) => !currentMemberIds.has(id));

      // Step 2: Only inspect and write groups the user is not already a member of
      if (toAddGroupIds.length > 0) {
        const existingGroups = allowed
          ? await deps.findGroupsByExternalIds(toAddGroupIds, 'entra', activeSession, true)
          : await deps.findGroupsByExternalIds(toAddGroupIds, 'entra', activeSession);
        const existing = new Map<string, string | null>();
        for (const { idOnTheSource: id } of existingGroups) {
          if (!id) {
            continue;
          }
          const key = allowed ? id.toLowerCase() : id;
          // Prefer the exact key. Do not choose between multiple other case variants.
          if (existing.get(key) !== key) {
            existing.set(key, id === key || !existing.has(key) ? id : null);
          }
        }

        const existingToAdd: string[] = [];
        const missingGroupIds: string[] = [];
        for (const id of toAddGroupIds) {
          const stored = existing.get(id);
          if (stored === undefined) {
            missingGroupIds.push(id);
          } else if (stored !== null) {
            existingToAdd.push(stored);
          }
        }

        if (existingToAdd.length > 0) {
          const addResult = await deps.bulkUpdateGroups(
            {
              idOnTheSource: { $in: existingToAdd },
              source: 'entra',
              memberIds: { $ne: user.idOnTheSource },
            },
            { $addToSet: { memberIds: user.idOnTheSource } },
            sessionOptions,
          );
          deps.logger.debug(
            `${LOG_PREFIX} Added user to ${addResult.modifiedCount || 0} existing groups`,
          );
        }

        if (missingGroupIds.length > 0) {
          deps.logger.info(
            `${LOG_PREFIX} Found ${missingGroupIds.length} groups that don't exist, fetching details...`,
          );

          const fetched = await deps.getEntraGroupDetailsBatch(
            accessToken,
            user.openidId,
            missingGroupIds,
          );

          const pending = allowed ? new Set(missingGroupIds) : undefined;
          const groupDetails = pending
            ? fetched?.filter(({ id }) => pending.delete(id.toLowerCase()))
            : fetched;
          if (Array.isArray(groupDetails) && groupDetails.length > 0) {
            deps.logger.info(`${LOG_PREFIX} Creating ${groupDetails.length} new groups`);

            await runInBatches(groupDetails, batchSize, (group) =>
              deps.upsertGroupByExternalId(
                group.id,
                'entra',
                { name: group.name, email: group.email, description: group.description },
                activeSession,
              ),
            );

            await deps.bulkUpdateGroups(
              {
                idOnTheSource: {
                  $in: allowed ? groupDetails.map(({ id }) => id) : missingGroupIds,
                },
                source: 'entra',
                memberIds: { $ne: user.idOnTheSource },
              },
              { $addToSet: { memberIds: user.idOnTheSource } },
              sessionOptions,
            );

            deps.logger.info(
              `${LOG_PREFIX} Successfully created/updated ${groupDetails.length} groups`,
            );
          } else {
            deps.logger.warn(
              `${LOG_PREFIX} Could not fetch details for ${missingGroupIds.length} missing groups`,
            );
          }
        }
      } else {
        deps.logger.debug(
          `${LOG_PREFIX} All ${allGroupIds.length} groups already synced in database`,
        );
      }

      // Step 3: Remove user only from Entra groups they are no longer a member of
      if (removeGroupIds.length > 0) {
        const removeResult = await deps.bulkUpdateGroups(
          {
            _id: { $in: removeGroupIds },
            source: 'entra',
            memberIds: user.idOnTheSource,
          },
          { $pullAll: { memberIds: [user.idOnTheSource] } },
          sessionOptions,
        );

        deps.logger.debug(
          `${LOG_PREFIX} Removed user from ${removeResult.modifiedCount || 0} groups`,
        );
      }

      deps.logger.info(`${LOG_PREFIX} Successfully synced groups for user ${user._id}`);
    } catch (error) {
      // Log error but don't re-throw: group sync is best-effort operation
      // and should not block authentication even if temporary API/DB issues occur
      deps.logger.error(`${LOG_PREFIX} Error syncing groups:`, error);
    }
  };
}
