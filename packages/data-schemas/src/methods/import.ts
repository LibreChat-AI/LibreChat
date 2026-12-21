import type { QueryFilter, Model } from 'mongoose';
import type { IConversation, IMessage, IMongoFile } from '~/types';
import { closeResponseScopes, eraseResponseRecords } from './responseScope';
import { runAsSystem, tenantStorage } from '~/config/tenantContext';
import { refreshChatProjectStatsForUser } from './chatProject';
import { activeExpirationFilter } from '~/utils/retention';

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
  prepareConversationImport(user: string, importDigest: string): Promise<'write' | 'skip'>;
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
    return File.findOne({
      user,
      importDigest,
      tenantId: tenantStorage.getStore()?.tenantId ?? null,
      trashedAt: null,
      'storageOperations.deleting': { $exists: false },
      'storageOperations.deletionPending': { $ne: true },
      ...activeExpirationFilter(),
    })
      .select('file_id filename filepath bytes type source -_id')
      .read('primary')
      .lean<ImportedFile>();
  }

  /** Only a finished parent suppresses replay. Reclaim a stopped worker's batch by
   * its generated ID so cleanup cannot follow the digest onto a replacement. */
  async function prepareConversationImport(
    user: string,
    importDigest: string,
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
    prepareConversationImport,
    completeConversationImport,
  };
}
