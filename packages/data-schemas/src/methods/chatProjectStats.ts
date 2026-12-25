import type { AnyBulkWriteOperation, Model, QueryFilter } from 'mongoose';
import type { IChatProject, IChatProjectDocument, IConversation } from '~/types';
import { buildRetentionVisibilityFilter } from '~/utils/retention';
import { tenantSafeBulkWrite } from '~/utils/tenantBulkWrite';
import { isValidObjectIdString } from '~/utils/objectId';
import logger from '~/config/winston';

type ProjectStatsFields = Pick<
  IChatProject,
  'conversationCount' | 'lastConversationAt' | 'lastConversationId'
>;

type ProjectStatsSnapshot = ProjectStatsFields & Pick<IChatProject, 'nextConversationExpiryAt'>;

export type RefreshChatProjectStatsOptions = {
  /** Pass `false` for read-time reconciliation so expiring chats do not bump `updatedAt`. */
  timestamps?: boolean;
};

const PROJECT_STATS_REFRESH_MAX_ATTEMPTS = 8;
const PROJECT_STATS_BATCH_SIZE = 100;

class ChatProjectStatsContentionError extends Error {
  readonly stats: ProjectStatsFields;

  constructor(stats: ProjectStatsFields) {
    super('Failed to refresh chat project stats after concurrent updates');
    this.name = 'ChatProjectStatsContentionError';
    this.stats = stats;
  }
}

export function visibleProjectConversationFilter(
  user: string,
  projectId: string,
  now: Date = new Date(),
): QueryFilter<IConversation> {
  return {
    $and: [
      { user, chatProjectId: projectId },
      { $or: [{ isArchived: false }, { isArchived: { $exists: false } }] },
      buildRetentionVisibilityFilter<IConversation>(now),
      { subagentThread: { $exists: false } },
    ],
  };
}

function expiringProjectConversationFilter(
  user: string,
  projectId: string,
  now: Date = new Date(),
): QueryFilter<IConversation> {
  return {
    $and: [
      { user, chatProjectId: projectId, isTemporary: false, expiredAt: { $gt: now } },
      { $or: [{ isArchived: false }, { isArchived: { $exists: false } }] },
      { subagentThread: { $exists: false } },
    ],
  };
}

function nextExpirySnapshotFilter(
  expiry: Date | null | undefined,
): QueryFilter<IChatProjectDocument>['nextConversationExpiryAt'] {
  if (expiry === undefined) {
    return { $exists: false };
  }
  if (expiry === null) {
    return { $exists: true, $eq: null };
  }
  return expiry;
}

function projectStatsSnapshotFilter(
  snapshot: ProjectStatsSnapshot,
): QueryFilter<IChatProjectDocument> {
  return {
    conversationCount:
      snapshot.conversationCount === undefined ? { $exists: false } : snapshot.conversationCount,
    lastConversationAt:
      snapshot.lastConversationAt === undefined ? { $exists: false } : snapshot.lastConversationAt,
    lastConversationId:
      snapshot.lastConversationId === undefined ? { $exists: false } : snapshot.lastConversationId,
    nextConversationExpiryAt: nextExpirySnapshotFilter(snapshot.nextConversationExpiryAt),
  };
}

/**
 * Whether a project's cached conversation statistics may be stale because a counted chat
 * reached its `expiredAt` deadline or the document predates expiry-watermark tracking.
 */
export function needsProjectStatsReconcile(
  project: Pick<
    IChatProject,
    'conversationCount' | 'lastConversationAt' | 'lastConversationId' | 'nextConversationExpiryAt'
  >,
  now: Date = new Date(),
): boolean {
  if (project.nextConversationExpiryAt === undefined) {
    return (
      (project.conversationCount ?? 0) > 0 ||
      project.lastConversationAt != null ||
      project.lastConversationId != null
    );
  }
  if (project.nextConversationExpiryAt == null) {
    return false;
  }
  const expiryTime =
    project.nextConversationExpiryAt instanceof Date
      ? project.nextConversationExpiryAt.getTime()
      : new Date(project.nextConversationExpiryAt).getTime();
  return !Number.isFinite(expiryTime) || expiryTime <= now.getTime();
}

