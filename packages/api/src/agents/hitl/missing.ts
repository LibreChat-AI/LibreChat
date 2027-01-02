import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes, ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { isAttachmentObjectNotFoundError } from '~/files/encode/utils';

/**
 * Ends the answer of a turn that waited and lacks a file it needs. The calls that waited count as
 * refused, which the chat shows as not run and the next turn reads the same way. Returns whether
 * `error` was about such a file.
 */
export function endWithoutFile(error: unknown, content: TMessageContentParts[]): boolean {
  if (!isAttachmentObjectNotFoundError(error)) return false;
  logger.warn('[endWithoutFile] A run that waited needs a file that is no longer available', {
    fileId: error.fileId,
  });
  for (const part of content) {
    if (part?.type !== 'tool_call' || !part.tool_call || !('name' in part.tool_call)) continue;
    const call = part.tool_call;
    if (!call.awaitingApproval) continue;
    delete call.awaitingApproval;
    call.output = 'Blocked: A file this answer needs is no longer available, so this did not run.';
    call.progress = 1;
  }
  content.push({
    type: ContentTypes.ERROR,
    [ContentTypes.ERROR]: JSON.stringify({ type: ErrorTypes.FILE_UNAVAILABLE }),
  });
  return true;
}

type FileRef = { file_id?: string };

/** The files that a web chat run has when it pauses: of its message, of earlier ones, of steers. */
export function listRunFiles(client: {
  options: { currentRequestAttachments?: readonly FileRef[]; excludedFiles?: readonly string[] };
  contentParts: readonly (TMessageContentParts | undefined)[];
  /** The files of earlier messages that were found when the turn began. */
  authorizedHistoricalFiles?: ReadonlyMap<string, unknown>;
  /** A resumed run has its own list, or what its messages name if it was paused without one. */
  pausedFileIds?: readonly string[];
  checkpointFileIds?: Iterable<string>;
}): string[] {
  const { currentRequestAttachments = [], excludedFiles } = client.options;
  const earlier = [...(client.authorizedHistoricalFiles?.keys() ?? [])];
  const steered = client.contentParts.flatMap((part): readonly FileRef[] =>
    part?.type === ContentTypes.STEER ? (part.files ?? []) : [],
  );
  const own = [...currentRequestAttachments, ...steered].flatMap(({ file_id }) => file_id ?? []);
  const kept = client.pausedFileIds ?? client.checkpointFileIds ?? [];
  return [...new Set([...kept, ...earlier.filter((id) => !excludedFiles?.includes(id)), ...own])];
}

/** The list that a pause kept. Earlier releases kept none. */
export const readPausedFiles = (action?: Agents.PendingAction | null): string[] | undefined =>
  z.array(z.string()).safeParse(action?.resumeContext?.fileIds).data;
