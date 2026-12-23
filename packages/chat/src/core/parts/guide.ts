import { ARTIFACT_GUIDE, ContentTypes } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import { getToolMeta } from './outcome';

/** Whether a part is a call of the artifact guide that has not failed or been stopped. */
function isQuietGuide(part: StoredContentPart | undefined): boolean {
  if (part?.type !== ContentTypes.TOOL_CALL) {
    return false;
  }
  const call = part[ContentTypes.TOOL_CALL];
  if (call == null || !('name' in call) || call.name !== ARTIFACT_GUIDE) {
    return false;
  }
  const meta = getToolMeta(part);
  return meta != null && !meta.failed && !meta.cancelled;
}

/**
 * The content of a message as the chat shows it. The artifact guide only tells a model how to
 * write artifacts, so the person sees its call only when it failed. Each part keeps its place,
 * and the message itself keeps the call, for exports and for the model.
 *
 * The same array comes back when there is nothing to leave out.
 */
export function withoutQuietGuide<T extends StoredContentPart | undefined>(
  content: T[] | undefined,
): T[] | undefined {
  if (content == null || !content.some(isQuietGuide)) {
    return content;
  }
  /** A gap rather than a shorter array, so that every other part keeps its index. */
  const shown: T[] = new Array<T>(content.length);
  content.forEach((part, index) => {
    if (!isQuietGuide(part)) {
      shown[index] = part;
    }
  });
  return shown;
}