export function staleChatProjectsFilter(
  user: string,
  now: Date = new Date(),
): QueryFilter<IChatProjectDocument> {
  return {
    user,
    $or: [
      { nextConversationExpiryAt: { $lte: now } },
      { nextConversationExpiryAt: { $exists: false }, conversationCount: { $gt: 0 } },
      { nextConversationExpiryAt: { $exists: false }, lastConversationAt: { $ne: null } },
      { nextConversationExpiryAt: { $exists: false }, lastConversationId: { $ne: null } },
    ],
  };
}

export function omitInternalProjectStats<
  T extends Partial<Pick<IChatProject, 'nextConversationExpiryAt'>>,
>(project: T): Omit<T, 'nextConversationExpiryAt'> {
  if (!('nextConversationExpiryAt' in project)) {
    return project;
  }
  const { nextConversationExpiryAt: _nextExpiry, ...rest } = project;
  return rest;
}

export async function refreshChatProjectStatsForUser(
  mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
  options?: RefreshChatProjectStatsOptions,
): Promise<IChatProject | null> {
  if (!isValidObjectIdString(projectId)) {
    return null;
  }

  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const projectFilter = { _id: new mongoose.Types.ObjectId(projectId), user };
  let lastComputed: ProjectStatsFields = {
    conversationCount: 0,
    lastConversationAt: null,
    lastConversationId: null,
  };

  for (let attempt = 0; attempt < PROJECT_STATS_REFRESH_MAX_ATTEMPTS; attempt++) {
    const snapshot = await ChatProject.findOne(projectFilter)
      .select('conversationCount lastConversationAt lastConversationId +nextConversationExpiryAt')
      .lean<ProjectStatsSnapshot>();
    if (!snapshot) {
      return null;
    }

    const now = new Date();
    const conversationFilter = visibleProjectConversationFilter(user, projectId, now);
    const expiringFilter = expiringProjectConversationFilter(user, projectId, now);

    const [conversationCount, latestConversation, earliestExpiring] = await Promise.all([
      Conversation.countDocuments(conversationFilter),
      Conversation.findOne(conversationFilter)
        .select('conversationId updatedAt createdAt')
        .sort({ updatedAt: -1, _id: -1 })
        .lean<IConversation>(),
      Conversation.findOne(expiringFilter)
        .select('expiredAt')
        .sort({ expiredAt: 1 })
        .lean<Pick<IConversation, 'expiredAt'>>(),
    ]);

    lastComputed = {
      conversationCount,
      lastConversationAt: latestConversation?.updatedAt ?? latestConversation?.createdAt ?? null,
      lastConversationId: latestConversation?.conversationId ?? null,
    };

    const updatedProject = await ChatProject.findOneAndUpdate(
      { ...projectFilter, ...projectStatsSnapshotFilter(snapshot) },
      {
        $set: {
          ...lastComputed,
          nextConversationExpiryAt: earliestExpiring?.expiredAt ?? null,
        },
      },
      {
        returnDocument: 'after',
        ...(options?.timestamps === false ? { timestamps: false } : {}),
      },
    ).lean<IChatProject>();
    if (updatedProject) {
      return omitInternalProjectStats(updatedProject);
    }
  }

  logger.warn('[refreshChatProjectStatsForUser] Stats changed during every refresh attempt', {
    user,
    projectId,
  });
  throw new ChatProjectStatsContentionError(lastComputed);
}

/**
 * Reconciles a project's cached conversation statistics on read only when its expiry
 * watermark has passed or is absent on a non-empty legacy document. Steady-state reads
 * issue no additional queries.
 */
export async function reconcileChatProjectStats(
  mongoose: typeof import('mongoose'),
  user: string,
  project: IChatProject,
  now: Date = new Date(),
): Promise<IChatProject | null> {
  if (!needsProjectStatsReconcile(project, now)) {
    return omitInternalProjectStats(project);
  }

  const projectId = project._id ? String(project._id) : '';
  if (!isValidObjectIdString(projectId)) {
    return omitInternalProjectStats(project);
  }

  try {
    return await refreshChatProjectStatsForUser(mongoose, user, projectId, { timestamps: false });
  } catch (error) {
    if (!(error instanceof ChatProjectStatsContentionError)) {
      throw error;
    }
    const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
    const latest = await ChatProject.findOne({
      _id: new mongoose.Types.ObjectId(projectId),
      user,
    })
      .select('+nextConversationExpiryAt')
      .lean<IChatProject>();
    if (!latest) {
      return null;
    }
    if (!needsProjectStatsReconcile(latest, now)) {
      return omitInternalProjectStats(latest);
    }
    return {
      ...omitInternalProjectStats(latest),
      ...error.stats,
    };
  }
}

