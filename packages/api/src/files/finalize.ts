import type {
  DeleteFilesOptions,
  DeleteFilesResult,
  FileDeletionSnapshot,
} from '@librechat/data-schemas';
import type { FileDeletionOutcome } from './deletion';
import type { FileLockDeps } from './locks';
import { getSafeErrorMetadata } from '../utils/errors';
import { getCleanupRefusal } from './eligibility';
import { findFileLocks } from './locks';

export type FinalizedDeletion = FileDeletionOutcome &
  Required<Pick<FileDeletionOutcome, 'deletedFileIds' | 'failedFileIds'>>;

/** Finalizes only confirmed metadata deletions, preserving failed snapshots for retry. */
export async function finalizeFileDeletion(
  {
    deletedFileIds,
    failedFileIds,
    removedFileIds,
    files,
    userId,
    tenantId,
    settleHours,
    fileConfig,
    ragEnabled,
  }: {
    deletedFileIds: string[];
    failedFileIds: string[];
    /** Files of which something may be gone. Without it, no failed file counts as intact. */
    removedFileIds?: Iterable<string>;
    files: FileDeletionSnapshot[];
    userId: string;
    tenantId?: string;
    /** `fileConfig.vectorUploadSettleHours` of the request. */
    settleHours?: number;
    /** `fileConfig` of the request, which says which copies this server may delete. */
    fileConfig?: Parameters<typeof getCleanupRefusal>[1];
    ragEnabled?: boolean;
  },
  {
    deleteFiles,
    getClaimedFiles,
    removeAgentResourceFilesFromAllAgents,
    failTrashedFiles,
    logger,
  }: {
    deleteFiles: (
      ids: string[],
      user?: string,
      options?: DeleteFilesOptions,
    ) => Promise<DeleteFilesResult>;
    getClaimedFiles?: FileLockDeps['getClaimedFiles'];
    removeAgentResourceFilesFromAllAgents: (params: { file_ids: string[] }) => Promise<unknown>;
    /** Withholds restore from the files in Trash of which something may be gone. */
    failTrashedFiles?: (
      targets: Array<{ fileId: string; userId: string; tenantId?: string | null }>,
    ) => Promise<void>;
    logger: {
      error: (message: string, metadata: unknown) => void;
      warn: (message: string, metadata: unknown) => void;
    };
  },
): Promise<FinalizedDeletion> {
  const failed = new Set(failedFileIds);
  const removed = removedFileIds && new Set(removedFileIds);
  const pending = [...new Set(deletedFileIds)].filter((id) => !failed.has(id));
  const finish = async (deletedFileIds: string[]): Promise<FinalizedDeletion> => {
    const intactFileIds = removed ? [...failed].filter((id) => !removed.has(id)) : [];
    const blocked = files.flatMap((file: FileDeletionSnapshot & { _id?: unknown }) => {
      if (!failed.has(file.file_id)) return [];
      const reason = getCleanupRefusal(file, fileConfig, ragEnabled);
      if (reason == null) return [];
      return { recordId: String(file._id), fileId: file.file_id, reason };
    });
    const blockedFileIds = blocked.map(({ fileId }) => fileId);
    if (blocked.length > 0) {
      logger.warn('[files/delete] An administrator has to act before these files can be deleted', {
        userId,
        tenantId,
        blocked,
      });
    }
    const outcome = {
      deletedFileIds,
      failedFileIds: [...failed],
      ...(intactFileIds.length > 0 && { intactFileIds }),
      ...(blockedFileIds.length > 0 && { blockedFileIds }),
    };
    const partial = files
      .filter((file) => failed.has(file.file_id) && removed?.has(file.file_id))
      .map((file) => ({
        fileId: file.file_id,
        userId: file.user?.toString() ?? userId,
        tenantId: file.tenantId,
      }));
    if (partial.length > 0 && failTrashedFiles) {
      try {
        await failTrashedFiles(partial);
      } catch (error) {
        logger.error('Error marking partly deleted files in Trash', getSafeErrorMetadata(error));
      }
    }
    if (failed.size === 0 || !getClaimedFiles) return outcome;
    const lockedFiles = await findFileLocks(
      { userId, tenantId, fileIds: outcome.failedFileIds, settleHours },
      { getClaimedFiles, logger },
    );
    return lockedFiles.length > 0 ? { ...outcome, lockedFiles } : outcome;
  };
  if (pending.length === 0) return finish([]);

  let confirmed: string[];
  try {
    const result = await deleteFiles(pending, undefined, { files, userId });
    if (!Array.isArray(result?.deletedFileIds) || !Array.isArray(result?.failedFileIds)) {
      throw new Error('File metadata deletion was not confirmed');
    }
    const requested = new Set(pending);
    const deleted = new Set(result.deletedFileIds);
    for (const id of result.failedFileIds) {
      if (!requested.has(id) || deleted.has(id)) throw new Error('Invalid file deletion outcome');
      failed.add(id);
    }
    for (const id of deleted) {
      if (!requested.has(id)) throw new Error('Invalid file deletion outcome');
    }
    confirmed = pending.filter((id) => deleted.has(id));
    for (const id of pending) {
      if (!deleted.has(id)) failed.add(id);
    }
  } catch (error) {
    logger.error(
      'Error deleting file metadata after storage deletion',
      getSafeErrorMetadata(error),
    );
    throw error;
  }

  if (confirmed.length > 0) {
    try {
      await removeAgentResourceFilesFromAllAgents({ file_ids: confirmed });
    } catch (error) {
      logger.error('Error cleaning up orphaned agent file references', getSafeErrorMetadata(error));
    }
  }
  return finish(confirmed);
}
