import { logger } from '@librechat/data-schemas';
import type { DeleteFilesResponse, FileLock } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { UnusedFileDeps } from './trash';
import { getSafeErrorMetadata } from '../utils/errors';
import { trashUnusedFiles } from './trash';

/** What a delete pass reports back about the records it was given. */
export type FileDeletionOutcome = {
  deletedFileIds?: string[];
  failedFileIds?: string[];
  /** Files moved to Trash instead of being deleted. */
  trashedFileIds?: string[];
  /** The failed files that an upload still holds. */
  lockedFiles?: FileLock[];
  /** The failed files this server is not set up to delete. */
  blockedFileIds?: string[];
  /** The failed files of which nothing was removed. */
  intactFileIds?: string[];
};

/** The `{ tool_resource, file_id }` pair an agent resource unlink takes. */
export type AgentResourceFileRef = {
  tool_resource: string;
  file_id: string;
};

/**
 * One requested file, as this module needs to see it: an id, an owner already normalized to a
 * plain string by the caller, whether it is already in Trash, and the opaque record. Ownership
 * arrives as a string so no storage type crosses into this package.
 */
export type AgentResourceFileInput<TFile> = {
  file_id: string;
  owner: string | null;
  trashedAt?: Date | null;
  file: TFile;
};

export type AgentResourceDeletion<TFile> = {
  /** Attached active files the caller owns: candidates to move to Trash if nothing else uses them. */
  ownedFiles: Array<AgentResourceFileInput<TFile>>;
  /** Trashed, foreign or missing files: unlink the association only. */
  unlinkOnlyFiles: AgentResourceFileRef[];
};

export type AgentResourceDeletionDeps = UnusedFileDeps & {
  removeAgentResourceFiles: (params: {
    agent_id: string;
    files: AgentResourceFileRef[];
  }) => Promise<unknown>;
};

export type AgentResourceDeletionResult = {
  unlinkedFileIds: string[];
  trashedFileIds: string[];
};

export const PARTIAL_FILE_DELETION_MESSAGE = 'Some files could not be deleted';

/**
 * Shapes the body of a delete response. A record whose storage delete failed is not an error for
 * the request as a whole, so the outcome travels in the body rather than the status: clients read
 * `failedFileIds` to know what is still on disk, and treat everything else they asked for as gone.
 */
export const buildDeleteFilesResponse = (
  result: FileDeletionOutcome | null | undefined,
  successMessage: string,
): DeleteFilesResponse => {
  const deletedFileIds = result?.deletedFileIds ?? [];
  const failedFileIds = result?.failedFileIds ?? [];
  return {
    message: failedFileIds.length > 0 ? PARTIAL_FILE_DELETION_MESSAGE : successMessage,
    deletedFileIds,
    failedFileIds,
    ...(result?.trashedFileIds?.length && { trashedFileIds: result.trashedFileIds }),
    ...(result?.lockedFiles?.length && { lockedFiles: result.lockedFiles }),
    ...(result?.blockedFileIds?.length && { blockedFileIds: result.blockedFileIds }),
  };
};

/**
 * Splits the files a removal request names for one agent tool resource into the caller's own
 * active files (candidates to move to Trash if unused) and the ones that only lose their link.
 *
 * `file_id` is not unique across users, so when multiple records share an id this selects the
 * caller's own active record rather than letting another user's record shadow it. A file already
 * in Trash, owned by another user, or missing metadata keeps only an unlink entry. A file the
 * request names that the tool resource does not hold appears in neither list.
 */
export const partitionAgentResourceFiles = <TFile>({
  requestedFileIds,
  attachedFileIds,
  files,
  toolResource,
  userId,
}: {
  requestedFileIds: string[];
  attachedFileIds: string[];
  files: Array<AgentResourceFileInput<TFile>>;
  toolResource: string;
  userId: string;
}): AgentResourceDeletion<TFile> => {
  const attached = new Set(attachedFileIds);
  const ownedById = new Map<string, AgentResourceFileInput<TFile>>();
  for (const input of files) {
    if (input.owner === userId && input.trashedAt == null && !ownedById.has(input.file_id)) {
      ownedById.set(input.file_id, input);
    }
  }
  const seen = new Set<string>();
  const ownedFiles: Array<AgentResourceFileInput<TFile>> = [];
  const unlinkOnlyFiles: AgentResourceFileRef[] = [];

  for (const fileId of requestedFileIds) {
    if (!attached.has(fileId) || seen.has(fileId)) {
      continue;
    }
    seen.add(fileId);
    const owned = ownedById.get(fileId);
    if (owned != null) {
      ownedFiles.push(owned);
      continue;
    }
    unlinkOnlyFiles.push({ tool_resource: toolResource, file_id: fileId });
  }

  return { ownedFiles, unlinkOnlyFiles };
};

/**
 * Removes files from one agent tool resource and moves the caller's own unreferenced files to
 * Trash using the same shared usage check (`trashUnusedFiles` / `getUsedFileIds`) as whole-agent
 * deletion.
 *
 * The agent link is removed first: if unlinking fails, no file moves to Trash and the link stays
 * intact for retry; once unlinked, this tool resource no longer counts as a holder when checking
 * remaining references (other tools of the same agent, other agents, saved agent versions, chats,
 * projects, schedules, presets, queued turns, shared links, tool calls, and skills). If moving to
 * Trash then fails, every file remains reachable in the library.
 */
export const deleteAgentResourceFiles = async <TFile>(
  {
    agentId,
    toolResource,
    requestedFileIds,
    attachedFileIds,
    files,
    userId,
    tenantId,
    config,
  }: {
    agentId: string;
    toolResource: string;
    requestedFileIds: string[];
    attachedFileIds: string[];
    files: Array<AgentResourceFileInput<TFile>>;
    userId: string;
    tenantId?: string | null;
    config?: AppConfig;
  },
  deps: AgentResourceDeletionDeps,
): Promise<AgentResourceDeletionResult> => {
  const { ownedFiles, unlinkOnlyFiles } = partitionAgentResourceFiles({
    requestedFileIds,
    attachedFileIds,
    files,
    toolResource,
    userId,
  });

  const unlinked: AgentResourceFileRef[] = [
    ...ownedFiles.map((input) => ({ tool_resource: toolResource, file_id: input.file_id })),
    ...unlinkOnlyFiles,
  ];
  if (unlinked.length === 0) {
    return { unlinkedFileIds: [], trashedFileIds: [] };
  }

  await deps.removeAgentResourceFiles({ agent_id: agentId, files: unlinked });

  let trashedFileIds: string[] = [];
  if (ownedFiles.length > 0) {
    try {
      trashedFileIds = await trashUnusedFiles(
        ownedFiles.map((input) => input.file_id),
        { userId, tenantId },
        deps,
        config,
      );
    } catch (error) {
      logger.error(
        '[deleteAgentResourceFiles] Error moving agent files to Trash',
        getSafeErrorMetadata(error),
      );
    }
  }

  return {
    unlinkedFileIds: unlinked.map((ref) => ref.file_id),
    trashedFileIds,
  };
};
