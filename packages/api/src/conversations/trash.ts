import { logger } from '@librechat/data-schemas';
import type { TDeleteConversationResponse } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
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

export interface ChatFiles {
  /** Notes the files of chats that are about to be deleted. */
  collect(conversationIds: string[]): Promise<void>;
  /**
   * Moves the noted files that nothing else uses to Trash, once the chats are gone. Resolves what
   * the response adds: `filesPending` when the move goes on after it.
   */
  trash(): Promise<Pick<TDeleteConversationResponse, 'filesPending'>>;
}

const untouched: ChatFiles = { collect: async () => {}, trash: async () => ({}) };

/**
 * The files of the chats a request deletes. Does nothing unless the request asks for it with
 * `trashFiles: true`. Neither step ever throws: a file that is missed or does not move stays in
 * the library, and the chat is deleted either way.
 */
export function openChatFiles(req: DeletionRequest, deps: ChatFileDeps): ChatFiles {
  const userId = req.user?.id;
  if (req.body?.arg?.trashFiles !== true || !userId) {
    return untouched;
  }
  const scope = { userId, tenantId: req.user?.tenantId };
  const fileIds = new Set<string>();

  return {
    async collect(conversationIds) {
      try {
        for (const id of await deps.getChatFileIds(conversationIds, scope)) fileIds.add(id);
      } catch (error) {
        logger.error('[openChatFiles] Error reading chat files', getSafeErrorMetadata(error));
      }
    },
    async trash() {
      if (fileIds.size === 0) return {};
      moves = moves.then(async () => {
        try {
          await trashUnusedFiles([...fileIds], scope, deps, req.config);
        } catch (error) {
          logger.error(
            '[openChatFiles] Error moving chat files to Trash',
            getSafeErrorMetadata(error),
          );
        }
      });
      let timer: NodeJS.Timeout | undefined;
      const waited = new Promise<{ filesPending: true }>((resolve) => {
        timer = setTimeout(() => resolve({ filesPending: true }), WAIT_MS);
      });
      const result = await Promise.race([moves.then(() => ({})), waited]);
      clearTimeout(timer);
      return result;
    },
  };
}
