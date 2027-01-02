import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { ErrorTypes, ContentTypes } from 'librechat-data-provider';
import type { Agents, TMessageContentParts } from 'librechat-data-provider';
import { isAttachmentObjectNotFoundError } from '~/files/encode/utils';
import { isAgentAttachmentLimitError } from '../attachments';
import { getSafeErrorMetadata } from '~/utils/errors';

/**
 * Settles a resumed turn that failed over its files, and returns whether it did. One that lacks a
 * file it needs ends here: the calls that waited count as refused, which the chat shows as not run
 * and the next turn reads the same way. One over a limit is thrown on, for the caller to report.
 */
export function settleAttachmentError(
  error: unknown,
  content: TMessageContentParts[],
  conversationId?: string,
): boolean {
  const isGone = isAttachmentObjectNotFoundError(error);
  if (!isGone && !isAgentAttachmentLimitError(error)) return false;
  logger.warn('[settleAttachmentError] Attachment rejected', {
    conversationId,
    ...getSafeErrorMetadata(error),
  });
  if (!isGone) throw error;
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
  const ids = new Set([...kept, ...earlier, ...own]);
  return [...ids].filter((id) => !excludedFiles?.includes(id));
}

/** The list that a pause kept. Earlier releases kept none. */
export const readPausedFiles = (action?: Agents.PendingAction | null): string[] | undefined =>
  z.array(z.string()).safeParse(action?.resumeContext?.fileIds).data;