/**
 * Reconciles a batch of projects in bounded bulk operations (one `Conversation` aggregation
 * and one CAS-guarded `bulkWrite` per chunk) so listing many legacy or expired projects never
 * performs N*5 sequential queries. Any individual row that loses a concurrent write race falls
 * back to `reconcileChatProjectStats`.
 */
export async function reconcileChatProjectStatsBatch(
  mongoose: typeof import('mongoose'),
  user: string,
  projects: readonly IChatProject[],
  now: Date = new Date(),
): Promise<Map<string, IChatProject | null>> {
  const results = new Map<string, IChatProject | null>();
  const stale: Array<{ id: string; project: IChatProject }> = [];

  for (const project of projects) {
    const id = project._id ? String(project._id) : '';
    if (!isValidObjectIdString(id)) {
      continue;
    }
    if (!needsProjectStatsReconcile(project, now)) {
      results.set(id, omitInternalProjectStats(project));
      continue;
    }
    stale.push({ id, project });
  }

  if (stale.length === 0) {
    return results;
  }

  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const Conversation = mongoose.models.Conversation as Model<IConversation>;

  for (let i = 0; i < stale.length; i += PROJECT_STATS_BATCH_SIZE) {
    const chunk = stale.slice(i, i + PROJECT_STATS_BATCH_SIZE);
    const ids = chunk.map(({ id }) => id);
    const aggregated = await Conversation.aggregate<{
      _id: string;
      conversationCount: number;
      lastConversationAt: Date | null;
      lastConversationId: string | null;
      nextConversationExpiryAt: Date | null;
    }>([
      {
        $match: {
          $and: [
            { user, chatProjectId: { $in: ids } },
            { $or: [{ isArchived: false }, { isArchived: { $exists: false } }] },
            buildRetentionVisibilityFilter<IConversation>(now),
            { subagentThread: { $exists: false } },
          ],
        },
      },
      { $sort: { updatedAt: -1, _id: -1 } },
      {
        $group: {
          _id: '$chatProjectId',
          conversationCount: { $sum: 1 },
          lastConversationAt: { $first: { $ifNull: ['$updatedAt', '$createdAt'] } },
          lastConversationId: { $first: '$conversationId' },
          nextConversationExpiryAt: { $min: '$expiredAt' },
        },
      },
    ]);

    const statsById = new Map(aggregated.map((row) => [row._id, row]));
    const bulkOps: AnyBulkWriteOperation[] = chunk.map(({ id, project }) => {
      const stats = statsById.get(id);
      return {
        updateOne: {
          filter: {
            _id: new mongoose.Types.ObjectId(id),
            user,
            ...projectStatsSnapshotFilter(project),
          },
          update: {
            $set: {
              conversationCount: stats?.conversationCount ?? 0,
              lastConversationAt: stats?.lastConversationAt ?? null,
              lastConversationId: stats?.lastConversationId ?? null,
              nextConversationExpiryAt: stats?.nextConversationExpiryAt ?? null,
            },
          },
          timestamps: false,
        },
      };
    });

    const writeResult = await tenantSafeBulkWrite(ChatProject, bulkOps, { ordered: false });
    if ((writeResult.matchedCount ?? 0) === chunk.length) {
      for (const { id, project } of chunk) {
        const stats = statsById.get(id);
        results.set(id, {
          ...omitInternalProjectStats(project),
          conversationCount: stats?.conversationCount ?? 0,
          lastConversationAt: stats?.lastConversationAt ?? null,
          lastConversationId: stats?.lastConversationId ?? null,
        });
      }
      continue;
    }

    const currentRows = await ChatProject.find({
      _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) },
      user,
    })
      .select('conversationCount lastConversationAt lastConversationId +nextConversationExpiryAt')
      .lean<IChatProject[]>();
    const currentById = new Map(currentRows.map((row) => [String(row._id), row]));

    for (const { id, project } of chunk) {
      const current = currentById.get(id);
      if (!current) {
        results.set(id, null);
        continue;
      }
      if (!needsProjectStatsReconcile(current, now)) {
        results.set(id, {
          ...omitInternalProjectStats(project),
          conversationCount: current.conversationCount,
          lastConversationAt: current.lastConversationAt ?? null,
          lastConversationId: current.lastConversationId ?? null,
        });
        continue;
      }
      results.set(id, await reconcileChatProjectStats(mongoose, user, current, now));
    }
  }

  return results;
}

