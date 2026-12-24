import { logger } from '@librechat/data-schemas';
import type { AppConfig, ConversationMethods } from '@librechat/data-schemas';
import type { TDeleteConversationResponse } from 'librechat-data-provider';
import type { Request } from 'express';
import type { UnusedFileDeps } from '~/files/trash';
import { getSafeErrorMetadata } from '~/utils/errors';
import { trashUnusedFiles } from '~/files/trash';

/**
 * Longest a delete waits for its files to move. The reference lookup reads every message of the
 * tenant, so on a large database, or with thousands of files, the move finishes after the response
 * instead and the client refreshes its file lists again later. It only decides which of the two
 * happens, so it is a constant and not a `configSchema` field.
 */
const WAIT_MS = 2000;

/**
 * The moves of this process, one after the other: each reads whole collections, so deletes that
 * arrive together must not multiply that load. Chaining on a promise keeps the tenant context of
 * the request that added the move.
 */
let moves: Promise<void> = Promise.resolve();

export type ChatFileDeps = UnusedFileDeps & {
  deleteConvos: ConversationMethods['deleteConvos'];
  /** The ids of the files these chats carry that this user owns. */
  getChatFileIds: (
    conversationIds: string[],
    scope: { userId: string; tenantId?: string | null },
  ) => Promise<string[]>;
};

type DeletionRequest = Request & {
  config?: AppConfig;
  user?: { id?: string; tenantId?: string };
};

type DeletionResult = Awaited<ReturnType<ConversationMethods['deleteConvos']>>;

export interface ChatFiles {
  /** `deleteConvos`, noting the files of the chats it deletes while they can still be read. */
  deleteConvos: ConversationMethods['deleteConvos'];
  /**
   * Moves the noted files that nothing else uses to Trash, once the chats and everything of theirs
   * are gone. Resolves the response body: `filesPending` is set when the move goes on after it.
   */
  settle<T extends Partial<DeletionResult>>(
    result: T,
  ): Promise<T & Pick<TDeleteConversationResponse, 'filesPending'>>;
}

/**
 * The files of the chats a request deletes. Does nothing unless the request asks for it with
 * `trashFiles: true`. Reading or moving files never throws: a file that is missed or does not move
 * stays in the library, and the chat is deleted either way.
 */
export function openChatFiles(req: DeletionRequest, deps: ChatFileDeps): ChatFiles {
  const userId = req.user?.id;
  if (req.body?.arg?.trashFiles !== true || !userId) {
    return {
      deleteConvos: (...args) => deps.deleteConvos(...args),
      settle: async (result) => result,
    };
  }
  const scope = { userId, tenantId: req.user?.tenantId };
  const fileIds = new Set<string>();

  const collect = async (conversationIds: string[]) => {
    try {
      for (const id of await deps.getChatFileIds(conversationIds, scope)) fileIds.add(id);
    } catch (error) {
      logger.error('[openChatFiles] Error reading chat files', getSafeErrorMetadata(error));
    }
  };

  const move = async () => {
    try {
      await trashUnusedFiles([...fileIds], scope, deps, req.config);
    } catch (error) {
      logger.error('[openChatFiles] Error moving chat files to Trash', getSafeErrorMetadata(error));
    }
  };

  return {
    async deleteConvos(user, filter, options) {
      /** A retry finds the chat already gone, so no wave would name what its messages still carry. */
      if (typeof filter.conversationId === 'string') await collect([filter.conversationId]);
      return deps.deleteConvos(user, filter, {
        ...options,
        /** Queued turns go before `beforeDelete`; what a run still wrote is there only after it. */
        beforeWave: collect,
        beforeDelete: async (ids) => {
          await options?.beforeDelete?.(ids);
          await collect(ids);
        },
      });
    },
    async settle(result) {
      if (fileIds.size === 0) return result;
      moves = moves.then(move);
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), WAIT_MS);
      });
      const filesPending = await Promise.race([moves.then(() => false), waited]);
      clearTimeout(timer);
      return filesPending ? { ...result, filesPending } : result;
    },
  };
}
