import type { QueryFilter, Model } from 'mongoose';
import type { IConversation, IMessage, IMongoFile } from '~/types';
import { closeResponseScopes, eraseResponseRecords } from './responseScope';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { refreshChatProjectStatsForUser } from './chatProject';
import { createResourceLockMethods } from './resourceLock';
import { activeExpirationFilter } from '~/utils/retention';
import { withStoredLease } from '~/utils/lease';
import logger from '~/config/winston';

export interface ConversationImportCleanupScope {
  user: string;
  conversationIds: readonly string[];
  tenantId?: string;
}

type ImportedFile = Pick<
  IMongoFile,
  'file_id' | 'filename' | 'filepath' | 'bytes' | 'type' | 'source'
>;

export interface ConversationImportMethods {
  findImportAttachment(user: string, importDigest: string): Promise<ImportedFile | null>;
  claimImportRollback(user: string, fileId: string): Promise<boolean>;
  prepareConversationImport(
    user: string,
    importDigest: string,
    write: (fence: () => Promise<void>) => Promise<boolean>,
  ): Promise<boolean>;
  completeConversationImport(
    scope: ConversationImportCleanupScope,
    importDigest: string,
  ): Promise<void>;
  deleteImportedMessages(scope: ConversationImportCleanupScope): Promise<void>;
  deleteImportedConversations(scope: ConversationImportCleanupScope): Promise<void>;
}

/** Keeps generated UUID arrays well below MongoDB's 16 MiB command limit. */
export const CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE = 10_000;

function createImportCleanupFilter<T>(
  scope: ConversationImportCleanupScope,
  conversationIds: readonly string[],
): QueryFilter<T> {
  return {
    user: scope.user,
    conversationId: { $in: conversationIds },
    ...(scope.tenantId == null ? { tenantId: { $exists: false } } : { tenantId: scope.tenantId }),
  };
}

function chunkConversationIds(conversationIds: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (
    let index = 0;
    index < conversationIds.length;
    index += CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE
  ) {
    chunks.push(conversationIds.slice(index, index + CONVERSATION_IMPORT_CLEANUP_CHUNK_SIZE));
  }
  return chunks;
}