export async function updateChatProjectLastConversationForUser(
  mongoose: typeof import('mongoose'),
  user: string,
  projectId: string,
  conversation: Pick<IConversation, 'conversationId' | 'createdAt' | 'updatedAt' | 'expiredAt'>,
  incrementCount = false,
): Promise<void> {
  if (!isValidObjectIdString(projectId) || !conversation.conversationId) {
    return;
  }

  const parsedExpiry = conversation.expiredAt != null ? new Date(conversation.expiredAt) : null;
  const expiry =
    parsedExpiry != null && Number.isFinite(parsedExpiry.getTime()) ? parsedExpiry : null;
  if (expiry != null && expiry.getTime() <= Date.now()) {
    await refreshChatProjectStatsForUser(mongoose, user, projectId);
    return;
  }

  const lastConversationAt = conversation.updatedAt ?? conversation.createdAt ?? new Date();
  const lastConversationFields = {
    lastConversationAt,
    lastConversationId: conversation.conversationId,
  };
  const ChatProject = mongoose.models.ChatProject as Model<IChatProjectDocument>;
  const projectFilter = { _id: new mongoose.Types.ObjectId(projectId), user };
  const activityFilter = {
    ...projectFilter,
    $or: [{ lastConversationAt: null }, { lastConversationAt: { $lte: lastConversationAt } }],
  };

  if (!incrementCount) {
    await ChatProject.updateOne(activityFilter, { $set: lastConversationFields });
  } else {
    /**
     * A refresh may already have counted this conversation, or a newer reply may own the
     * activity pointer. Recount after a lost conditional update rather than double-counting
     * membership or walking the pointer backwards.
     */
    const incremented = await ChatProject.updateOne(
      { ...activityFilter, lastConversationId: { $ne: conversation.conversationId } },
      { $set: lastConversationFields, $inc: { conversationCount: 1 } },
    );
    if ((incremented.matchedCount ?? 0) === 0) {
      await refreshChatProjectStatsForUser(mongoose, user, projectId);
      return;
    }
  }

  if (expiry != null) {
    /**
     * Tighten the expiry watermark without masking an absent legacy field (`$exists: false`),
     * so pre-migration projects still reconcile once on read.
     */
    await ChatProject.updateOne(
      {
        ...projectFilter,
        $or: [
          { nextConversationExpiryAt: { $exists: true, $eq: null } },
          { nextConversationExpiryAt: { $gt: expiry } },
        ],
      },
      { $set: { nextConversationExpiryAt: expiry } },
      { timestamps: false },
    );
  }

  /**
   * The chat can stop being visible while this pointer write is in flight: an archive-all
   * sweep, a single archive from another tab, or a retention flip, each of which has
   * already run its own stats refresh by the time this lands, leaving the project
   * advertising activity on a chat its workspace hides. Checking first would only move
   * that race earlier, so the pointer is verified after it is written and the project
   * recomputed when the chat it names turns out to be hidden. A sweep that lands later
   * still refreshes the project itself, and `refreshChatProjectStatsForUser` compare-and-
   * sets, so it cannot commit a count it read before this write. The read is a point
   * lookup on the unique `conversationId, user` index.
   */
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const stillVisible = await Conversation.exists({
    ...visibleProjectConversationFilter(user, projectId),
    conversationId: conversation.conversationId,
  });
  if (!stillVisible) {
    await refreshChatProjectStatsForUser(mongoose, user, projectId);
  }
}
