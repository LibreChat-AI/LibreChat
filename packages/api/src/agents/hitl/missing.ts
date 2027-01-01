import { logger } from '@librechat/data-schemas';
import { ErrorTypes, ContentTypes } from 'librechat-data-provider';
import type { TMessageContentParts } from 'librechat-data-provider';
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