export function createConversationImportMethods(
  mongoose: typeof import('mongoose'),
): ConversationImportMethods {
  const locks = createResourceLockMethods(mongoose);

  async function deleteImportedMessages(scope: ConversationImportCleanupScope): Promise<void> {
    if (scope.conversationIds.length === 0) {
      return;
    }
    const Message = mongoose.models.Message as Model<IMessage>;
    await runAsSystem(async () => {
      for (const conversationIds of chunkConversationIds(scope.conversationIds)) {
        await Message.deleteMany(createImportCleanupFilter<IMessage>(scope, conversationIds));
        await mongoose.models.SubagentContent?.deleteMany({
          user: scope.user,
          conversationId: { $in: conversationIds },
          ...(scope.tenantId == null
            ? { tenantId: { $exists: false } }
            : { tenantId: scope.tenantId }),
        });
      }
    });
  }

  async function deleteImportedConversations(scope: ConversationImportCleanupScope): Promise<void> {
    if (scope.conversationIds.length === 0) {
      return;
    }
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const projectIds = await runAsSystem(async () => {
      const affectedProjectIds = new Set<string>();
      for (const conversationIds of chunkConversationIds(scope.conversationIds)) {
        const filter = createImportCleanupFilter<IConversation>(scope, conversationIds);
        const affectedProjects = await Conversation.distinct('chatProjectId', filter);
        for (const projectId of affectedProjects) {
          if (projectId) {
            affectedProjectIds.add(String(projectId));
          }
        }
        const owner = { userId: scope.user, tenantId: scope.tenantId };
        await closeResponseScopes(mongoose, owner, conversationIds);
        await eraseResponseRecords(mongoose, owner, conversationIds);
        await Conversation.deleteMany(filter);
        await mongoose.models.SubagentContent?.deleteMany(filter);
      }
      return [...affectedProjectIds];
    });
    const context = tenantStorage.getStore();
    await tenantStorage.run(
      { ...context, tenantId: scope.tenantId, userId: scope.user },
      async () => {
        await Promise.all(
          projectIds.map((projectId) =>
            refreshChatProjectStatsForUser(mongoose, scope.user, projectId),
          ),
        );
      },
    );
  }

  async function findImportAttachment(
    user: string,
    importDigest: string,
  ): Promise<ImportedFile | null> {
    const File = mongoose.models.File as Model<IMongoFile>;
    // Publish adoption atomically with lookup, before another writer can reclaim the file.
    return File.findOneAndUpdate(
      {
        user,
        importDigest,
        tenantId: tenantStorage.getStore()?.tenantId ?? null,
        trashedAt: null,
        'storageOperations.deleting': { $exists: false },
        'storageOperations.deletionPending': { $ne: true },
        ...activeExpirationFilter(),
      },
      { $set: { importShared: true } },
      { timestamps: false },
    )
      .select('file_id filename filepath bytes type source -_id')
      .read('primary')
      .lean<ImportedFile>();
  }

  async function claimImportRollback(user: string, fileId: string): Promise<boolean> {
    const File = mongoose.models.File as Model<IMongoFile>;
    const owner = { user, file_id: fileId, tenantId: tenantStorage.getStore()?.tenantId ?? null };
    // Remove the lookup key before touching storage. Adopted files follow normal retention.
    const result = await File.updateOne(
      { ...owner, importShared: { $ne: true }, importDigest: { $exists: true } },
      { $unset: { importDigest: 1 } },
      { timestamps: false },
    );
    // A failed registration can leave just the storage object.
    return result.matchedCount > 0 || !(await File.exists(owner).read('primary'));
  }

  function prepareConversationImport(
    user: string,
    importDigest: string,
    write: (fence: () => Promise<void>) => Promise<boolean>,
  ): Promise<boolean> {
    const key =
      'conversation-import:' +
      JSON.stringify([tenantStorage.getStore()?.tenantId, user, importDigest]);
    return withStoredLease(
      locks,
      key,
      async (fence) => {
        if ((await recover(user, importDigest, fence)) === 'skip') {
          return false;
        }
        return write(fence);
      },
      {
        busy: () => new Error('Import busy'),
        unavailable: () => {
          throw new Error('Import lease unavailable');
        },
        releaseFailure: () => logger.warn('[imports] Failed to release conversation lease'),
      },
    );
  }

  /** Only a finished parent suppresses replay. Reclaim a stopped worker's batch by
   * its generated ID so cleanup cannot follow the digest onto a replacement. */
  async function recover(
    user: string,
    importDigest: string,
    fence: () => Promise<void>,
  ): Promise<'write' | 'skip'> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const tenantId = tenantStorage.getStore()?.tenantId;
    const owner = { user, importDigest, tenantId: tenantId ?? { $exists: false } };
    const previous = await Conversation.findOne(owner)
      .select('conversationId +importState')
      .read('primary')
      .lean();
    if (!previous) {
      return 'write';
    }
    if (!previous.importState) {
      return 'skip';
    }
    const { conversationId } = previous;
    const scope = { user, tenantId, conversationIds: [conversationId] };
    // Compete with completion atomically. Cleanup itself can be interrupted and replayed.
    await fence();
    const claimed = await Conversation.updateOne(
      { ...owner, conversationId, importState: { $in: ['pending', 'cleaning'] } },
      { $set: { importState: 'cleaning' } },
      { timestamps: false },
    );
    if (!claimed.matchedCount) {
      throw new Error('Import changed during recovery');
    }
    await deleteImportedMessages(scope);
    await deleteImportedConversations(scope);
    return 'write';
  }

  async function completeConversationImport(
    scope: ConversationImportCleanupScope,
    importDigest: string,
  ): Promise<void> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const result = await Conversation.updateOne(
      {
        ...createImportCleanupFilter<IConversation>(scope, scope.conversationIds),
        importDigest,
        importState: 'pending',
      },
      { $unset: { importState: 1 } },
      { timestamps: false },
    );
    if (!result.matchedCount) {
      throw new Error('Import no longer pending');
    }
  }

  return {
    deleteImportedMessages,
    deleteImportedConversations,
    findImportAttachment,
    claimImportRollback,
    prepareConversationImport,
    completeConversationImport,
  };
}
